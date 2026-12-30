// `cards402 purchase --amount 10 [--asset xlm|usdc]` — one-command
// card purchase. Loads creds from the on-disk config written by
// `cards402 onboard`, opens the order, pays the Soroban contract
// from the local OWS wallet, waits for the SSE stream to report
// the card ready, and prints the card details.
//
// Designed so the cautious-agent flow is a single shell invocation:
// the agent doesn't have to write any JavaScript or guess at the
// SDK surface area.
//
// Resume: every order is saved to ~/.cards402/order-<id>.json from its
// creation until its outcome is final, so an interrupted purchase can be
// finished with `cards402 purchase --resume <order-id>`.

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as crypto from 'crypto';

import { loadCards402Config, resolveCredentials, type Cards402Config } from '../config';
import {
  checkSorobanTxLanded,
  purchaseCardOWS,
  getOWSBalance,
  type PurchaseCardOwsOpts,
  type PurchaseProgress,
} from '../ows';
import type { OrderPhase } from '../client';
import { ResumableError, OrderFailedError, WaitTimeoutError } from '../errors';
import { MAX_TX_LIFETIME_S } from '../soroban';

interface PurchaseArgs {
  amount?: string;
  asset?: 'xlm' | 'usdc';
  walletName?: string;
  vaultPath?: string;
  passphraseEnv?: string;
  resume?: string;
  help?: boolean;
}

interface PurchaseArgsParsed extends PurchaseArgs {
  assetInvalid?: string;
}

function parseArgs(argv: string[]): PurchaseArgsParsed {
  const out: PurchaseArgsParsed = {};
  const takeAsset = (v: string | undefined): void => {
    if (v === undefined) return;
    if (v === 'xlm' || v === 'usdc') {
      out.asset = v;
    } else if (v === 'auto') {
      // 'auto' is the default when --asset isn't passed; we accept it
      // as an explicit flag too so help-reading users who type what
      // they saw in the help text aren't surprised.
      out.asset = undefined;
    } else {
      out.assetInvalid = v;
    }
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === undefined) continue;
    if (arg === '-h' || arg === '--help') out.help = true;
    else if (arg === '-a' || arg === '--amount') out.amount = argv[++i];
    else if (arg.startsWith('--amount=')) out.amount = arg.slice('--amount='.length);
    else if (arg === '--asset') takeAsset(argv[++i]);
    else if (arg.startsWith('--asset=')) takeAsset(arg.slice('--asset='.length));
    else if (arg === '--wallet-name') out.walletName = argv[++i];
    else if (arg.startsWith('--wallet-name=')) out.walletName = arg.slice('--wallet-name='.length);
    else if (arg === '--vault-path') out.vaultPath = argv[++i];
    else if (arg.startsWith('--vault-path=')) out.vaultPath = arg.slice('--vault-path='.length);
    else if (arg === '--passphrase-env') out.passphraseEnv = argv[++i];
    else if (arg.startsWith('--passphrase-env='))
      out.passphraseEnv = arg.slice('--passphrase-env='.length);
    else if (arg === '--resume') out.resume = argv[++i];
    else if (arg.startsWith('--resume=')) out.resume = arg.slice('--resume='.length);
  }
  return out;
}

function usage(): void {
  process.stderr.write(`Usage: cards402 purchase --amount <USDC> [--asset xlm|usdc]
       cards402 purchase --resume <order-id>

Buys a virtual Visa card for the given USD value using the credentials
and wallet set up by 'cards402 onboard'. Reads ~/.cards402/config.json
for the api key, wallet name, vault path, and passphrase env var. Without
that file, CARDS402_API_KEY, OWS_WALLET_NAME, OWS_VAULT_PATH and
OWS_WALLET_PASSPHRASE are used, as in the MCP server.

Options:
  -a, --amount <USDC>        Card value in USD. Required for new purchases.
  --asset xlm|usdc           Which asset to pay with. Default: auto — picks
                             USDC if the wallet has enough USDC to cover the
                             order, otherwise pays in XLM. Pass an explicit
                             value to force one. With --resume the default is
                             the asset saved with the order.
  --wallet-name <name>       Override the wallet name from config.json
  --vault-path <path>        Override the vault path from config.json
  --passphrase-env <ENVNAME> Override the passphrase env var from config.json.
                             The passphrase value is read from process.env at
                             call time and never logged.
  --resume <order-id>        Resume a purchase that failed mid-flight. Omit --amount.
  -h, --help                 Show this message

Examples:
  cards402 purchase --amount 10                 # $10 card paid in XLM
  cards402 purchase --amount 5 --asset usdc
  cards402 purchase --resume a94d18cc-...       # pick up an interrupted purchase
`);
}

