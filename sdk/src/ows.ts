// OWS (Open Wallet Standard) wallet integration for cards402.
//
// Agents use an OWS wallet instead of a raw STELLAR_WALLET_SECRET:
//   - Keys are encrypted at rest in the OWS vault file
//   - BIP-44 derivation (m/44'/148'/0') for Stellar
//   - Same wallet works across EVM, Solana, Stellar (multi-chain portability)
//   - Supports passphrase protection and API key scoping
//
// Signing bridge: stellar-sdk computes the correct network-passphrase-prefixed
// hash; OWS ed25519-signs that hash; we attach the result as a DecoratedSignature.

import {
  createWallet as owsCreate,
  getWallet as owsGet,
  importWalletPrivateKey,
  signTransaction as owsSign,
  type WalletInfo,
} from '@ctx.com/stellar-ows-core';

import {
  Keypair,
  Networks,
  Horizon,
  TransactionBuilder,
  Operation,
  Asset,
  BASE_FEE,
  StrKey,
  xdr,
  type Transaction,
} from '@stellar/stellar-sdk';

import type { CardDetails, Cards402Client, PaymentInstructions } from './client';
import {
  ResumableError,
  OrderFailedError,
  EXPIRED_REASON,
  failureReason,
  type Cards402Error,
} from './errors';
import {
  buildContractPaymentTx,
  submitSorobanTx,
  decimalToStroops,
  selectContractCall,
  getHorizonUrl,
  InsufficientFeeError,
  lookUpTx,
  reportSigned,
  MAX_TX_LIFETIME_S,
  type SignedTx,
} from './soroban';

const USDC_ISSUER = 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN';
const STELLAR_CHAIN = 'stellar';

function withTimeout<T>(promise: Promise<T>, ms = 15000): Promise<T> {
  return Promise.race([
    promise,
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error(`Horizon request timed out after ${ms}ms`)), ms),
    ),
  ]);
}

// ── Wallet helpers ────────────────────────────────────────────────────────────

/** Extract the Stellar G-address from an OWS WalletInfo. */
function getStellarAddress(wallet: WalletInfo): string {
  const account = wallet.accounts.find((a) => a.chainId.includes('stellar'));
  if (!account) throw new Error(`OWS wallet "${wallet.name}" has no Stellar account`);
  return account.address;
}

/**
 * Create an OWS wallet, or return the existing one if a wallet with this
 * name already exists in the vault. Idempotent by design — calling it
 * twice with the same name is safe and returns the same keys, so skill.md
 * flows and agent retries don't duplicate state.
 *
 * Wallets are stored encrypted at `~/.ows/wallets/<name>.vault` by
 * default. If the vault file is lost, the funds it controls become
 * unreachable — cards402 never sees private keys and can't recover
 * them. Agents running on ephemeral filesystems (Lambda, Cloud Run,
 * scratch containers) should pass a `vaultPath` pointing at a
 * persistent volume, or set the `OWS_VAULT_PATH` environment variable.
 */
export function createOWSWallet(
  name: string,
  passphrase?: string,
  vaultPath?: string,
): { walletId: string; publicKey: string } {
  // Fast path: existing wallet. Returns immediately if one is already in
  // the vault under this name.
  try {
    const existing = owsGet(name, vaultPath ?? null);
    return { walletId: existing.id, publicKey: getStellarAddress(existing) };
  } catch {
    /* not found — fall through to create */
  }
  const wallet = owsCreate(name, passphrase ?? null, undefined, vaultPath ?? null);
  return { walletId: wallet.id, publicKey: getStellarAddress(wallet) };
}

/**
 * Import an existing Stellar secret key (S...) into an OWS wallet.
 * Useful for migrating from a raw STELLAR_WALLET_SECRET to OWS custody.
 */
