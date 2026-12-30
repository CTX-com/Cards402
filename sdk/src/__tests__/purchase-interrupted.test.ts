// Once a payment was or may have been sent, an interrupted purchase must stay resumable: a plain
// failure loses the order and invites the agent to pay for a second card. Only the wallet, the
// Soroban network and fetch are stubbed.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';

const handlers = vi.hoisted(() => [] as Array<(req: unknown) => Promise<unknown>>);
vi.mock('@modelcontextprotocol/sdk/server/index.js', () => ({
  Server: class {
    setRequestHandler(_schema: unknown, handler: (req: unknown) => Promise<unknown>) {
      handlers.push(handler);
    }
  },
}));
vi.mock('@ctx.com/stellar-ows-core', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getWallet: () => ({
    name: 'w',
    accounts: [
      {
        chainId: 'stellar:pubnet',
        address: 'GA3LSASMTRHWUKOUJ4VXQS6NT2S5GUHZO76MW2CZUQUWC7LSXQROAMGU',
      },
    ],
  }),
  signTransaction: () => ({ signature: '00'.repeat(64) }),
}));
vi.mock('../soroban', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  buildContractPaymentTx: vi.fn(),
  submitSorobanTx: vi.fn(),
}));

import { Horizon, Keypair } from '@stellar/stellar-sdk';
import { purchaseCardOWS, type PurchaseCardOwsOpts } from '../ows';
import { purchaseCard } from '../stellar';
import { buildContractPaymentTx, submitSorobanTx } from '../soroban';
import { AuthError, OrderFailedError, ResumableError } from '../errors';
import { saveCards402Config } from '../config';
import { loadLastOrder, loadSavedOrder, purchaseCommand } from '../commands/purchase';

const ORDER_ID = 'order-1';
const PAYMENT = {
  type: 'soroban_contract' as const,
  contract_id: 'CB2JZVAJYFJZV4FMVTE2QCSF7EZKQ6SQB44JKON24WHZPRO43HRKUSA3',
  order_id: ORDER_ID,
  usdc: { amount: '10.00', asset: 'USDC:ISSUER' },
  xlm: { amount: '72.00' },
};
const CARD = { number: '4111', cvv: '123', expiry: '12/30', brand: 'Visa' };
const API = 'https://api.test/v1';

type Reply = () => Response;
const json =
  (status: number, body: unknown): Reply =>
  () =>
    new Response(JSON.stringify(body), { status });
const text =
  (status: number, body: string): Reply =>
  () =>
    new Response(body, { status });
const event =
  (body: object): Reply =>
  () =>
    new Response(`data: ${JSON.stringify(body)}\n\n`, { status: 200 });
const networkDown: Reply = () => {
  throw new TypeError('fetch failed');
};
const awaitingPayment = json(200, { phase: 'awaiting_payment', payment: PAYMENT });

const approvalNeeded = json(202, { order_id: ORDER_ID, phase: 'awaiting_approval' });
const ready = event({ phase: 'ready', card: CARD });
const EXPIRES = 1_000;

/**
 * `order` answers the status check, `stream` the wait, `horizon` the tx lookup; `closedAt` is the
 * close time of Horizon's latest ledger.
 */
function stubApi({
  create = json(201, { order_id: ORDER_ID, payment: PAYMENT }),
  order = networkDown,
  stream = order,
  horizon = networkDown,
  closedAt = Date.now() / 1000,
}: {
  create?: Reply;
  order?: Reply;
  stream?: Reply;
  horizon?: Reply;
  closedAt?: number;
} = {}) {
  const root = json(200, {
    history_latest_ledger_closed_at: new Date(closedAt * 1000).toISOString(),
  });
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      if (String(url).includes('horizon')) return url.endsWith('/') ? root() : horizon();
      if (init?.method === 'POST') return create();
      return String(url).endsWith('/stream') ? stream() : order();
    }),
  );
}

type Extra = Pick<PurchaseCardOwsOpts, 'resume' | 'waitForCardOpts' | 'onProgress'>;
const common = {
  apiKey: 'test-key',
  baseUrl: API,
  amountUsdc: '10.00',
  paymentAsset: 'xlm' as const,
};
const flows = [
  [
    'purchaseCardOWS',
    (extra: Extra = {}) => purchaseCardOWS({ ...common, walletName: 'w', ...extra }),
  ],
  [
    'purchaseCard',
    (extra: Extra = {}) =>
      purchaseCard({ ...common, walletSecret: Keypair.random().secret(), ...extra }),
  ],
] as const;