function stateDir(): string {
  return process.env.CARDS402_CONFIG_DIR || path.join(os.homedir(), '.cards402');
}

/** Where older versions kept their one saved order. Only read and cleared now. */
function lastOrderFile(): string {
  return path.join(stateDir(), 'last-order');
}

// One file per order, so concurrent CLI and MCP purchases can't overwrite each other's.
function orderFile(orderId: string): string {
  return path.join(stateDir(), `order-${encodeURIComponent(orderId)}.json`);
}

/**
 * What `--resume` needs to finish an order. `orderId`, `phase`, `txHash`,
 * `txExpiresAt` and `mayBePaid` are as in PurchaseProgress; older versions did
 * not save `mayBePaid`, and only `false` says that nothing was taken.
 *
 * - `asset`:      what the order is paid with; null if unknown.
 * - `walletName`: the wallet it is paid from.
 * - `vaultPath`:  the vault of that wallet, if one was set.
 * - `apiUrl`:     the API that the order was made on.
 * - `keyFingerprint`: which API key made it. Not in the records of older versions.
 * - `passphraseEnv`: the name of the environment variable with the wallet's passphrase.
 * - `expired`:    the order expired although a payment may have been taken. Kept
 *                 as evidence; resuming can only fail.
 * - `savedAt`:    ISO-8601 of the save.
 */
export interface LastOrderState {
  orderId: string;
  txHash?: string;
  txExpiresAt?: number;
  phase?: 'unpaid' | 'paid';
  mayBePaid?: boolean;
  asset?: 'usdc' | 'xlm' | null;
  walletName?: string;
  vaultPath?: string;
  apiUrl?: string;
  keyFingerprint?: string;
  passphraseEnv?: string;
  expired?: boolean;
  savedAt?: string;
}

function keyFingerprint(apiKey: string): string {
  return crypto.createHash('sha256').update(apiKey).digest('hex').slice(0, 16);
}