export function importStellarKey(
  name: string,
  stellarSecret: string,
  passphrase?: string,
  vaultPath?: string,
): { walletId: string; publicKey: string } {
  const keypair = Keypair.fromSecret(stellarSecret);
  const ed25519KeyHex = Buffer.from(keypair.rawSecretKey()).toString('hex');
  const wallet = importWalletPrivateKey(
    name,
    '', // secp256k1 key (EVM) — not used for Stellar
    passphrase ?? null,
    vaultPath ?? null,
    STELLAR_CHAIN,
    null, // secp256K1Key — not used
    ed25519KeyHex,
  );
  return { walletId: wallet.id, publicKey: getStellarAddress(wallet) };
}

/** Get the Stellar public key (G-address) for a named OWS wallet. */
export function getOWSPublicKey(walletName: string, vaultPath?: string): string {
  const wallet = owsGet(walletName, vaultPath ?? null);
  return getStellarAddress(wallet);
}

/** Check XLM and USDC balances for an OWS wallet. */
export async function getOWSBalance(
  walletName: string,
  vaultPath?: string,
  networkPassphrase?: string,
): Promise<{ xlm: string; usdc: string }> {
  const publicKey = getOWSPublicKey(walletName, vaultPath);
  const server = new Horizon.Server(getHorizonUrl(networkPassphrase));
  const account = await withTimeout(server.loadAccount(publicKey));
  let xlm = '0',
    usdc = '0';
  for (const b of account.balances) {
    if (b.asset_type === 'native') xlm = b.balance;
    if (
      b.asset_type === 'credit_alphanum4' &&
      b.asset_code === 'USDC' &&
      b.asset_issuer === USDC_ISSUER
    )
      usdc = b.balance;
  }
  return { xlm, usdc };
}

// ── Onboarding helper ─────────────────────────────────────────────────────────

export interface OnboardAgentOpts {
  /** cards402 API key (cards402_…) */
  apiKey: string;
  /** Local name for the wallet in the OWS vault, e.g. 'my-agent' */
  walletName: string;
  /** Override the default https://api.cards402.com/v1 */
  baseUrl?: string;
  /** Optional passphrase for extra at-rest encryption */
  passphrase?: string;
  /** Override the default ~/.ows/wallets vault path — use a persistent
   *  volume if you're running on ephemeral storage (Lambda, Cloud Run,
   *  scratch containers). Lost vault = lost funds. */
  vaultPath?: string;
}

export interface OnboardAgentResult {
  publicKey: string;
  balance: { xlm: string; usdc: string };
}

/**
 * One-shot agent setup: reports `initializing` to cards402, creates or
 * fetches the OWS wallet, reports `awaiting_funding` with the wallet
 * address, and returns the public key + current balance. Idempotent —
 * safe to call on every agent startup.
 *
 * The backend broadcasts these transitions over the live SSE dashboard
 * feed, so operators see the agent moving through states in real time.
 */
export async function onboardAgent(opts: OnboardAgentOpts): Promise<OnboardAgentResult> {
  const { Cards402Client } = await import('./client');
  const client = new Cards402Client({ apiKey: opts.apiKey, baseUrl: opts.baseUrl });

  // 1. Signal "spinning up" before we touch the filesystem. Best-effort:
  //    reportStatus swallows errors so a backend hiccup can't block setup.
  await client.reportStatus('initializing', { detail: 'creating wallet' });

  // 2. Create or fetch the wallet. Idempotent via createOWSWallet's
  //    getWallet-first path.
  const { publicKey } = createOWSWallet(opts.walletName, opts.passphrase, opts.vaultPath);

  // 3. Fetch balance. On a fresh wallet this hits Horizon and may 404
  //    if the account isn't activated yet (< 1 XLM on-chain). Swallow
  //    that case and return 0/0; the dashboard will show "Awaiting
  //    deposit" and the next getOWSBalance call will see the funds.
  let balance = { xlm: '0', usdc: '0' };
  try {
    balance = await getOWSBalance(opts.walletName, opts.vaultPath);
  } catch {
    /* unactivated account — normal on first run */
  }

  // 4. Report the wallet address so the dashboard can show it and
  //    start polling Horizon for the balance.
  await client.reportStatus('awaiting_funding', {
    wallet_public_key: publicKey,
    detail: `xlm=${balance.xlm} usdc=${balance.usdc}`,
  });

  return { publicKey, balance };
}