const failure = (p: Promise<unknown>) =>
  p.then(
    () => expect.fail('expected a failure'),
    (e: unknown) => e as Error,
  );
const submitError = (fields: object) => Object.assign(new Error('submit failed'), fields);

let tmpDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cards402-interrupted-test-'));
  vi.stubEnv('CARDS402_CONFIG_DIR', tmpDir);
  vi.spyOn(Math, 'random').mockReturnValue(0); // no retry backoff
  vi.spyOn(Horizon.Server.prototype, 'loadAccount').mockRejectedValue(new Error('offline'));
  vi.mocked(buildContractPaymentTx)
    .mockReset()
    .mockResolvedValue({
      tx: {
        sequence: '1',
        signatures: [],
        sign() {},
        toEnvelope: () => ({ toXDR: () => '' }),
        hash: () => ({ toString: () => 'tx-new' }),
        timeBounds: { minTime: '0', maxTime: String(EXPIRES) },
      },
      server: {},
    } as never);
  vi.mocked(submitSorobanTx).mockReset().mockResolvedValue('tx-new');
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

const interruptions: Array<[string, Reply]> = [
  ['429 rate_limit_exceeded', json(429, { error: 'rate_limit_exceeded' })],
  ['429 too_many_failed_auth_attempts', json(429, { error: 'too_many_failed_auth_attempts' })],
  ['429 too_many_requests', json(429, { error: 'too_many_requests' })],
  ['429 from a proxy', text(429, 'Too many requests')],
  ['500', json(500, { error: 'internal_error' })],
  ['503', json(503, { error: 'service_temporarily_unavailable' })],
  ['401', json(401, { error: 'invalid_api_key' })],
  ['404', json(404, { error: 'order_not_found' })],
  ['network error', networkDown],
];