/** Returns whether the order was saved. */
function saveOrder(state: LastOrderState): boolean {
  try {
    const p = orderFile(state.orderId);
    fs.mkdirSync(path.dirname(p), { recursive: true, mode: 0o700 });
    // Atomic write via tmp + rename, same pattern as config.ts.
    const body = JSON.stringify({ savedAt: new Date().toISOString(), ...state }, null, 2);
    const tmp = `${p}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
    try {
      const fd = fs.openSync(tmp, 'w', 0o600);
      try {
        fs.writeFileSync(fd, body);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      fs.renameSync(tmp, p);
    } catch {
      try {
        fs.unlinkSync(tmp);
      } catch {
        /* temp not created */
      }
      throw new Error('save failed');
    }
    // Belt-and-braces mode enforcement — some filesystems drop the
    // mode on rename.
    try {
      fs.chmodSync(p, 0o600);
    } catch {
      /* non-fatal */
    }
    return true;
  } catch {
    process.stderr.write(
      `⚠ Could not save order ${state.orderId} to ${process.env.CARDS402_CONFIG_DIR || '~/.cards402'}.\n` +
        '  Keep the order id: you need it if this purchase is interrupted.\n',
    );
    // An older record would let --resume pay again without checking this tx.
    const stale = loadSavedOrder(state.orderId);
    if (state.txHash && stale && stale.txHash !== state.txHash) {
      clearOrder(state.orderId);
      if (loadSavedOrder(state.orderId)) {
        throw new Error('the payment could not be recorded, so it was not sent');
      }
    }
    return false;
  }
}

// F1-purchase (2026-04-16): size cap matching config.ts's MAX_CONFIG_BYTES.
// The last-order file is tiny (<1 KB typically). A multi-GB file from disk
// corruption or a symlink to a large file would OOM the process.
const MAX_LAST_ORDER_BYTES = 16 * 1024;

// Takes a function because finding the path throws when there is no home directory.
function readOrder(locate: () => string): LastOrderState | null {
  try {
    const file = locate();
    // F1-purchase: check size before reading.
    const stat = fs.statSync(file);
    if (stat.size > MAX_LAST_ORDER_BYTES) return null;
    const raw = fs.readFileSync(file, 'utf8');
    const trimmed = raw.trim();
    if (!trimmed) return null;
    if (trimmed.startsWith('{')) {
      // JSON form
      const parsed = JSON.parse(trimmed) as Partial<LastOrderState>;
      if (!parsed.orderId || typeof parsed.orderId !== 'string') return null;
      const { asset } = parsed;
      return {
        orderId: parsed.orderId,
        txHash: typeof parsed.txHash === 'string' ? parsed.txHash : undefined,
        txExpiresAt: typeof parsed.txExpiresAt === 'number' ? parsed.txExpiresAt : undefined,
        phase: parsed.phase === 'paid' || parsed.phase === 'unpaid' ? parsed.phase : undefined,
        mayBePaid: typeof parsed.mayBePaid === 'boolean' ? parsed.mayBePaid : undefined,
        walletName: typeof parsed.walletName === 'string' ? parsed.walletName : undefined,
        vaultPath: typeof parsed.vaultPath === 'string' ? parsed.vaultPath : undefined,
        apiUrl: typeof parsed.apiUrl === 'string' ? parsed.apiUrl : undefined,
        keyFingerprint:
          typeof parsed.keyFingerprint === 'string' ? parsed.keyFingerprint : undefined,
        passphraseEnv: typeof parsed.passphraseEnv === 'string' ? parsed.passphraseEnv : undefined,
        expired: parsed.expired === true || undefined,
        asset: asset === 'usdc' || asset === 'xlm' || asset === null ? asset : undefined,
        savedAt: typeof parsed.savedAt === 'string' ? parsed.savedAt : undefined,
      };
    }
    // Legacy bare-line form — first line is the order id.
    const orderId = trimmed.split('\n')[0]?.trim();
    if (!orderId) return null;
    return { orderId };
  } catch {
    return null;
  }
}

/** Read the last-order file of an older version: JSON, or a bare order id. */
export function loadLastOrder(): LastOrderState | null {
  return readOrder(lastOrderFile);
}

export function loadSavedOrder(orderId: string): LastOrderState | null {
  const last = loadLastOrder();
  return readOrder(() => orderFile(orderId)) ?? (last?.orderId === orderId ? last : null);
}

function savedOrders(): LastOrderState[] {
  let files: string[] = [];
  try {
    files = fs.readdirSync(stateDir()).filter((f) => /^order-.+\.json$/.test(f));
  } catch {
    /* nothing saved yet */
  }
  const orders = [loadLastOrder(), ...files.map((f) => readOrder(() => path.join(stateDir(), f)))];
  // By id, so a newer record replaces the last-order one.
  return [...new Map(orders.flatMap((o) => (o ? [[o.orderId, o]] : []))).values()];
}

/** Saved orders that may be paid and can still be finished. */
function openPayments(): LastOrderState[] {
  return savedOrders().filter((o) => o.mayBePaid !== false && !o.expired);
}

// An older record has no expiry, but was saved after its tx was signed.
function txExpiry({ txExpiresAt, savedAt }: LastOrderState): number | undefined {
  return (
    txExpiresAt ?? (Math.floor(Date.parse(savedAt ?? '') / 1000) + MAX_TX_LIFETIME_S || undefined)
  );
}

/**
 * Bring a saved record up to date with the order's status: clear it once it has no more use, or
 * return it with what the status and the ledger say about its payment. It is kept once `signal`
 * aborts, as nobody receives the outcome.
 */
export async function reviewSavedOrder(
  orderId: string,
  phase: OrderPhase,
  signal?: AbortSignal,
): Promise<LastOrderState | null> {
  const saved = loadSavedOrder(orderId);
  if (!saved) return null;
  const { txHash } = saved;
  if (phase === 'awaiting_approval' && !txHash) return { ...saved, mayBePaid: false };
  if (phase === 'awaiting_payment' || phase === 'expired') {
    const lookUp = txHash && saved.phase !== 'paid' && saved.mayBePaid !== false;
    if (
      lookUp &&
      (await checkSorobanTxLanded(txHash, { expiresAt: txExpiry(saved) })) === 'dropped'
    )
      saved.mayBePaid = false;
    if (phase === 'awaiting_payment') return saved;
    if (saved.mayBePaid !== false) {
      const kept = { ...saved, expired: true };
      saveOrder(kept);
      return kept;
    }
  } else if (phase !== 'failed' && phase !== 'refunded' && phase !== 'rejected') {
    return saved;
  }
  if (!signal?.aborted) clearOrder(orderId);
  return null;
}

export function clearOrder(orderId: string): void {
  const files = [() => orderFile(orderId)];
  if (loadLastOrder()?.orderId === orderId) files.push(lastOrderFile);
  for (const file of files) {
    try {
      fs.unlinkSync(file());
    } catch {
      /* non-fatal */
    }
  }
}

/**
 * purchaseCardOWS, keeping the order on disk until its outcome is final so
 * that `purchase --resume` can finish it. Shared by the CLI and the MCP tool.
 *
 * `signal` is checked before the order is created, after it is created, and just
 * before a signed payment is first sent. It does not interrupt retries of a
 * request already under way: creating the order, adding a trustline, or
 * re-sending the same signed transaction while the network is busy. Once it
 * aborts the order is kept, as nobody receives the outcome.
 */
export async function purchaseAndSave(
  opts: PurchaseCardOwsOpts & { passphraseEnv?: string },
  asset: 'usdc' | 'xlm' | null,
  signal?: AbortSignal,
): Promise<Awaited<ReturnType<typeof purchaseCardOWS>>> {
  if (signal?.aborted) {
    throw new Error('the request was cancelled before an order was created, so nothing was bought');
  }
  let knownHash = typeof opts.resume === 'object' ? opts.resume.txHash : undefined;
  /** Whether the order had a record when this process last read or saved it. */
  let recorded = typeof opts.resume === 'object';
  const save = (from: PurchaseProgress | ResumableError) => {
    const { orderId, phase, txHash, txExpiresAt, mayBePaid } = from;
    // With any other cause, the server may not have accepted the key of this resume.
    const { cause } = from as Partial<ResumableError>;
    const accepted = !opts.resume || !cause || cause instanceof WaitTimeoutError;
    const origin = accepted
      ? {
          walletName: opts.walletName,
          vaultPath: opts.vaultPath,
          passphraseEnv: opts.passphraseEnv,
          apiUrl: opts.baseUrl,
          keyFingerprint: keyFingerprint(opts.apiKey),
        }
      : loadSavedOrder(orderId);
    recorded = saveOrder({ ...origin, orderId, phase, txHash, txExpiresAt, mayBePaid, asset });
    knownHash = txHash;
  };
  const clear = (orderId: string) => {
    if (!signal?.aborted) clearOrder(orderId);
  };
  /** The saved record, if another process has sent a payment since. */
  const otherPayment = (orderId: string) => {
    const saved = loadSavedOrder(orderId);
    return saved?.txHash && saved.txHash !== knownHash ? saved : undefined;
  };
  /** Like otherPayment, but also when another process has finished the order. */
  const takenOver = (orderId: string): LastOrderState | undefined => {
    const saved = loadSavedOrder(orderId);
    const finished = recorded && (!saved || saved.expired);
    return otherPayment(orderId) ?? (finished ? (saved ?? { orderId }) : undefined);
  };
  const takenOverError = ({ orderId, txHash, txExpiresAt }: LastOrderState, cause?: unknown) => {
    const reason = 'another process is already paying it';
    return new ResumableError(orderId, reason, 'unpaid', txHash, cause, { txExpiresAt });
  };
  try {
    const card = await purchaseCardOWS({
      ...opts,
      paymentAsset: asset ?? undefined,
      onProgress: (progress) => {
        const { orderId, txHash, txExpiresAt } = progress;
        const other = takenOver(orderId);
        if (other) throw takenOverError(other);
        if (signal?.aborted) {
          const reason = 'the request was cancelled before a payment was sent';
          throw new ResumableError(orderId, reason, 'unpaid', undefined, undefined, {
            mayBePaid: false,
          });
        }
        if (!asset) {
          throw new ResumableError(
            orderId,
            'it still has to be paid, but the asset to pay with was not saved. Add --asset usdc or --asset xlm to the command below',
            'unpaid',
            txHash,
            undefined,
            { txExpiresAt, mayBePaid: false },
          );
        }
        save(progress);
        if (recorded && !opts.resume && !txHash) {
          process.stderr.write(
            `→ Order ${orderId} created. If this is interrupted, run: cards402 purchase --resume ${orderId}\n`,
          );
        }
      },
    });
    clear(card.order_id);
    return card;
  } catch (err) {
    if (err instanceof OrderFailedError) {
      const saved = loadSavedOrder(err.orderId);
      if (err.mayBePaid) {
        if (saved) saveOrder({ ...saved, expired: true });
      } else {
        // An expired order gets here only if the ledger shows that this tx took nothing.
        if (saved?.txHash && (err.raw as { reason?: string }).reason !== 'expired') {
          err.message += ` The payment sent for it was ${saved.txHash}.`;
        }
        if (!otherPayment(err.orderId)) clear(err.orderId);
      }
    }
    if (err instanceof ResumableError) {
      const other = takenOver(err.orderId);
      if (other) {
        // An error about this process's own payment still holds.
        if (err.mayBePaid && (!other.txHash || other.txHash === err.txHash)) throw err;
        throw takenOverError(other, err.cause ?? err);
      }
      // A bare id that only waited taught us nothing worth saving.
      if (typeof opts.resume !== 'string' || !err.mayBePaid) save(err);
    }
    throw err;
  }
}

/** What to add to the resume command if nothing was sent because the wallet could not be used. */
export function walletHint(err: ResumableError): string {
  if (err.mayBePaid) return '';
  for (let cause = err.cause; cause instanceof Error; cause = cause.cause) {
    // The code of every error from the native wallet library, and of nothing else here.
    if ((cause as { code?: string }).code === 'GenericFailure') {
      return 'The wallet could not be opened or signed with. If its settings are wrong or missing, add --passphrase-env <ENVNAME> or --vault-path <path>.\n';
    }
  }
  return '';
}

/** The MCP server's environment variables, with `file` for the ones that are not set. */
function configFromEnv(
  file?: Cards402Config | null,
): (Omit<Partial<Cards402Config>, 'api_key'> & { api_key: string }) | null {
  const apiKey = process.env.CARDS402_API_KEY;
  if (!apiKey) return null;
  const { baseUrl } = resolveCredentials({
    apiKey,
    baseUrl: process.env.CARDS402_BASE_URL || file?.api_url || 'https://api.cards402.com/v1',
  });
  return {
    api_key: apiKey,
    api_url: baseUrl,
    wallet_name: process.env.OWS_WALLET_NAME,
    vault_path: process.env.OWS_VAULT_PATH ?? file?.vault_path,
    passphrase_env: process.env.OWS_WALLET_PASSPHRASE
      ? 'OWS_WALLET_PASSPHRASE'
      : file?.passphrase_env,
  };
}

function printCard(card: {
  number: string;
  cvv: string;
  expiry: string;
  brand: string | null;
  order_id: string;
}): void {
  process.stdout.write('\n');
  process.stdout.write('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n');
  process.stdout.write(' Card delivered\n');
  process.stdout.write('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n');
  process.stdout.write(`  Number: ${card.number}\n`);
  process.stdout.write(`  CVV:    ${card.cvv}\n`);
  process.stdout.write(`  Expiry: ${card.expiry}\n`);
  if (card.brand) process.stdout.write(`  Brand:  ${card.brand}\n`);
  process.stdout.write(`  Order:  ${card.order_id}\n`);
  process.stdout.write('\n');
  process.stdout.write(
    'The card details above are sensitive — save them to a secrets store immediately and do not log them.\n',
  );
}

export async function purchaseCommand(argv: string[]): Promise<number> {
  const args = parseArgs(argv);
  if (args.help) {
    usage();
    return 0;
  }

  // Reject unknown --asset values up front so `--asset usd` doesn't
  // silently fall through to the auto-pick path.
  if (args.assetInvalid) {
    process.stderr.write(
      `error: --asset must be 'xlm', 'usdc', or 'auto' (got: ${args.assetInvalid})\n`,
    );
    return 2;
  }

  // --resume and --amount are mutually exclusive; --resume doesn't need --amount.
  if (args.resume && args.amount) {
    process.stderr.write('error: --resume and --amount cannot be used together\n');
    return 2;
  }
  if (!args.resume && !args.amount) {
    process.stderr.write('error: --amount <USDC> is required (or --resume <order-id>)\n\n');
    usage();
    return 2;
  }
  if (args.amount) {
    // Bounds mirror backend/src/api/orders.js and the MCP tool: decimal
    // string with ≤2 fractional digits, min $0.01, max $10,000. Fail
    // locally so the CLI gives a specific error instead of a backend 400.
    if (!/^\d+(\.\d{1,2})?$/.test(args.amount)) {
      process.stderr.write(
        `error: --amount must be a decimal string with up to 2 decimal places (got: ${args.amount})\n`,
      );
      return 2;
    }
    const amt = parseFloat(args.amount);
    if (amt < 0.01) {
      process.stderr.write('error: --amount must be at least 0.01 (one US cent)\n');
      return 2;
    }
    if (amt > 10000) {
      process.stderr.write(
        "error: --amount cannot exceed 10000 (Pathward's per-card balance ceiling). Issue multiple cards for larger spends.\n",
      );
      return 2;
    }
  }

  const saved = args.resume ? loadSavedOrder(args.resume) : null;
  const wallet = saved?.walletName;
  const fits = <T extends { wallet_name?: string }>(c: T | null) =>
    c && (!wallet || c.wallet_name === wallet) ? c : null;
  const madeOrder = <T extends { api_key?: string }>(c: T | null) =>
    c?.api_key && keyFingerprint(c.api_key) === saved?.keyFingerprint ? c : null;
  const fromFile = madeOrder(loadCards402Config());
  const serverKey = process.env.CARDS402_API_KEY;
  const fromServer =
    serverKey && madeOrder({ api_key: serverKey }) ? configFromEnv(fits(fromFile)) : null;
  // If both have the order's key, the one that names its wallet also has the right passphrase.
  // If neither names it, it came from --wallet-name, which goes with the config file.
  const origin = fits(fromServer) ?? fits(fromFile) ?? fromFile ?? fromServer;
  const config = origin
    ? {
        ...origin,
        api_url: saved?.apiUrl ?? origin.api_url,
        wallet_name: wallet ?? origin.wallet_name,
      }
    : // The environment wins when both name the saved wallet, as in resolveCredentials.
      ((wallet && wallet === process.env.OWS_WALLET_NAME
        ? configFromEnv(fits(loadCards402Config()))
        : null) ??
      fits(loadCards402Config()) ??
      fits(configFromEnv()) ??
      (args.walletName ? (loadCards402Config() ?? configFromEnv()) : null));
  if (!config && wallet) {
    process.stderr.write(
      `error: order ${args.resume} was created with the wallet "${wallet}", but neither ~/.cards402/config.json\n` +
        'nor OWS_WALLET_NAME with CARDS402_API_KEY uses it. Set those to the ones the order was created\n' +
        'with, or pass --wallet-name if the api key is the right one.\n',
    );
    return 1;
  }
  if (!config) {
    process.stderr.write(
      `error: no cards402 config found at ~/.cards402/config.json

Run 'cards402 onboard --claim <code>' first to set up credentials.
Your operator can mint a claim code from https://cards402.com/dashboard.
`,
    );
    return 1;
  }

  // Resolve wallet name. The onboard command writes a unique wallet_name
  // to config (derived from the claim code suffix) specifically to avoid
  // cross-agent collisions. Falling back to a static default here would
  // reintroduce the bug onboard.ts closed. If wallet_name is missing,
  // the config is from an old onboarding or was hand-edited — either way
  // we refuse to proceed rather than silently colliding.
  const walletName = args.walletName || config.wallet_name;
  if (!walletName) {
    process.stderr.write(
      'error: no wallet_name in ~/.cards402/config.json and no --wallet-name passed.\n' +
        "Either pass --wallet-name <name>, or re-run 'cards402 onboard --claim <code>'\n" +
        'to write a fresh config with a unique wallet name.\n',
    );
    return 1;
  }

  // F12: vault_path and passphrase_env both come from config first, then
  // CLI overrides. The passphrase value is read from process.env at call
  // time; only the env var NAME is ever stored in config.
  const vaultPath = args.vaultPath ?? saved?.vaultPath ?? config.vault_path;
  const passphraseEnv = args.passphraseEnv ?? saved?.passphraseEnv ?? config.passphrase_env;
  const passphrase = passphraseEnv ? process.env[passphraseEnv] : undefined;
  if (passphraseEnv && !passphrase) {
    process.stderr.write(
      `error: --passphrase-env ${passphraseEnv} is set in config but the env var is empty.\n` +
        `Set ${passphraseEnv} to your wallet passphrase before running purchase.\n`,
    );
    return 2;
  }

  // Resolve the payment asset. If the user didn't pass --asset we auto-pick
  // based on what the wallet actually holds — agents that try to pay in an
  // asset they have no balance for is the #1 failure mode in early piloting.
  // Rule:
  //   - explicit --asset wins always
  //   - on resume, the asset saved with the order, or null if unknown
  //   - otherwise: pick USDC if the wallet has enough USDC to cover the
  //     order, else pick XLM
  let paymentAsset: 'xlm' | 'usdc' | null;
  if (args.asset) {
    paymentAsset = args.asset;
  } else if (args.resume) {
    paymentAsset = saved?.asset ?? null;
  } else {
    try {
      const bal = await getOWSBalance(walletName, vaultPath);
      const usdcBal = parseFloat(bal.usdc || '0');
      const wantUsdc = parseFloat(args.amount || '0');
      if (usdcBal >= wantUsdc && wantUsdc > 0) {
        paymentAsset = 'usdc';
        process.stdout.write(
          `→ Auto-picked USDC (wallet has ${usdcBal.toFixed(2)} USDC; covers $${wantUsdc.toFixed(2)})\n`,
        );
      } else {
        paymentAsset = 'xlm';
        if (usdcBal > 0) {
          process.stdout.write(
            `→ Auto-picked XLM (wallet has only ${usdcBal.toFixed(2)} USDC; needs $${wantUsdc.toFixed(2)})\n`,
          );
        } else {
          process.stdout.write(`→ Auto-picked XLM (no USDC in wallet)\n`);
        }
      }
    } catch {
      // Horizon down or unactivated wallet — fall back to XLM (no
      // trustline required) and let payViaContractOWS surface the real
      // error if the wallet really has nothing.
      paymentAsset = 'xlm';
      process.stdout.write(
        `→ Could not read balance from Horizon — defaulting to XLM. Pass --asset usdc to override.\n`,
      );
    }
  }

  let resume: PurchaseCardOwsOpts['resume'];
  if (args.resume) {
    resume = args.resume;
    if (saved) {
      const { orderId, txHash, phase, mayBePaid } = saved;
      resume = { orderId, txHash, phase, mayBePaid, txExpiresAt: txExpiry(saved) };
    }
    process.stdout.write(
      `→ Resuming order ${args.resume}` +
        (saved?.txHash ? ` (prior tx: ${saved.txHash.slice(0, 8)}…)` : '') +
        `…\n`,
    );
  } else {
    for (const { orderId } of openPayments()) {
      process.stderr.write(
        `⚠ Order ${orderId} is unfinished and a payment may have been sent for it. To finish it, run:\n` +
          `  cards402 purchase --resume ${orderId}\n`,
      );
    }
    process.stdout.write(`→ Purchasing $${args.amount} card via ${paymentAsset?.toUpperCase()}…\n`);
  }

  try {
    // A config file without a key leaves it to the environment.
    const { apiKey = '', baseUrl } = resolveCredentials({
      apiKey: config.api_key,
      baseUrl: config.api_url,
    });
    const card = await purchaseAndSave(
      {
        apiKey,
        baseUrl,
        walletName,
        // amount is unused on resume but the type requires it; pass '0' safely.
        amountUsdc: args.amount ?? '0',
        passphrase,
        passphraseEnv,
        vaultPath,
        resume,
      },
      paymentAsset,
    );
    printCard(card);
    return 0;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const typed = err instanceof OrderFailedError || err instanceof ResumableError;
    process.stderr.write(typed ? `\nerror: ${msg}\n` : `error: purchase failed: ${msg}\n`);
    if (err instanceof ResumableError && loadSavedOrder(err.orderId)) {
      process.stderr.write(
        `Resume with: cards402 purchase --resume ${err.orderId}\n${walletHint(err)}`,
      );
    }
    const { status } = ((err as Error).cause ?? err) as { status?: number };
    if (saved && !origin && (status === 401 || status === 404)) {
      process.stderr.write(
        saved.keyFingerprint
          ? `Order ${saved.orderId} was made with a different API key. Neither ~/.cards402/config.json nor CARDS402_API_KEY has it.\n`
          : `Order ${saved.orderId} may have been made with a different API key.\n`,
      );
    }
    return 1;
  }
}