// ── Signing bridge ────────────────────────────────────────────────────────────

/**
 * Sign a stellar-sdk Transaction using an OWS wallet.
 *
 * stellar-sdk computes tx.hash() = sha256(network_passphrase_prefix || tx_xdr),
 * which is the exact 32-byte payload that must be ed25519-signed. We pass this
 * hash to OWS rather than the raw envelope so that network passphrase is handled
 * correctly regardless of OWS internals.
 */
interface SignableTx {
  hash(): Buffer;
  signatures: xdr.DecoratedSignature[];
}

function owsSignTx<T extends SignableTx>(
  tx: T,
  walletName: string,
  publicKey: string,
  passphrase?: string,
  vaultPath?: string,
): T {
  // The oceans404 Stellar fork's signTransaction expects the full transaction
  // envelope XDR, NOT just the hash. It internally:
  //   1. Parses the XDR envelope
  //   2. Builds the network-passphrase-prefixed signature payload
  //   3. Ed25519-signs the sha256 of that payload
  //   4. Returns the raw 64-byte signature
  const envelopeXdr = (tx as unknown as { toEnvelope(): { toXDR(fmt: string): string } })
    .toEnvelope()
    .toXDR('hex');
  const { signature: sigHex } = owsSign(
    walletName,
    STELLAR_CHAIN,
    envelopeXdr,
    passphrase ?? null,
    null,
    vaultPath ?? null,
  );

  const pubKeyBytes = StrKey.decodeEd25519PublicKey(publicKey);
  const hint = pubKeyBytes.slice(-4);
  tx.signatures.push(
    new xdr.DecoratedSignature({
      hint,
      signature: Buffer.from(sigHex, 'hex'),
    }),
  );
  return tx;
}

// ── Soroban tx landed-check ──────────────────────────────────────────────────

/**
 * Check whether a Soroban tx hash has materialized on the Stellar ledger:
 *   - 'landed'  — it was applied and succeeded
 *   - 'dropped' — it took no payment and never will: it failed on-chain, or
 *                 it is absent although the ledger is past `expiresAt`
 *   - 'pending' — anything else, including a 404 when `expiresAt` (unix
 *                 seconds) is not given; wait rather than resubmit
 */
export async function checkSorobanTxLanded(
  txHash: string,
  opts: { networkPassphrase?: string; expiresAt?: number } = {},
): Promise<'landed' | 'dropped' | 'pending'> {
  const outcome = await lookUpTx(txHash, getHorizonUrl(opts.networkPassphrase), opts.expiresAt);
  if (outcome === 'landed') return 'landed';
  return outcome === 'unknown' ? 'pending' : 'dropped';
}

// ── Trustline ─────────────────────────────────────────────────────────────────

export interface TrustlineOpts {
  walletName: string;
  passphrase?: string;
  vaultPath?: string;
  networkPassphrase?: string;
}

/**
 * Add a USDC trustline to the OWS wallet's Stellar account.
 *
 * Idempotent: if the trustline already exists, returns `null` without
 * submitting a tx (Stellar accepts redundant `changeTrust` ops and
 * silently no-ops them, but charges the base fee each time — so
 * pre-checking saves ~0.00001 XLM per accidental re-run). Returns the
 * new tx hash when a trustline is actually opened.
 */