describe.each(flows)('%s', (_name, purchase) => {
  it.each(interruptions)('after payment, %s is resumable as paid with the hash', async (_n, r) => {
    stubApi({ order: r });
    const err = await failure(purchase());
    expect(err).toBeInstanceOf(ResumableError);
    expect(err).toMatchObject({ orderId: ORDER_ID, phase: 'paid', txHash: 'tx-new' });
    expect(err.message).toContain(ORDER_ID);
    expect(err.message).toContain('tx-new');
    expect(err.message).toContain('do not pay again');
    expect(submitSorobanTx).toHaveBeenCalledTimes(1);
  });

  it('keeps the underlying error as the cause', async () => {
    stubApi({ order: json(401, { error: 'invalid_api_key' }) });
    expect(await failure(purchase())).toMatchObject({ cause: expect.any(AuthError) });
  });

  it('a wait timeout after payment is resumable', async () => {
    stubApi({ order: awaitingPayment, stream: json(500, {}) });
    const err = await failure(purchase({ waitForCardOpts: { timeoutMs: 20, intervalMs: 5 } }));
    expect(err).toBeInstanceOf(ResumableError);
    expect(err).toMatchObject({ phase: 'paid', txHash: 'tx-new' });
  });

  it.each(['failed', 'refunded', 'rejected', 'expired'])(
    'a final %s outcome is not resumable',
    async (phase) => {
      stubApi({ stream: event({ phase }), order: json(200, { phase }) });
      expect(await failure(purchase())).toBeInstanceOf(OrderFailedError);
      expect(await failure(purchase({ resume: ORDER_ID }))).toBeInstanceOf(OrderFailedError);
    },
  );

  it('leaves a failure to create the order alone', async () => {
    stubApi({ create: json(500, { error: 'internal_error' }) });
    const err = await failure(purchase());
    expect(err).not.toBeInstanceOf(ResumableError);
    expect(err).toMatchObject({ code: 'internal_error', status: 500 });
  });

  it('an ambiguous submit interrupted while waiting stays unpaid and keeps the hash', async () => {
    vi.mocked(submitSorobanTx).mockRejectedValue(submitError({ txHash: 'tx-maybe' }));
    stubApi({ order: json(429, {}) });
    const err = await failure(purchase());
    expect(err).toBeInstanceOf(ResumableError);
    expect(err).toMatchObject({ orderId: ORDER_ID, phase: 'unpaid', txHash: 'tx-maybe' });
    expect(err.message).toContain('do not pay again');
  });

  it('a payment that failed on-chain is resumable as unpaid with its hash', async () => {
    vi.mocked(submitSorobanTx).mockRejectedValue(submitError({ failedTxHash: 'tx-failed' }));
    stubApi();
    const err = await failure(purchase());
    expect(err).toBeInstanceOf(ResumableError);
    expect(err).toMatchObject({ orderId: ORDER_ID, phase: 'unpaid', txHash: 'tx-failed' });
  });

  it('an order that expires after the payment carries the hash', async () => {
    stubApi({ order: awaitingPayment, stream: event({ phase: 'expired' }) });
    const err = await failure(purchase());
    expect(err).toBeInstanceOf(OrderFailedError);
    expect(err).toMatchObject({ txHash: 'tx-new' });
    expect(err.message).toContain('tx-new');
    expect(err.message).not.toContain('no funds were taken');
  });

  it('an order awaiting approval says so, and a resume pays it once approved', async () => {
    stubApi({ create: approvalNeeded, order: json(200, { phase: 'awaiting_approval' }) });
    const first = (await failure(purchase())) as ResumableError;
    const { orderId, txHash, phase } = first;
    const second = await failure(purchase({ resume: { orderId, txHash, phase } }));
    for (const err of [first, second]) {
      expect(err).toBeInstanceOf(ResumableError);
      expect(err).toMatchObject({ orderId: ORDER_ID, phase: 'unpaid', mayBePaid: false });
      expect(err.message).toContain('awaiting approval by the account owner');
      expect(err.message).toContain('nothing was sent');
    }
    expect(submitSorobanTx).not.toHaveBeenCalled();

    stubApi({ order: awaitingPayment, stream: ready });
    await purchase({ resume: { orderId, txHash, phase } });
    expect(submitSorobanTx).toHaveBeenCalledTimes(1);
  });

  it('reports the order, then the signed tx before it is sent', async () => {
    const onProgress = vi.fn();
    vi.mocked(submitSorobanTx).mockImplementation(async () => {
      expect(onProgress.mock.calls).toEqual([
        [{ orderId: ORDER_ID, phase: 'unpaid' }],
        [{ orderId: ORDER_ID, phase: 'unpaid', txHash: 'tx-new', txExpiresAt: EXPIRES }],
      ]);
      return 'tx-new';
    });
    stubApi({ order: awaitingPayment, stream: ready });
    await purchase({ onProgress });
    expect(submitSorobanTx).toHaveBeenCalledTimes(1);
  });

  it('a payment that failed on-chain is not described as possibly paid', async () => {
    vi.mocked(submitSorobanTx).mockRejectedValue(submitError({ failedTxHash: 'tx-failed' }));
    stubApi();
    const err = await failure(purchase());
    expect(err).toMatchObject({ mayBePaid: false });
    expect(err.message).toContain('No payment was taken');
  });

  describe('resume', () => {
    const known = {
      orderId: ORDER_ID,
      txHash: 'tx-1',
      phase: 'unpaid' as const,
      txExpiresAt: EXPIRES,
    };

    it.each(interruptions)('keeps the context when the first check hits %s', async (_n, r) => {
      stubApi({ order: r });
      const err = await failure(purchase({ resume: known }));
      expect(err).toBeInstanceOf(ResumableError);
      expect(err).toMatchObject(known);
      expect(submitSorobanTx).not.toHaveBeenCalled();
    });

    it.each(interruptions)('keeps the context when the wait hits %s', async (_n, r) => {
      let checks = 0;
      stubApi({ order: () => (checks++ ? r() : awaitingPayment()), stream: r });
      const err = await failure(purchase({ resume: known }));
      expect(err).toBeInstanceOf(ResumableError);
      expect(err).toMatchObject(known);
      expect(submitSorobanTx).not.toHaveBeenCalled();
    });

    it('a bare order id is resumable and warns against paying again', async () => {
      stubApi({ order: json(429, {}) });
      const err = await failure(purchase({ resume: ORDER_ID }));
      expect(err).toBeInstanceOf(ResumableError);
      expect(err).toMatchObject({ orderId: ORDER_ID, txHash: undefined });
      expect(err.message).toContain('do not pay again');
    });

    it('pays an unpaid order when given its payment instructions', async () => {
      stubApi({ order: awaitingPayment, stream: event({ phase: 'ready', card: CARD }) });
      const card = await purchase({ resume: { orderId: ORDER_ID, payment: PAYMENT } });
      expect(card).toEqual({ ...CARD, order_id: ORDER_ID });
      expect(submitSorobanTx).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['landed', known, json(200, { successful: true }), 0],
      ['cannot be looked up', known, networkDown, 0],
      ['landed, given payment too', { ...known, payment: PAYMENT }, json(200, {}), 0],
      ['was confirmed', { ...known, phase: 'paid' as const, payment: PAYMENT }, text(404, ''), 0],
      ['was dropped', known, text(404, ''), 1],
      ['failed on-chain', known, json(200, { successful: false }), 1],
    ])('when the earlier tx %s, resubmits only if safe', async (_n, resume, horizon, submits) => {
      stubApi({ order: awaitingPayment, stream: event({ phase: 'ready', card: CARD }), horizon });
      await purchase({ resume });
      expect(submitSorobanTx).toHaveBeenCalledTimes(submits);
    });

    it('keeps the earlier hash when a resubmit fails before sending', async () => {
      vi.mocked(buildContractPaymentTx).mockRejectedValue(new Error('simulation failed'));
      stubApi({ order: awaitingPayment, horizon: text(404, '') });
      const err = await failure(purchase({ resume: known }));
      expect(err).toBeInstanceOf(ResumableError);
      expect(err).toMatchObject(known);
    });

    const bare = { orderId: ORDER_ID };
    const ledgers = {
      landed: { horizon: json(200, { successful: true }) },
      failed: { horizon: json(200, { successful: false }) },
      'absent and past expiry': { horizon: text(404, '') },
      'absent, Horizon behind': { horizon: text(404, ''), closedAt: EXPIRES - 1 },
      unreachable: { horizon: networkDown },
    };
    const never: string[] = [];
    const always = Object.keys(ledgers);
    const ifNotTaken = ['failed', 'absent and past expiry'];
    // For each resume shape, the ledger answers with which an order awaiting payment is paid.
    const shapes: Array<[string, Extra['resume'], string[]]> = [
      ['order id', ORDER_ID, never],
      ['{}', bare, never],
      ['{phase: paid}', { ...bare, phase: 'paid' }, never],
      ['{txHash}', { ...bare, txHash: 'tx-1' }, never],
      ['{txHash, phase: paid}', { ...known, phase: 'paid', payment: PAYMENT }, never],
      ['{phase: unpaid}', { ...bare, phase: 'unpaid' }, always],
      ['{payment}', { ...bare, payment: PAYMENT }, always],
      ['{txHash, phase: unpaid}', known, ifNotTaken],
      ['{txHash, payment}', { ...known, phase: undefined, payment: PAYMENT }, ifNotTaken],
      ['{txHash, phase: unpaid}, expiry unknown', { ...known, txExpiresAt: undefined }, ['failed']],
    ];
    const phases = [
      'awaiting_payment',
      'awaiting_approval',
      'processing',
      'ready',
      'failed',
      'refunded',
      'rejected',
      'expired',
    ];
    const table = shapes.flatMap(([shape, resume, paid]) =>
      phases.flatMap((phase) =>
        Object.entries(ledgers).map(([ledger, answers]) => {
          const submits = phase === 'awaiting_payment' && paid.includes(ledger) ? 1 : 0;
          return { shape, resume, phase, ledger, answers, submits };
        }),
      ),
    );
    it.each(table)(
      '$shape, order $phase, tx $ledger: submits $submits',
      async ({ resume, phase, answers, submits }) => {
        const order = {
          phase,
          ...(phase === 'awaiting_payment' && { payment: PAYMENT }),
          ...(phase === 'ready' && { card: CARD }),
        };
        stubApi({ order: json(200, order), stream: ready, ...answers });
        await purchase({ resume }).catch(() => {});
        expect(submitSorobanTx).toHaveBeenCalledTimes(submits);
      },
    );

    it('without an expiry, pays once a retry with the error fields can prove the drop', async () => {
      const noExpiry = { ...known, txExpiresAt: undefined };
      stubApi({ order: awaitingPayment, stream: json(401, {}), horizon: text(404, '') });
      const err = (await failure(purchase({ resume: noExpiry }))) as ResumableError;
      expect(submitSorobanTx).not.toHaveBeenCalled();
      const { orderId, txHash, phase, txExpiresAt } = err;
      expect(txExpiresAt).toBeGreaterThanOrEqual(Math.floor(Date.now() / 1000) + 180);

      stubApi({
        order: awaitingPayment,
        stream: ready,
        horizon: text(404, ''),
        closedAt: txExpiresAt! + 1,
      });
      await purchase({ resume: { orderId, txHash, phase, txExpiresAt } });
      expect(submitSorobanTx).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['{payment}', { ...bare, payment: PAYMENT }],
      ['{phase: unpaid}', { ...bare, phase: 'unpaid' as const }],
    ])('%s stays unpaid when the first check fails, then pays', async (_n, resume) => {
      stubApi({ order: json(429, {}) });
      const err = (await failure(purchase({ resume }))) as ResumableError;
      expect(err).toMatchObject({ phase: 'unpaid', txHash: undefined, mayBePaid: false });
      expect(err.message).toContain('No payment was taken');

      stubApi({ order: awaitingPayment, stream: ready });
      await purchase({ resume: { orderId: err.orderId, txHash: err.txHash, phase: err.phase } });
      expect(submitSorobanTx).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['a malformed id', 'not/an/id', 'invalid_order_id'],
      ['an unknown id', ORDER_ID, 'order_not_found'],
      ['an unknown id, unpaid', { ...bare, phase: 'unpaid' as const }, 'order_not_found'],
    ])('surfaces the original error for %s', async (_n, resume, code) => {
      stubApi({ order: json(404, { error: 'order_not_found' }) });
      const err = await failure(purchase({ resume }));
      expect(err).not.toBeInstanceOf(ResumableError);
      expect(err).toMatchObject({ code });
      expect(err.message).not.toContain('may have been sent');
    });

    it.each([
      ['landed', json(200, { successful: true }), 'tx-1'],
      ['cannot be looked up', networkDown, 'tx-1'],
      ['failed on-chain', json(200, { successful: false }), undefined],
      ['was dropped', text(404, ''), undefined],
    ])('an order that expired although its tx %s', async (_n, horizon, txHash) => {
      stubApi({ order: json(200, { phase: 'expired' }), horizon });
      const err = await failure(purchase({ resume: known }));
      expect(err).toBeInstanceOf(OrderFailedError);
      expect(err).toMatchObject({ txHash });
      expect(err.message.includes('Do not pay again')).toBe(txHash !== undefined);
      expect(err.message).not.toContain('no funds were taken');
    });

    it('looks the tx up on the network it was sent to', async () => {
      stubApi({ order: awaitingPayment, stream: json(401, {}) });
      const networkPassphrase = 'Test SDF Network ; September 2015';
      await failure(purchase({ resume: known, networkPassphrase } as Extra));
      const urls = vi.mocked(fetch).mock.calls.map(([url]) => String(url));
      expect(urls).toContain('https://horizon-testnet.stellar.org/transactions/tx-1');
    });
  });
});