export async function addUsdcTrustlineOWS(opts: TrustlineOpts): Promise<string | null> {
  const { walletName, passphrase, vaultPath, networkPassphrase = Networks.PUBLIC } = opts;
  const publicKey = getOWSPublicKey(walletName, vaultPath);
  const horizonUrl = getHorizonUrl(networkPassphrase);

  const server = new Horizon.Server(horizonUrl);
  const account = await withTimeout(server.loadAccount(publicKey));
  // Pre-check: already have a USDC trustline to the cards402-recognised
  // issuer? Return null without spending a fee.
  const balances = (account as unknown as { balances: Array<Record<string, unknown>> }).balances;
  const hasTrustline = balances.some(
    (b) =>
      b.asset_type === 'credit_alphanum4' &&
      b.asset_code === 'USDC' &&
      b.asset_issuer === USDC_ISSUER,
  );
  if (hasTrustline) return null;

  const tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase })
    .addOperation(Operation.changeTrust({ asset: new Asset('USDC', USDC_ISSUER) }))
    .setTimeout(300)
    .build();

  owsSignTx(tx, walletName, publicKey, passphrase, vaultPath);
  const result = await server.submitTransaction(tx);
  return (result as { hash: string }).hash;
}

// ── Soroban contract payment ──────────────────────────────────────────────────

export interface PayViaContractOwsOpts {
  walletName: string;
  payment: PaymentInstructions;
  paymentAsset?: 'usdc' | 'xlm';
  passphrase?: string;
  vaultPath?: string;
  networkPassphrase?: string;
  sorobanRpcUrl?: string;
  /** Called with each signed payment tx just before it is sent, and awaited. Throwing stops the send. */
  onSigned?: (tx: SignedTx) => void | Promise<void>;
}

/**
 * Pay the cards402 receiver contract using an OWS-custody wallet. Builds a
 * Soroban `pay_usdc` or `pay_xlm` invocation, signs the transaction hash via
 * OWS, and submits it to the Soroban RPC. Returns the transaction hash.
 */
/**
 * Injectable dependency bundle for payViaContractOWS. Production
 * callers omit this entirely — the defaults point at the real
 * build / submit / sign / pubkey helpers. Tests inject stubs to
 * exercise the retry state machine without touching real Soroban
 * or a real wallet vault.
 */
export interface PayViaContractOwsDeps {
  buildContractPaymentTx?: typeof buildContractPaymentTx;
  submitSorobanTx?: typeof submitSorobanTx;
  owsSignTx?: (
    tx: Transaction,
    walletName: string,
    publicKey: string,
    passphrase?: string,
    vaultPath?: string,
  ) => void;
  getOWSPublicKey?: (walletName: string, vaultPath?: string) => string;
}

/**
 * Max total submit attempts made by payViaContractOWS before giving up
 * and surfacing the last error to the caller. Retries are ONLY triggered
 * by the `dropped: true` marker on the submit error — any other error
 * (on-chain failure, validation, network, timeout without dropped
 * signal) propagates immediately. 3 attempts is a comfortable upper
 * bound: flaky mainnet RPC usually recovers within one retry, and
 * retrying forever past a real incident just burns wallet fees.
 */
const PAY_VIA_CONTRACT_MAX_ATTEMPTS = 3;

/**
 * Milliseconds to wait between retry attempts. Lets any in-flight
 * original tx have one more ledger-close window to materialize before
 * we build the retry. Stellar ledger close is ~5s, so 6s covers
 * "one more ledger" plus a small buffer.
 */
const PAY_VIA_CONTRACT_RETRY_DELAY_MS = 6_000;

type SubmitError = Error & { txHash?: string; failedTxHash?: string; dropped?: boolean };

export async function payViaContractOWS(
  opts: PayViaContractOwsOpts,
  deps: PayViaContractOwsDeps = {},
): Promise<string> {
  const {
    walletName,
    payment,
    paymentAsset = 'usdc',
    passphrase,
    vaultPath,
    networkPassphrase = Networks.PUBLIC,
    sorobanRpcUrl,
  } = opts;

  // Resolve injectable deps — each defaults to the module-level
  // real implementation, so production callers never notice the
  // parameter exists. Tests inject stubs to exercise the retry
  // state machine without touching real Soroban / OWS vault.
  const buildTx = deps.buildContractPaymentTx ?? buildContractPaymentTx;
  const submitTx = deps.submitSorobanTx ?? submitSorobanTx;
  const signTx = deps.owsSignTx ?? owsSignTx;
  const pubKeyOf = deps.getOWSPublicKey ?? getOWSPublicKey;

  if (!StrKey.isValidContract(payment.contract_id)) {
    throw new Error(`Invalid contract_id in order response: ${payment.contract_id}`);
  }

  const publicKey = pubKeyOf(walletName, vaultPath);
  const { fn, amountDecimal } = selectContractCall(payment, paymentAsset);
  const amountStroops = decimalToStroops(amountDecimal);

  // Retry loop. First attempt uses the current on-chain sequence; any
  // retry reuses the sequence from the previous attempt via the
  // preservedSequence plumbing in buildContractPaymentTx. This gives
  // us mutual exclusion with the prior (possibly still in-mempool)
  // tx — at most one can land regardless of which the network picks.
  //
  // Retries only trigger on the `dropped: true` marker from
  // submitSorobanTx, which is only set when the tx is absent from the
  // ledger and has expired. Any other error
  // — on-chain failure, validation, submit-level error, txHash-
  // attached-but-not-dropped — propagates out unchanged so
  // purchaseCardOWS's caller-side handling stays correct.
  let preservedSequence: string | undefined;
  let suggestedFee: string | undefined;
  let droppedHash: string | undefined;
  let lastErr: unknown;
  for (let attempt = 0; attempt < PAY_VIA_CONTRACT_MAX_ATTEMPTS; attempt++) {
    let thisSeq: string | undefined;
    try {
      const { tx, server } = await buildTx({
        contractId: payment.contract_id,
        fn,
        fromPublicKey: publicKey,
        amountStroops,
        orderId: payment.order_id,
        networkPassphrase,
        rpcUrl: sorobanRpcUrl,
        preservedSequence,
        fee: suggestedFee,
      });
      // Capture the sequence this tx uses BEFORE signing / submitting.
      // On retry we'll feed this back in as preservedSequence so the
      // next build lands on the same number.
      thisSeq = tx.sequence;

      signTx(tx, walletName, publicKey, passphrase, vaultPath);
      await reportSigned(tx, opts.onSigned);

      return await submitTx(tx, server, getHorizonUrl(networkPassphrase));
    } catch (err) {
      lastErr = err;
      const { txHash, failedTxHash, dropped } = err as SubmitError;
      // Nothing was sent by this retry, so report the earlier attempt.
      if (droppedHash && !txHash && !failedTxHash) {
        Object.assign(err as Error, { txHash: droppedHash, dropped: true });
      }
      // Fee too low — retry with the network's required fee as floor.
      // The tx was rejected pre-apply so no sequence was consumed;
      // grab a fresh one on the next build (don't set preservedSequence).
      if (err instanceof InsufficientFeeError) {
        if (attempt >= PAY_VIA_CONTRACT_MAX_ATTEMPTS - 1) throw err;
        suggestedFee = err.requiredFee;
        continue;
      }
      // Not dropped → propagate. This covers on-chain failures
      // (sequence already consumed, retry would fail tx_bad_seq),
      // validation errors (same error on retry), and the
      // "txHash-attached-but-Horizon-unreachable" case (where we
      // DON'T know whether the tx is still pending — a retry with
      // the same sequence might race, a retry with a fresh sequence
      // might double-pay).
      if (!dropped) throw err;
      // Dropped pre-apply. Reuse this sequence for the next build
      // so the retry is mutually exclusive with the prior tx.
      preservedSequence = thisSeq;
      droppedHash = txHash;
      // No more attempts budgeted → surface the last error.
      if (attempt >= PAY_VIA_CONTRACT_MAX_ATTEMPTS - 1) throw err;
      // Small delay before retry so any in-flight original gets one
      // more ledger-close window to materialize. If it lands during
      // the wait, our retry's matching sequence will be consumed and
      // the retry submit will fail with tx_bad_seq — which is
      // exactly the safety property we wanted.
      await new Promise((r) => setTimeout(r, PAY_VIA_CONTRACT_RETRY_DELAY_MS));
    }
  }
  // Unreachable — the loop either returns on success or throws on
  // failure inside the catch. Fall-through exists only to satisfy the
  // TS return-type checker.
  throw lastErr ?? new Error('payViaContractOWS: retry loop exited without result');
}