it('purchaseCard leaves errors from before the payment was sent alone', async () => {
  const simulation = new Error('simulation failed');
  vi.mocked(buildContractPaymentTx).mockRejectedValue(simulation);
  stubApi();
  expect(await failure(flows[1][1]())).toBe(simulation);
});

describe('CLI saved state', () => {
  const lastOrder = () => path.join(tmpDir, 'last-order');
  const save = (state: object | string) =>
    fs.writeFileSync(lastOrder(), typeof state === 'string' ? state : JSON.stringify(state));
  const saved = () => loadSavedOrder(ORDER_ID);
  const buy = ['--amount', '10.00', '--asset', 'xlm'];
  const paidFn = () => vi.mocked(buildContractPaymentTx).mock.calls.map(([opts]) => opts.fn);
  let stderr: { mock: { calls: unknown[][] } };
  const errors = () => stderr.mock.calls.join('');

  beforeEach(() => {
    saveCards402Config({
      api_key: 'test-key',
      api_url: API,
      wallet_name: 'w',
      created_at: new Date().toISOString(),
    });
    vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  });
  afterEach(() => fs.chmodSync(tmpDir, 0o700));

  it('saves the order, phase, hash and asset of an interrupted purchase', async () => {
    stubApi({ order: json(429, {}) });
    expect(await purchaseCommand(buy)).toBe(1);
    expect(errors()).toContain(`cards402 purchase --resume ${ORDER_ID}`);
    expect(saved()).toMatchObject({
      orderId: ORDER_ID,
      phase: 'paid',
      txHash: 'tx-new',
      asset: 'xlm',
    });
  });

  it('has the order on disk once created and the hash before the send', async () => {
    let built: unknown;
    let sent: unknown;
    const { tx, server } = await buildContractPaymentTx({} as never);
    vi.mocked(buildContractPaymentTx).mockImplementation(async () => {
      built = saved();
      expect(errors()).toContain(`--resume ${ORDER_ID}`);
      return { tx, server };
    });
    vi.mocked(submitSorobanTx).mockImplementation(async () => {
      sent = saved();
      expect(fs.statSync(path.join(tmpDir, `order-${ORDER_ID}.json`)).mode & 0o777).toBe(0o600);
      return 'tx-new';
    });
    stubApi({ stream: ready });
    expect(await purchaseCommand(buy)).toBe(0);
    expect(built).toMatchObject({ orderId: ORDER_ID, phase: 'unpaid', asset: 'xlm' });
    expect(built).toMatchObject({ txHash: undefined });
    expect(sent).toMatchObject({ phase: 'unpaid', txHash: 'tx-new', txExpiresAt: EXPIRES });
    expect(saved()).toBeNull();
    expect(fs.readdirSync(tmpDir)).toEqual(['config.json']);
  });

  it.each([
    ['usdc', [], 'pay_usdc'],
    ['xlm', [], 'pay_xlm'],
    ['xlm', ['--asset', 'usdc'], 'pay_usdc'],
  ])('an unpaid order saved with %s and resumed with %j uses %s', async (asset, flags, fn) => {
    // A USDC balance, so that no trustline is needed.
    vi.mocked(Horizon.Server.prototype.loadAccount).mockResolvedValue({
      balances: [
        {
          asset_type: 'credit_alphanum4',
          asset_code: 'USDC',
          asset_issuer: 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN',
          balance: '50',
        },
      ],
    } as never);
    save({ orderId: ORDER_ID, phase: 'unpaid', asset });
    stubApi({ order: awaitingPayment, stream: ready });
    expect(await purchaseCommand(['--resume', ORDER_ID, ...flags])).toBe(0);
    expect(paidFn()).toEqual([fn]);
  });

  it.each([
    ['unpaid without a hash', { orderId: ORDER_ID, phase: 'unpaid' }],
    ['without a phase', { orderId: ORDER_ID }],
    ['a bare id', `${ORDER_ID}\n`],
  ])('an old last-order file, %s, only waits', async (_n, state) => {
    save(state);
    for (const flags of [[], ['--asset', 'xlm']]) {
      stubApi({ order: awaitingPayment, stream: json(401, {}) });
      expect(await purchaseCommand(['--resume', ORDER_ID, ...flags])).toBe(1);
    }
    expect(submitSorobanTx).not.toHaveBeenCalled();
  });

  it('asks for --asset instead of guessing when an old order has to be paid', async () => {
    const savedAt = new Date(Date.now() - 3_600_000).toISOString();
    save({ orderId: ORDER_ID, phase: 'unpaid', txHash: 'tx-1', savedAt });
    stubApi({ order: awaitingPayment, stream: ready, horizon: text(404, '') });
    expect(await purchaseCommand(['--resume', ORDER_ID])).toBe(1);
    expect(errors()).toContain('Add --asset usdc or --asset xlm');
    expect(submitSorobanTx).not.toHaveBeenCalled();

    expect(await purchaseCommand(['--resume', ORDER_ID, '--asset', 'xlm'])).toBe(0);
    expect(submitSorobanTx).toHaveBeenCalledTimes(1);
  });

  it('pays an approved order with the asset it was created with', async () => {
    stubApi({ create: approvalNeeded });
    expect(await purchaseCommand(buy)).toBe(1);
    expect(errors()).toContain('awaiting approval');
    stubApi({ order: awaitingPayment, stream: ready });
    expect(await purchaseCommand(['--resume', ORDER_ID])).toBe(0);
    expect(paidFn()).toEqual(['pay_xlm']);
  });

  it.each([
    ['first check', 0],
    ['wait', 1],
  ])('a resume interrupted at the %s keeps the unpaid hash', async (_n, answered) => {
    const state = { orderId: ORDER_ID, phase: 'unpaid', txHash: 'tx-1' };
    save(state);
    let checks = 0;
    stubApi({
      order: () => (checks++ < answered ? awaitingPayment() : networkDown()),
      stream: networkDown,
    });
    expect(await purchaseCommand(['--resume', ORDER_ID])).toBe(1);
    expect(saved()).toMatchObject(state);
  });

  it.each([
    ['a failed --resume of an id with no saved state', ['--resume', 'order-2'], false],
    ['a new order that failed before paying', buy, true],
    ['a new order that was interrupted after paying', buy, false],
  ])("keeps another order's payment after %s", async (_n, argv, unsent) => {
    const state = { orderId: 'order-paid', phase: 'paid', txHash: 'tx-paid' };
    save(state);
    if (unsent) vi.mocked(buildContractPaymentTx).mockRejectedValue(new Error('no funds'));
    stubApi();
    expect(await purchaseCommand(argv)).toBe(1);
    expect(loadSavedOrder('order-paid')).toMatchObject(state);
    if (argv === buy) expect(saved()).toMatchObject({ orderId: ORDER_ID });
  });

  it('a 404 for a saved order changes nothing', async () => {
    const state = { orderId: ORDER_ID, phase: 'unpaid', asset: 'xlm' };
    save(state);
    stubApi({ order: json(404, { error: 'order_not_found' }) });
    expect(await purchaseCommand(['--resume', ORDER_ID])).toBe(1);
    expect(errors()).not.toContain('may have been sent');
    expect(JSON.parse(fs.readFileSync(lastOrder(), 'utf8'))).toEqual(state);
    expect(fs.readdirSync(tmpDir).sort()).toEqual(['config.json', 'last-order']);
  });

  it('clears the saved order only when that order finishes', async () => {
    save({ orderId: 'order-paid', phase: 'paid', txHash: 'tx-paid' });
    stubApi({ stream: ready });
    expect(await purchaseCommand(buy)).toBe(0);
    expect(loadLastOrder()).toMatchObject({ orderId: 'order-paid' });
    expect(saved()).toBeNull();

    save({ orderId: ORDER_ID, phase: 'paid', txHash: 'tx-1' });
    stubApi({ order: json(200, { phase: 'ready', card: CARD }) });
    expect(await purchaseCommand(['--resume', ORDER_ID])).toBe(0);
    expect(loadLastOrder()).toBeNull();
  });

  it.each([
    ['keeps', 'landed', json(200, { successful: true }), true],
    ['clears', 'was dropped', text(404, ''), false],
  ])('%s an expired order whose tx %s', async (_n, _tx, horizon, kept) => {
    save({ orderId: ORDER_ID, phase: 'unpaid', txHash: 'tx-1', txExpiresAt: EXPIRES });
    stubApi({ order: json(200, { phase: 'expired' }), horizon });
    expect(await purchaseCommand(['--resume', ORDER_ID])).toBe(1);
    expect(saved() !== null).toBe(kept);
    expect(errors().includes('tx-1')).toBe(kept);
  });

  it('a new purchase warns about orders that may be paid, and goes ahead', async () => {
    save({ orderId: 'order-paid', phase: 'paid', txHash: 'tx-paid' });
    fs.writeFileSync(
      path.join(tmpDir, 'order-unsent.json'),
      JSON.stringify({ orderId: 'unsent', phase: 'unpaid', asset: 'xlm' }),
    );
    stubApi({ stream: ready });
    expect(await purchaseCommand(buy)).toBe(0);
    expect(errors()).toContain('cards402 purchase --resume order-paid');
    expect(errors()).not.toContain('--resume unsent');
  });

  it('buys the card although nothing can be saved', async () => {
    fs.chmodSync(tmpDir, 0o500);
    stubApi({ stream: ready });
    expect(await purchaseCommand(buy)).toBe(0);
    expect(submitSorobanTx).toHaveBeenCalledTimes(1);
    expect(errors()).toContain(`Could not save order ${ORDER_ID}`);
  });

  it('leaves no record saying nothing was sent when saving the hash fails', async () => {
    const { stringify } = JSON;
    vi.spyOn(JSON, 'stringify').mockImplementation(((value: {
      savedAt?: string;
      txHash?: string;
    }) => {
      if (value?.savedAt && value.txHash) throw new Error('disk full');
      return stringify(value);
    }) as never);
    vi.mocked(submitSorobanTx).mockImplementation(async () => {
      expect(saved()).toBeNull();
      return 'tx-new';
    });
    stubApi({ stream: ready });
    expect(await purchaseCommand(buy)).toBe(0);
    expect(submitSorobanTx).toHaveBeenCalledTimes(1);
  });

  it('does not send when another process has just paid the same order', async () => {
    save({ orderId: ORDER_ID, phase: 'unpaid', asset: 'xlm' });
    const { tx, server } = await buildContractPaymentTx({} as never);
    vi.mocked(buildContractPaymentTx).mockImplementation(async () => {
      save({ orderId: ORDER_ID, phase: 'unpaid', asset: 'xlm', txHash: 'tx-other' });
      fs.rmSync(path.join(tmpDir, `order-${ORDER_ID}.json`));
      return { tx, server };
    });
    stubApi({ order: awaitingPayment, stream: ready });
    expect(await purchaseCommand(['--resume', ORDER_ID])).toBe(1);
    expect(errors()).toContain('another process is already paying it');
    expect(submitSorobanTx).not.toHaveBeenCalled();
    expect(saved()).toMatchObject({ txHash: 'tx-other' });
  });
});