// Back-compat aliases for the old exported names.

/** @deprecated Use `payViaContractOWS` — the old direct-Stellar path no longer matches the backend. */
export const payVCCOWS = payViaContractOWS;
/** @deprecated Kept for one migration cycle. */
export type PayVCCOwsOpts = PayViaContractOwsOpts;

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// ── All-in-one ────────────────────────────────────────────────────────────────

export interface PurchaseProgress extends Partial<SignedTx> {
  orderId: string;
  phase: 'unpaid';
  /** False until a payment is about to be sent. Save it with the rest. */
  mayBePaid: boolean;
}

export interface PurchaseCardOwsOpts {
  apiKey: string;
  walletName: string;
  amountUsdc: string;
  paymentAsset?: 'usdc' | 'xlm';
  passphrase?: string;
  vaultPath?: string;
  baseUrl?: string;
  networkPassphrase?: string;
  /**
   * Resume an existing order instead of creating a new one:
   *
   *   - bare string, `{ orderId }`, or `phase: 'paid'` — only wait for the card.
   *   - otherwise pay, if the order still awaits payment and nothing was taken
   *     for it: `mayBePaid` is false, or the ledger proves that `txHash` took no
   *     payment, or `payment` is given without a `txHash`. Without `txExpiresAt`
   *     a missing tx proves nothing yet; the ResumableError then carries it.
   *   - `phase: 'unpaid'` on its own is not proof, so it only waits.
   */
  resume?:
    | string
    | {
        orderId: string;
        payment?: PaymentInstructions;
        txHash?: string;
        phase?: 'unpaid' | 'paid';
        txExpiresAt?: number;
        mayBePaid?: boolean;
      };
  /**
   * Called with what `resume` needs: when the order exists or is about to be
   * paid, and again with the tx hash just before each send. Persist it to
   * survive a crash. It is awaited; throwing stops the purchase before anything
   * is sent.
   */
  onProgress?: (progress: PurchaseProgress) => void | Promise<void>;
  /** Tune the card-ready poll. Default: { timeoutMs: 300_000, intervalMs: 3_000 }. */
  waitForCardOpts?: { timeoutMs?: number; intervalMs?: number };
}

/**
 * Full purchase flow using an OWS wallet: create order → pay the receiver
 * contract on Stellar → wait for card. Any failure after the order exists
 * is wrapped as a ResumableError so the caller can retry via `--resume`
 * without minting a new order, except a final outcome (OrderFailedError).
 *
 * Soroban RPC backpressure is tolerated: if submitSorobanTx throws with a
 * txHash attached (deadline reached but tx may still land), we proceed to
 * waitForCard — the cards402 backend watcher is the source of truth and
 * will credit the order when the tx finalizes.
 */
export async function purchaseCardOWS(
  opts: PurchaseCardOwsOpts,
): Promise<CardDetails & { order_id: string }> {
  const { Cards402Client } = await import('./client');
  const client = new Cards402Client({ apiKey: opts.apiKey, baseUrl: opts.baseUrl });
  const paymentAsset = opts.paymentAsset ?? 'usdc';

  return completePurchase(client, opts, async (payment, onSigned) => {
    // USDC payments need a trustline on the wallet's Stellar account. If the
    // agent is paying in USDC and never added one, add it now so the
    // purchase doesn't silently fail on the payment step.
    if (paymentAsset === 'usdc') {
      try {
        const bal = await getOWSBalance(opts.walletName, opts.vaultPath);
        if (bal.usdc === '0') {
          const publicKey = getOWSPublicKey(opts.walletName, opts.vaultPath);
          const server = new Horizon.Server(getHorizonUrl(opts.networkPassphrase));
          const account = await withTimeout(server.loadAccount(publicKey));
          const hasTrustline = account.balances.some(
            (b) =>
              b.asset_type === 'credit_alphanum4' &&
              b.asset_code === 'USDC' &&
              b.asset_issuer === USDC_ISSUER,
          );
          if (!hasTrustline) {
            await addUsdcTrustlineOWS({
              walletName: opts.walletName,
              passphrase: opts.passphrase,
              vaultPath: opts.vaultPath,
              networkPassphrase: opts.networkPassphrase,
            });
          }
        }
      } catch (err) {
        throw new Error(
          `failed to ensure USDC trustline: ${errorMessage(err)}. The wallet needs at least 2 XLM (1 for the account reserve, 1 for the trustline)`,
          { cause: err },
        );
      }
    }

    return payViaContractOWS({
      walletName: opts.walletName,
      payment,
      paymentAsset,
      passphrase: opts.passphrase,
      vaultPath: opts.vaultPath,
      networkPassphrase: opts.networkPassphrase,
      onSigned,
    });
  });
}

const UNCREDITED = ['awaiting_approval', 'awaiting_payment', 'rejected', 'expired'];

const AWAITING_APPROVAL =
  'it is awaiting approval by the account owner and nothing was sent; resume once it is approved';

/**
 * Create or resume an order, pay it with `pay`, and wait for the card. Shared
 * by purchaseCardOWS and purchaseCard so both report failures the same way.
 */
export async function completePurchase(
  client: Cards402Client,
  opts: Pick<
    PurchaseCardOwsOpts,
    'amountUsdc' | 'networkPassphrase' | 'resume' | 'onProgress' | 'waitForCardOpts'
  >,
  pay: (payment: PaymentInstructions, onSigned: (tx: SignedTx) => Promise<void>) => Promise<string>,
  { wrapUnsent = true }: { wrapUnsent?: boolean } = {},
): Promise<CardDetails & { order_id: string }> {
  const resume: Exclude<PurchaseCardOwsOpts['resume'], string> =
    typeof opts.resume === 'string'
      ? opts.resume
        ? { orderId: opts.resume }
        : undefined
      : opts.resume;
  if (resume?.payment && resume.payment.order_id !== resume.orderId) {
    throw new Error(
      `resume.payment is for order ${resume.payment.order_id}, not for order ${resume.orderId}`,
    );
  }
  let orderId: string;
  let payment: PaymentInstructions | undefined;
  let txHash: string | undefined;
  let txExpiresAt: number | undefined;
  let phase: 'unpaid' | 'paid' = 'unpaid';
  // False only when it is known that no payment was taken.
  let mayBePaid = false;
  // Known to be paid, as opposed to a resume without a phase, where that is only assumed.
  let confirmed = false;

  const resumable = (reason: string, cause?: unknown) =>
    new ResumableError(orderId, reason, phase, txHash, cause, { txExpiresAt, mayBePaid });
  /** Report an order that has no new payment yet. */
  const report = async (progress: PurchaseProgress) => {
    try {
      await opts.onProgress?.(progress);
    } catch (err) {
      if (err instanceof ResumableError || (!txHash && !wrapUnsent)) throw err;
      throw resumable(errorMessage(err), err);
    }
  };
  const settle = (paid: boolean) => {
    phase = paid ? 'paid' : 'unpaid';
    mayBePaid = confirmed = paid;
  };
  const askLedger = async () => {
    if (!txHash || confirmed) return;
    const { networkPassphrase } = opts;
    const outcome = await checkSorobanTxLanded(txHash, {
      networkPassphrase,
      expiresAt: txExpiresAt,
    });
    if (outcome !== 'pending') settle(outcome === 'landed');
  };
  // The backend only knows that it credited no payment, not that none was taken.
  const expired = async () => {
    await askLedger();
    return mayBePaid
      ? new OrderFailedError(orderId, EXPIRED_REASON, undefined, txHash, true)
      : new OrderFailedError(orderId, 'expired');
  };

  if (resume) {
    ({ orderId, payment, txHash, txExpiresAt } = resume);
    // Without a phase or a sign that nothing was taken, assume a payment was made.
    phase = resume.phase ?? (payment || resume.mayBePaid === false ? 'unpaid' : 'paid');
    confirmed = resume.phase === 'paid';
    mayBePaid = phase === 'paid' || resume.mayBePaid !== false;
    // It was signed before now, so this is late enough to be safe.
    if (txHash) txExpiresAt ??= Math.floor(Date.now() / 1000) + MAX_TX_LIFETIME_S;

    const status = await client.getOrder(orderId).catch((err: unknown) => {
      const { code } = err as Partial<Cards402Error>;
      if (code === 'invalid_order_id' || !(txHash || confirmed)) throw err;
      throw resumable(errorMessage(err), err);
    });
    if (status.phase === 'ready' && status.card) {
      return { ...status.card, order_id: orderId };
    }
    if (status.phase === 'expired') {
      // Without a known expiry, assume that the tx was signed before the order expired.
      const lastLanding = Date.parse(status.updated_at) / 1000 + MAX_TX_LIFETIME_S;
      if (!resume.txExpiresAt && txExpiresAt && lastLanding < txExpiresAt) {
        txExpiresAt = lastLanding;
      }
      throw await expired();
    }
    if (status.phase === 'failed' || status.phase === 'refunded' || status.phase === 'rejected') {
      throw new OrderFailedError(orderId, failureReason(status), status.refund);
    }
    if (status.phase === 'awaiting_approval') {
      if (!txHash) settle(false);
      throw resumable(AWAITING_APPROVAL);
    }
    // Any other phase means that the payment was credited.
    if (status.phase !== 'awaiting_payment') settle(true);
    else if (phase === 'unpaid') {
      await askLedger();
      // Giving the payment instructions and no more asks for them to be paid.
      if (payment && !txHash) mayBePaid = resume.mayBePaid ?? false;
      payment ??= status.payment;
    }
    if (!mayBePaid && payment) {
      await report({ orderId, phase: 'unpaid', txHash, txExpiresAt, mayBePaid });
    }
  } else {
    const order = await client.createOrder({ amount_usdc: opts.amountUsdc });
    orderId = order.order_id;
    if (order.phase === 'ready' && order.card) return { ...order.card, order_id: orderId };
    payment = order.payment;
    await report({ orderId, phase: 'unpaid', mayBePaid });
    if (!payment) {
      throw resumable(
        order.phase === 'awaiting_approval'
          ? AWAITING_APPROVAL
          : 'the order came without payment instructions, so nothing was sent',
      );
    }
  }

  if (!mayBePaid && payment) {
    try {
      txHash = await pay(payment, async (tx) => {
        await opts.onProgress?.({ orderId, phase: 'unpaid', ...tx, mayBePaid: true });
        txExpiresAt = tx.txExpiresAt;
      });
      settle(true);
    } catch (err) {
      if (err instanceof ResumableError) throw err;
      const { txHash: sentHash, failedTxHash, dropped } = err as SubmitError;
      txHash = sentHash ?? failedTxHash ?? txHash;
      mayBePaid = !!sentHash && !dropped;
      if (!mayBePaid) {
        // Never sent, failed on-chain or dropped: nothing was taken and nothing can still land.
        if (!txHash && !wrapUnsent) throw err;
        throw resumable(errorMessage(err), err);
      }
      // The payment may still land, so wait for the backend to credit it.
    }
  }

  try {
    const card = await client.waitForCard(orderId, opts.waitForCardOpts);
    return { ...card, order_id: orderId };
  } catch (err) {
    if (err instanceof OrderFailedError) {
      const { reason } = err.raw as { reason?: string };
      if (reason === EXPIRED_REASON) throw await expired();
      // The client also uses this error for a 404 on the stream, which settles nothing.
      if (reason !== 'order_not_found') throw err;
    }
    await askLedger();
    if (!mayBePaid) {
      // Another process may have paid the order during the wait.
      const status = await client.getOrder(orderId).catch(() => undefined);
      if (status && !UNCREDITED.includes(status.phase)) settle(true);
    }
    throw resumable(errorMessage(err), err);
  }
}