describe('the MCP purchase tool', () => {
  const call = async (name: string, args: object) => {
    vi.stubEnv('CARDS402_API_KEY', 'test-key');
    vi.stubEnv('CARDS402_BASE_URL', API);
    vi.stubEnv('OWS_WALLET_NAME', 'w');
    vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    await import('../mcp');
    const result = (await handlers[1]!({
      params: { name, arguments: args },
    })) as { isError: boolean; content: Array<{ text: string }> };
    return { isError: result.isError, text: result.content[0]!.text };
  };
  const buy = () => call('purchase_vcc', { amount_usdc: '10.00', payment_asset: 'xlm' });

  it('names the order and says not to buy again when it may be paid', async () => {
    stubApi({ order: json(429, { error: 'too_many_failed_auth_attempts' }) });
    const { isError, text } = await buy();
    expect(isError).toBe(true);
    expect(text).toContain(`Order ID: ${ORDER_ID}`);
    expect(text).toContain('tx-new');
    expect(text).toMatch(/do not pay again or buy another card/);
    expect(text).toContain('check_order');
  });

  it('says there is nothing to collect when unpaid, with a resume command that works', async () => {
    vi.mocked(buildContractPaymentTx).mockRejectedValueOnce(new Error('no funds'));
    stubApi();
    const { text } = await buy();
    expect(text).toContain('nothing to collect yet');
    expect(text).toContain(`npx cards402 purchase --resume ${ORDER_ID}`);
    expect(text).not.toContain('check_order');

    // There is no config file here: the command runs on the server's own environment variables.
    stubApi({ order: awaitingPayment, stream: ready });
    expect(await purchaseCommand(['--resume', ORDER_ID])).toBe(0);
    expect(submitSorobanTx).toHaveBeenCalledTimes(1);
  });

  it('says when the order awaits approval', async () => {
    stubApi({ create: approvalNeeded });
    const { text } = await buy();
    expect(text).toContain('awaiting approval by the account owner');
    expect(text).not.toContain('check_order');
  });

  it('check_order clears a paid order with the card, and keeps one that expired', async () => {
    const check = () => call('check_order', { order_id: ORDER_ID });
    const note = 'Payment window expired. No funds were taken.';
    stubApi();
    await buy();
    stubApi({ order: json(200, { phase: 'expired', note }) });
    const { text } = await check();
    expect(text).toContain('a payment may have been taken (tx: tx-new)');
    expect(text).not.toContain('No funds were taken');
    expect(loadSavedOrder(ORDER_ID)).toMatchObject({ txHash: 'tx-new' });

    stubApi({ order: json(200, { phase: 'ready', card: CARD }) });
    expect((await check()).text).toContain(CARD.number);
    expect(loadSavedOrder(ORDER_ID)).toBeNull();
    stubApi({ order: json(200, { phase: 'expired', note }) });
    expect((await check()).text).toContain(note);
  });

  it('has the hash on disk before the send, and clears it with the card', async () => {
    vi.mocked(submitSorobanTx).mockImplementation(async () => {
      expect(loadSavedOrder(ORDER_ID)).toMatchObject({ txHash: 'tx-new', asset: 'xlm' });
      return 'tx-new';
    });
    stubApi({ stream: ready });
    expect((await buy()).text).toContain('Virtual Visa Card Ready');
    expect(submitSorobanTx).toHaveBeenCalledTimes(1);
    expect(loadSavedOrder(ORDER_ID)).toBeNull();
  });
});
