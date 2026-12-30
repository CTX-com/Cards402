// Once a payment was or may have been sent, an interrupted purchase must stay resumable: a plain
// failure loses the order and invites the agent to pay for a second card. Only the wallet, the
// Soroban network and fetch are stubbed.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { createRequire, syncBuiltinESMExports } from 'node:module';

type Handler = (req: unknown, extra: { signal: AbortSignal }) => Promise<unknown>;
const handlers = vi.hoisted(() => [] as Handler[]);
vi.mock('@modelcontextprotocol/sdk/server/index.js', () => ({
  Server: class {
    setRequestHandler(_schema: unknown, handler: Handler) {
      handlers.push(handler);
    }
  },
}));
vi.mock('@ctx.com/stellar-ows-core', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getWallet: vi.fn(() => ({
    name: 'w',
    accounts: [
      {
        chainId: 'stellar:pubnet',
        address: 'GA3LSASMTRHWUKOUJ4VXQS6NT2S5GUHZO76MW2CZUQUWC7LSXQROAMGU',
      },
    ],
  })),
  signTransaction: vi.fn(() => ({ signature: '00'.repeat(64) })),
}));
vi.mock('../soroban', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  buildContractPaymentTx: vi.fn(),
  submitSorobanTx: vi.fn(),
}));

import { getWallet, signTransaction } from '@ctx.com/stellar-ows-core';
import { Horizon, Keypair } from '@stellar/stellar-sdk';
import { purchaseCardOWS, type PurchaseCardOwsOpts } from '../ows';
import { purchaseCard } from '../stellar';
import { buildContractPaymentTx, submitSorobanTx } from '../soroban';
import { Cards402Client } from '../client';
import { AuthError, OrderFailedError, ResumableError } from '../errors';
import { saveCards402Config } from '../config';
import {
  loadLastOrder,
  loadSavedOrder,
  purchaseAndSave,
  purchaseCommand,
} from '../commands/purchase';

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
/** What older backends stored on orders that were paid and then failed. */
const OLD_ERROR =
  'The payment window expired before the order could be fulfilled. No funds were taken.';
/** Long past, for a tx from an earlier run. */
const EXPIRES = 1_000;
const NEW_EXPIRES = Math.floor(Date.now() / 1000) + 90;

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

/** Make the next `fn` call fail as the native wallet library does. */
const walletFails = (fn: typeof getWallet | typeof signTransaction, message: string) =>
  vi.mocked(fn as () => never).mockImplementationOnce(() => {
    throw Object.assign(new Error(message), { code: 'GenericFailure' });
  });
/** The server and key of each API request so far. */
const apiRequests = () => [
  ...new Set(
    vi
      .mocked(fetch)
      .mock.calls.filter(([url]) => !String(url).includes('horizon'))
      .map(([url, init]) => {
        const key = (init?.headers as Record<string, string>)['X-Api-Key'];
        return `${new URL(String(url)).host} ${key}`;
      }),
  ),
];
const failure = (p: Promise<unknown>) =>
  p.then(
    () => expect.fail('expected a failure'),
    (e: unknown) => e as Error,
  );
const submitError = (fields: object) => Object.assign(new Error('submit failed'), fields);

/** Replace functions of a node module, for importers too, while `run` runs. */
async function withBuiltin<T>(name: string, stubs: object, run: () => Promise<T>): Promise<T> {
  const builtin = createRequire(import.meta.url)(name) as Record<string, unknown>;
  const original = Object.fromEntries(Object.keys(stubs).map((key) => [key, builtin[key]]));
  Object.assign(builtin, stubs);
  syncBuiltinESMExports();
  try {
    return await run();
  } finally {
    Object.assign(builtin, original);
    syncBuiltinESMExports();
  }
}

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
        timeBounds: { minTime: '0', maxTime: String(NEW_EXPIRES) },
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

  it('names the fields to pass back, not a command that has no record to use', async () => {
    stubApi({ order: json(429, {}) });
    const { message } = await failure(purchase());
    expect(message).toContain('orderId, txHash, phase, txExpiresAt and mayBePaid');
    expect(message).not.toContain('--resume');
  });

  it('refuses the payment of another order before any request', async () => {
    stubApi({ order: awaitingPayment, stream: ready });
    const err = await failure(purchase({ resume: { orderId: 'order-2', payment: PAYMENT } }));
    expect(err.message).toContain('resume.payment is for order order-1, not for order order-2');
    expect(fetch).not.toHaveBeenCalled();
    expect(submitSorobanTx).not.toHaveBeenCalled();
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

  it.each([
    ['failed', false],
    ['refunded', false],
    ['rejected', true],
  ])('repeats that no funds were taken for a %s order: %s', async (phase, repeats) => {
    const order = { phase, error: OLD_ERROR };
    for (const stream of [event(order), networkDown]) {
      stubApi({ stream, order: json(200, order) });
      const errors = [
        await failure(purchase()),
        await failure(purchase({ resume: ORDER_ID })),
        await failure(new Cards402Client(common).waitForCard(ORDER_ID)),
      ];
      for (const err of errors) {
        expect(err).toBeInstanceOf(OrderFailedError);
        expect(err.message.includes('No funds were taken')).toBe(repeats);
        expect(err.message.includes('contact support@cards402.com')).toBe(!repeats);
      }
    }
  });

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
    const { orderId, txHash, phase, mayBePaid } = first;
    const resume = { orderId, txHash, phase, mayBePaid };
    const second = await failure(purchase({ resume }));
    for (const err of [first, second]) {
      expect(err).toBeInstanceOf(ResumableError);
      expect(err).toMatchObject({ orderId: ORDER_ID, phase: 'unpaid', mayBePaid: false });
      expect(err.message).toContain('awaiting approval by the account owner');
      expect(err.message).toContain('nothing was sent');
    }
    expect(submitSorobanTx).not.toHaveBeenCalled();

    stubApi({ order: awaitingPayment, stream: ready });
    await purchase({ resume });
    expect(submitSorobanTx).toHaveBeenCalledTimes(1);
  });

  it('reports the order, then the signed tx before it is sent', async () => {
    const onProgress = vi.fn();
    vi.mocked(submitSorobanTx).mockImplementation(async () => {
      expect(onProgress.mock.calls).toEqual([
        [{ orderId: ORDER_ID, phase: 'unpaid', mayBePaid: false }],
        [
          {
            orderId: ORDER_ID,
            phase: 'unpaid',
            mayBePaid: true,
            txHash: 'tx-new',
            txExpiresAt: NEW_EXPIRES,
          },
        ],
      ]);
      return 'tx-new';
    });
    stubApi({ order: awaitingPayment, stream: ready });
    await purchase({ onProgress });
    expect(submitSorobanTx).toHaveBeenCalledTimes(1);
  });

  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  it.each([
    ['new', undefined],
    ['resumed', { orderId: ORDER_ID, mayBePaid: false }],
  ])('finishes each async save of a %s order before going on', async (_n, resume) => {
    const log: string[] = [];
    const { tx, server } = await buildContractPaymentTx({} as never);
    vi.mocked(buildContractPaymentTx).mockImplementation(async () => {
      log.push('built');
      return { tx, server };
    });
    vi.mocked(submitSorobanTx).mockImplementation(async () => {
      log.push('sent');
      return 'tx-new';
    });
    stubApi({ order: awaitingPayment, stream: ready });
    await purchase({
      resume,
      onProgress: async ({ txHash }) => {
        await sleep(5);
        log.push(`saved ${txHash}`);
      },
    });
    expect(log).toEqual(['saved undefined', 'built', 'saved tx-new', 'sent']);
  });

  it('a rejected save stops the payment', async () => {
    const onProgress = async ({ txHash }: { txHash?: string }) => {
      if (txHash) throw new Error('disk full');
    };
    stubApi({ stream: ready });
    expect((await failure(purchase({ onProgress }))).message).toContain('disk full');
    expect(submitSorobanTx).not.toHaveBeenCalled();
  });

  it('does not send a payment that expired during a slow save', async () => {
    const { tx, server } = await buildContractPaymentTx({} as never);
    const timeBounds = { minTime: '0', maxTime: String(Date.now() / 1000 + 0.03) };
    vi.mocked(buildContractPaymentTx).mockResolvedValue({
      tx: { ...tx, timeBounds },
      server,
    } as never);
    stubApi({ stream: ready });
    const err = await failure(purchase({ onProgress: () => sleep(50) }));
    expect(err.message).toContain('expired before it could be sent');
    expect(submitSorobanTx).not.toHaveBeenCalled();
  });

  it('returns the card of a sandbox order without paying', async () => {
    const order = { order_id: ORDER_ID, status: 'delivered', phase: 'ready', card: CARD };
    stubApi({ create: json(201, order) });
    expect(await purchase()).toEqual({ ...CARD, order_id: ORDER_ID });
    expect(submitSorobanTx).not.toHaveBeenCalled();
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
      stubApi({ order: awaitingPayment, stream: json(401, {}) });
      const err = await failure(purchase({ resume: ORDER_ID }));
      expect(err).toBeInstanceOf(ResumableError);
      expect(err).toMatchObject({ orderId: ORDER_ID, txHash: undefined, mayBePaid: true });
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
        closedAt: txExpiresAt! + 16,
      });
      await purchase({ resume: { orderId, txHash, phase, txExpiresAt } });
      expect(submitSorobanTx).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['{payment}', { ...bare, payment: PAYMENT }, 1],
      ['{mayBePaid: false}', { ...bare, phase: 'unpaid' as const, mayBePaid: false }, 1],
      ['{phase: unpaid}', { ...bare, phase: 'unpaid' as const }, 0],
      ['order id', ORDER_ID, 0],
    ])('%s: a failed first check changes nothing', async (_n, resume, submits) => {
      stubApi({ order: json(429, { error: 'rate_limit_exceeded', message: 'slow down' }) });
      const err = await failure(purchase({ resume }));
      expect(err).not.toBeInstanceOf(ResumableError);
      expect(err).toMatchObject({ code: 'rate_limit_exceeded', message: 'slow down' });

      stubApi({ order: awaitingPayment, stream: ready });
      await purchase({ resume });
      expect(submitSorobanTx).toHaveBeenCalledTimes(submits);
    });

    it.each(interruptions)('{phase: paid} stays resumable after %s', async (_n, r) => {
      stubApi({ order: r });
      const err = await failure(purchase({ resume: { ...bare, phase: 'paid' } }));
      expect(err).toBeInstanceOf(ResumableError);
      expect(err).toMatchObject({ phase: 'paid', mayBePaid: true });
    });

    it('does not pay again for a tx that landed, although the caller says nothing was taken', async () => {
      const horizon = json(200, { successful: true });
      stubApi({ order: awaitingPayment, stream: ready, horizon });
      await purchase({ resume: { ...bare, txHash: 'tx-1', mayBePaid: false } });
      expect(submitSorobanTx).not.toHaveBeenCalled();
    });

    it('never pays an order given its payment but known to be possibly paid', async () => {
      stubApi({ order: awaitingPayment, stream: ready });
      await purchase({
        resume: { ...bare, phase: 'unpaid', mayBePaid: true, payment: PAYMENT },
      });
      expect(submitSorobanTx).not.toHaveBeenCalled();
    });

    const ago = (s: number) => new Date(Date.now() - s * 1000).toISOString();
    it.each([
      ['hours ago', 3 * 3600, false],
      ['a minute ago', 60, true],
    ])('a missing tx of unknown expiry, order expired %s', async (_n, seconds, mayBePaid) => {
      const resume = { ...bare, txHash: 'tx-1', phase: 'unpaid' as const };
      const order = json(200, { phase: 'expired', updated_at: ago(seconds) });
      stubApi({ order, horizon: text(404, '') });
      const err = await failure(purchase({ resume }));
      expect(err).toBeInstanceOf(OrderFailedError);
      expect(err).toMatchObject({ mayBePaid, txHash: mayBePaid ? 'tx-1' : undefined });
      expect(err.message.includes('Do not pay again')).toBe(mayBePaid);
    });

    it('does not shorten a known expiry when the order expired long ago', async () => {
      const resume = { ...known, txExpiresAt: NEW_EXPIRES };
      const order = json(200, { phase: 'expired', updated_at: ago(3 * 3600) });
      stubApi({ order, horizon: text(404, '') });
      const err = await failure(purchase({ resume }));
      expect(err).toBeInstanceOf(OrderFailedError);
      expect(err).toMatchObject({ mayBePaid: true, txHash: 'tx-1' });
    });

    it('does not take the age of an order as proof while it awaits payment', async () => {
      const resume = { ...bare, txHash: 'tx-1', phase: 'unpaid' as const };
      const old = { phase: 'awaiting_payment', payment: PAYMENT };
      stubApi({
        order: json(200, { ...old, created_at: ago(5 * 3600), updated_at: ago(5 * 3600) }),
        stream: json(401, {}),
        horizon: text(404, ''),
      });
      expect(await failure(purchase({ resume }))).toMatchObject({ mayBePaid: true });
      expect(submitSorobanTx).not.toHaveBeenCalled();
    });

    it.each(['processing', 'pending_recovery', 'ready'])(
      'an order credited as %s may be paid, whatever the caller passed',
      async (phase) => {
        let checks = 0;
        stubApi({
          order: () => (checks++ ? networkDown() : json(200, { phase })()),
          stream: json(401, {}),
        });
        const resume = { ...bare, phase: 'unpaid' as const, mayBePaid: false, payment: PAYMENT };
        const err = await failure(purchase({ resume }));
        expect(err).toMatchObject({ phase: 'paid', mayBePaid: true });
        expect(err.message).not.toContain('No payment was taken');
        expect(submitSorobanTx).not.toHaveBeenCalled();
      },
    );

    it.each([
      ['awaiting_payment', false],
      ['processing', true],
    ])('asks the ledger again after a failed wait; order then %s', async (then, mayBePaid) => {
      let waited = false;
      stubApi({
        order: () => (waited ? json(200, { phase: then })() : awaitingPayment()),
        stream: () => {
          waited = true;
          return json(401, {})();
        },
        horizon: () => (waited ? text(404, '')() : networkDown()),
      });
      const err = await failure(purchase({ resume: known }));
      expect(err).toBeInstanceOf(ResumableError);
      expect(err).toMatchObject({ txHash: 'tx-1', mayBePaid });
      expect(err.message.includes('No payment was taken')).toBe(!mayBePaid);
      expect(submitSorobanTx).not.toHaveBeenCalled();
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

// The whole life of an order: a first attempt, then a resume with what the caller kept of its error.
describe('no order is paid twice', () => {
  const now = () => Date.now() / 1000;
  const HOUR = 3600;
  const lost = submitError({ txHash: 'tx-new' });
  const firsts: Record<string, () => void> = {
    'never sent': () => vi.mocked(buildContractPaymentTx).mockRejectedValueOnce(new Error('no')),
    landed: () => vi.mocked(submitSorobanTx).mockResolvedValueOnce('tx-new'),
    dropped: () =>
      vi
        .mocked(submitSorobanTx)
        .mockRejectedValueOnce(submitError({ txHash: 'tx-new', dropped: true })),
    'failed on-chain': () =>
      vi.mocked(submitSorobanTx).mockRejectedValueOnce(submitError({ failedTxHash: 'tx-new' })),
    'response lost': () => vi.mocked(submitSorobanTx).mockRejectedValueOnce(lost),
  };
  const ledgers: Record<string, () => Parameters<typeof stubApi>[0]> = {
    landed: () => ({ horizon: json(200, { successful: true }) }),
    failed: () => ({ horizon: json(200, { successful: false }) }),
    // Past the expiry of the first tx, but not past the assumed one of a tx without it.
    absent: () => ({ horizon: text(404, ''), closedAt: now() + 200 }),
    behind: () => ({ horizon: text(404, ''), closedAt: now() - 2 * HOUR }),
    unreachable: () => ({ horizon: networkDown }),
  };
  // Every ledger answer that can follow each first attempt.
  const histories: Array<[first: string, ledger: string]> = [
    ['never sent', 'unreachable'],
    ['landed', 'landed'],
    ['landed', 'behind'],
    ['landed', 'unreachable'],
    ['dropped', 'absent'],
    ['dropped', 'unreachable'],
    ['failed on-chain', 'failed'],
    ['failed on-chain', 'unreachable'],
    ...Object.keys(ledgers).map((l): [string, string] => ['response lost', l]),
  ];
  const kept: Record<string, (e: ResumableError) => Extra['resume']> = {
    'all new fields': ({ orderId, txHash, phase, txExpiresAt, mayBePaid }) => ({
      orderId,
      txHash,
      phase,
      txExpiresAt,
      mayBePaid,
    }),
    'orderId + phase': ({ orderId, phase }) => ({ orderId, phase }),
    'orderId + txHash + phase': ({ orderId, txHash, phase }) => ({ orderId, txHash, phase }),
    'orderId + txHash': ({ orderId, txHash }) => ({ orderId, txHash }),
    orderId: ({ orderId }) => ({ orderId }),
    'bare id': ({ orderId }) => orderId,
    payment: ({ orderId }) => ({ orderId, payment: PAYMENT }),
  };
  const credited = ['processing', 'pending_recovery', 'ready', 'failed', 'refunded'];
  const phases = ['awaiting_payment', 'rejected', 'expired', ...credited];

  /** The caller explicitly asks to pay, and the server has not seen a payment. */
  const EXPLICIT_PAYMENT_WHILE_AWAITING_PAYMENT = (fields: string, phase: string) =>
    fields === 'payment' && phase === 'awaiting_payment';

  /** Whether the first attempt is known, at the time of the resume, to have taken nothing. */
  const untaken = (first: string, ledger: string) =>
    ['never sent', 'dropped', 'failed on-chain'].includes(first) ||
    (first === 'response lost' && ['failed', 'absent'].includes(ledger));

  const pays = (first: string, ledger: string, fields: string, phase: string) => {
    if (phase !== 'awaiting_payment') return false;
    if (fields === 'all new fields') return untaken(first, ledger);
    if (fields === 'orderId + txHash + phase') return first !== 'landed' && ledger === 'failed';
    return EXPLICIT_PAYMENT_WHILE_AWAITING_PAYMENT(fields, phase);
  };

  const table = histories.flatMap(([first, ledger]) =>
    Object.keys(kept).flatMap((fields) =>
      phases.map((phase) => ({ first, ledger, fields, phase })),
    ),
  );
  it.each(table)(
    'first $first, kept $fields, order $phase, ledger $ledger',
    async ({ first, ledger, fields, phase }) => {
      // Only purchaseCardOWS wraps an unsent failure, and only it waits to retry a dropped one.
      const buy = flows[first === 'never sent' ? 0 : 1][1];
      firsts[first]!();
      stubApi({ order: json(401, {}) });
      const interrupted = (await failure(buy())) as ResumableError;
      expect(interrupted).toBeInstanceOf(ResumableError);
      const sentFirst = vi.mocked(submitSorobanTx).mock.calls.length;
      expect(sentFirst).toBe(first === 'never sent' ? 0 : 1);

      const order = {
        phase,
        updated_at: new Date(Date.now() - HOUR * 1000).toISOString(),
        ...(phase === 'awaiting_payment' && { payment: PAYMENT }),
        ...(phase === 'ready' && { card: CARD }),
        ...(['failed', 'refunded'].includes(phase) && { error: OLD_ERROR }),
      };
      stubApi({ order: json(200, order), stream: json(401, {}), ...ledgers[ledger]!() });
      const err = await flows[0][1]({ resume: kept[fields]!(interrupted) }).then(
        () => undefined,
        (e: Error) => e,
      );
      const again = vi.mocked(submitSorobanTx).mock.calls.length - sentFirst;

      expect(again).toBe(pays(first, ledger, fields, phase) ? 1 : 0);
      const mayBeTaken = !untaken(first, ledger);
      if (mayBeTaken && !EXPLICIT_PAYMENT_WHILE_AWAITING_PAYMENT(fields, phase)) {
        expect(again).toBe(0);
      }
      if (mayBeTaken || again || credited.includes(phase)) {
        expect(err?.message ?? '').not.toMatch(/no (payment|funds) (was|were) taken/i);
        if (err instanceof ResumableError || phase === 'expired') {
          expect(err).toMatchObject({ mayBePaid: true });
        }
      }
    },
  );
});

it('purchaseCardOWS keeps the order when onProgress throws before a payment', async () => {
  const cause = new Error('disk full');
  const onProgress = () => Promise.reject(cause);
  stubApi({ order: awaitingPayment, horizon: text(404, '') });
  const bought = await failure(flows[0][1]({ onProgress }));
  expect(bought).toBeInstanceOf(ResumableError);
  expect(bought).toMatchObject({ orderId: ORDER_ID, phase: 'unpaid', mayBePaid: false, cause });

  const known = { orderId: ORDER_ID, phase: 'unpaid' as const, txHash: 'tx-1' };
  const resume = { ...known, txExpiresAt: EXPIRES };
  const resumed = await failure(flows[0][1]({ onProgress, resume }));
  expect(resumed).toBeInstanceOf(ResumableError);
  expect(resumed).toMatchObject({ ...resume, mayBePaid: false, cause });
  expect(submitSorobanTx).not.toHaveBeenCalled();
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

  it('prints the resume command only if the order was saved', async () => {
    fs.chmodSync(tmpDir, 0o500);
    stubApi({ order: json(429, {}) });
    expect(await purchaseCommand(buy)).toBe(1);
    expect(errors()).toContain('To finish it from code');
    expect(errors()).not.toContain('Resume with:');

    fs.chmodSync(tmpDir, 0o700);
    expect(await purchaseCommand(buy)).toBe(1);
    expect(errors()).toContain(`Resume with: cards402 purchase --resume ${ORDER_ID}`);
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
    expect(sent).toMatchObject({ phase: 'unpaid', txHash: 'tx-new', txExpiresAt: NEW_EXPIRES });
    expect(built).toMatchObject({ mayBePaid: false });
    expect(sent).toMatchObject({ mayBePaid: true });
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
    save({ orderId: ORDER_ID, phase: 'unpaid', mayBePaid: false, asset });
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

  it('keeps an expired order whose tx can still land', async () => {
    const state = { orderId: ORDER_ID, phase: 'unpaid', txHash: 'tx-1', txExpiresAt: NEW_EXPIRES };
    save(state);
    const order = json(200, { phase: 'expired', updated_at: new Date(0).toISOString() });
    stubApi({ order, horizon: text(404, '') });
    expect(await purchaseCommand(['--resume', ORDER_ID])).toBe(1);
    expect(errors()).toContain('tx-1');
    expect(saved()).toMatchObject({ ...state, expired: true });
  });

  it('does not print that no funds were taken for an order that failed', async () => {
    stubApi({ stream: event({ phase: 'failed', error: OLD_ERROR }) });
    expect(await purchaseCommand(buy)).toBe(1);
    expect(errors()).toContain('contact support@cards402.com');
    expect(errors()).not.toContain('No funds were taken');
  });

  it('shows the saved hash of a failed order before clearing it', async () => {
    save({ orderId: ORDER_ID, phase: 'paid', txHash: 'tx-1' });
    stubApi({ order: json(200, { phase: 'failed', error: 'supplier unavailable' }) });
    expect(await purchaseCommand(['--resume', ORDER_ID])).toBe(1);
    expect(errors()).toContain('tx-1');
    expect(saved()).toBeNull();
  });

  it('a new purchase warns about orders that may be paid, and goes ahead', async () => {
    save({ orderId: 'order-paid', phase: 'paid', txHash: 'tx-paid' });
    fs.writeFileSync(
      path.join(tmpDir, 'order-unsent.json'),
      JSON.stringify({ orderId: 'unsent', phase: 'unpaid', mayBePaid: false, asset: 'xlm' }),
    );
    stubApi({ stream: ready });
    expect(await purchaseCommand(buy)).toBe(0);
    expect(errors()).toContain('cards402 purchase --resume order-paid');
    expect(errors()).not.toContain('--resume unsent');
  });

  it('does not warn about an order whose payment failed on-chain, and can resume it', async () => {
    vi.mocked(submitSorobanTx).mockRejectedValueOnce(submitError({ failedTxHash: 'tx-failed' }));
    stubApi();
    expect(await purchaseCommand(buy)).toBe(1);
    expect(saved()).toMatchObject({ txHash: 'tx-failed', mayBePaid: false });
    stderr.mock.calls.length = 0;
    stubApi({ create: json(201, { order_id: 'order-2', payment: PAYMENT }), stream: ready });
    expect(await purchaseCommand(buy)).toBe(0);
    expect(errors()).not.toContain('a payment may have been sent');

    stubApi({ order: awaitingPayment, stream: ready });
    expect(await purchaseCommand(['--resume', ORDER_ID])).toBe(0);
    expect(submitSorobanTx).toHaveBeenCalledTimes(3);
  });

  it.each([
    ['with a hash', { orderId: ORDER_ID, phase: 'paid', txHash: 'tx-1' }],
    ['from an old version, without one', { orderId: ORDER_ID, phase: 'unpaid' }],
  ])('keeps a lost order %s but stops suggesting --resume', async (_n, state) => {
    save(state);
    stubApi({ order: json(200, { phase: 'expired' }) });
    expect(await purchaseCommand(['--resume', ORDER_ID])).toBe(1);
    expect(errors()).toContain('support@cards402.com');
    expect(saved()).toMatchObject({ ...state, expired: true });

    stderr.mock.calls.length = 0;
    stubApi({ create: json(201, { order_id: 'order-2', payment: PAYMENT }), stream: ready });
    expect(await purchaseCommand(buy)).toBe(0);
    expect(errors()).not.toContain(`--resume ${ORDER_ID}`);
    expect(saved()).toMatchObject({ expired: true });
  });

  describe('credentials of a resumed order', () => {
    const keys = () =>
      vi
        .mocked(fetch)
        .mock.calls.filter(([url]) => String(url).startsWith(API))
        .map(([, init]) => (init?.headers as Record<string, string>)['X-Api-Key']);
    const fromWallet = (walletName: string) =>
      save({ orderId: ORDER_ID, phase: 'unpaid', mayBePaid: false, asset: 'xlm', walletName });
    beforeEach(() => {
      vi.stubEnv('CARDS402_API_KEY', 'env-key');
      vi.stubEnv('CARDS402_BASE_URL', API);
      vi.stubEnv('OWS_WALLET_NAME', 'env-wallet');
      stubApi({ order: awaitingPayment, stream: ready });
    });

    it.each([
      ['env-wallet', 'env-key'],
      ['w', 'test-key'],
    ])('an order paid from %s uses %s', async (walletName, key) => {
      fromWallet(walletName);
      expect(await purchaseCommand(['--resume', ORDER_ID])).toBe(0);
      expect(new Set(keys())).toEqual(new Set([key]));
    });

    const configure = (config: object) =>
      saveCards402Config({
        api_key: 'test-key',
        api_url: API,
        wallet_name: 'w',
        created_at: new Date().toISOString(),
        ...config,
      });
    /** Interrupt a purchase before its payment is sent, and leave the order ready to be paid. */
    const interrupt = async (...flags: string[]) => {
      vi.mocked(buildContractPaymentTx).mockRejectedValueOnce(new Error('no funds'));
      stubApi();
      expect(await purchaseCommand([...buy, ...flags])).toBe(1);
      stubApi({ order: awaitingPayment, stream: ready });
      vi.mocked(getWallet).mockClear();
    };

    it('resumes with the key that made the order, whatever else names its wallet', async () => {
      vi.stubEnv('OWS_WALLET_NAME', 'w');
      await interrupt();
      expect(await purchaseCommand(['--resume', ORDER_ID])).toBe(0);
      expect(apiRequests()).toEqual(['api.test test-key']);
    });

    it('resumes with the wallet and vault that the order was bought with', async () => {
      configure({ vault_path: '/config-vault' });
      await interrupt('--wallet-name', 'other', '--vault-path', '/other-vault');
      expect(await purchaseCommand(['--resume', ORDER_ID])).toBe(0);
      expect(apiRequests()).toEqual(['api.test test-key']);
      expect(new Set(vi.mocked(getWallet).mock.calls.map((c) => c.join()))).toEqual(
        new Set(['other,/other-vault']),
      );

      await interrupt('--wallet-name', 'other');
      const flags = ['--wallet-name', 'third', '--vault-path', '/third-vault'];
      expect(await purchaseCommand(['--resume', ORDER_ID, ...flags])).toBe(0);
      expect(vi.mocked(getWallet).mock.calls[0]!.join()).toBe('third,/third-vault');
    });

    it('resumes on the server that has the order', async () => {
      await interrupt();
      configure({ api_url: 'https://moved.test/v1' });
      expect(await purchaseCommand(['--resume', ORDER_ID])).toBe(0);
      expect(apiRequests()).toEqual(['api.test test-key']);
    });

    it.each([401, 404])('with a rotated key, a %s says which key is missing', async (status) => {
      await interrupt();
      const before = saved();
      configure({ api_key: 'new-key', api_url: 'https://new.test/v1' });
      stubApi({ order: json(status, { error: status === 401 ? 'invalid_api_key' : 'gone' }) });
      expect(await purchaseCommand(['--resume', ORDER_ID])).toBe(1);
      expect(errors()).toContain('was made with a different API key');
      expect(apiRequests()).toEqual(['new.test new-key']);
      expect(saved()).toEqual(before);
    });

    it('keeps the origin of an order when another key fails after its payment', async () => {
      stubApi({ order: json(429, {}) });
      expect(await purchaseCommand(buy)).toBe(1);
      const { keyFingerprint, apiUrl } = saved()!;
      expect(keyFingerprint).toMatch(/^[0-9a-f]{16}$/);
      configure({ api_key: 'new-key', api_url: 'https://new.test/v1' });
      stubApi({ order: json(401, { error: 'invalid_api_key' }) });
      expect(await purchaseCommand(['--resume', ORDER_ID])).toBe(1);
      expect(errors()).toContain('was made with a different API key');
      expect(saved()).toMatchObject({ keyFingerprint, apiUrl, txHash: 'tx-new' });
    });

    it('an older record may belong to a different key', async () => {
      fromWallet('w');
      stubApi({ order: json(401, { error: 'invalid_api_key' }) });
      expect(await purchaseCommand(['--resume', ORDER_ID])).toBe(1);
      expect(errors()).toContain('may have been made with a different API key');

      save({ orderId: ORDER_ID, phase: 'paid', txHash: 'tx-1' });
      expect(await purchaseCommand(['--resume', ORDER_ID])).toBe(1);
      expect(saved()).toMatchObject({ txHash: 'tx-1' });
      expect(saved()!.keyFingerprint).toBeUndefined();
      expect(saved()!.walletName).toBeUndefined();
    });

    const paid = { orderId: ORDER_ID, phase: 'paid', txHash: 'tx-1', asset: 'xlm' };
    it.each([
      [
        'a bare id that awaits approval',
        undefined,
        { order: json(200, { phase: 'awaiting_approval' }) },
        true,
      ],
      [
        'an older record, after a timeout',
        paid,
        { order: awaitingPayment, stream: text(200, '') },
        true,
      ],
      [
        'an older record, after a 401',
        paid,
        { order: awaitingPayment, stream: json(401, {}) },
        false,
      ],
    ])('keeps using the same key for %s', async (_n, record, first, remembered) => {
      vi.stubEnv('OWS_WALLET_NAME', 'w');
      vi.stubEnv('CARDS402_BASE_URL', 'https://env.test/v1');
      if (record) save(record);
      stubApi(first);
      expect(await purchaseCommand(['--resume', ORDER_ID, '--asset', 'xlm'])).toBe(1);
      expect(apiRequests()).toEqual(['api.test test-key']);
      expect(!!saved()!.keyFingerprint).toBe(remembered);

      stubApi({ order: awaitingPayment, stream: ready });
      expect(await purchaseCommand(['--resume', ORDER_ID])).toBe(0);
      expect(apiRequests()).toEqual(['api.test test-key']);
    });

    it('uses the key from the environment when the config file has none', async () => {
      const file = path.join(tmpDir, 'config.json');
      fs.writeFileSync(file, JSON.stringify({ api_url: API, wallet_name: 'w' }));
      await interrupt();
      expect(await purchaseCommand(['--resume', ORDER_ID])).toBe(0);
      expect(apiRequests()).toEqual(['api.test env-key']);
    });

    it('asks for the passphrase that the order was bought with', async () => {
      vi.stubEnv('CARDS402_API_KEY', 'test-key');
      vi.stubEnv('W_PASS', 'fake-passphrase');
      vi.stubEnv('FLAG_PASS', 'fake-passphrase');
      configure({ passphrase_env: 'W_PASS' });
      for (const [flags, name] of [
        [[], 'W_PASS'],
        [['--passphrase-env', 'FLAG_PASS'], 'FLAG_PASS'],
      ] as const) {
        vi.stubEnv(name, 'fake-passphrase');
        await interrupt('--wallet-name', 'other', ...flags);
        expect(fs.readFileSync(path.join(tmpDir, `order-${ORDER_ID}.json`), 'utf8')).toContain(
          name,
        );
        vi.stubEnv(name, '');
        stderr.mock.calls.length = 0;
        expect(await purchaseCommand(['--resume', ORDER_ID])).toBe(2);
        expect(errors()).toContain(name);
      }
      vi.stubEnv('W_PASS', 'fake-passphrase');
      const flags = ['--passphrase-env', 'W_PASS'];
      expect(await purchaseCommand(['--resume', ORDER_ID, ...flags])).toBe(0);
    });

    it.each([
      ['w', []],
      ['other', ['--wallet-name', 'other']],
    ])('uses settings added to the config file after wallet %s failed', async (name, flags) => {
      vi.stubEnv('CARDS402_API_KEY', 'test-key');
      walletFails(signTransaction, 'decryption failed: aead::Error');
      stubApi();
      expect(await purchaseCommand([...buy, ...flags])).toBe(1);
      expect(errors()).toContain(`Resume with: cards402 purchase --resume ${ORDER_ID}`);
      expect(errors()).toMatch(/--passphrase-env .*--vault-path/);

      vi.stubEnv('W_PASS', 'fake-passphrase');
      configure({ passphrase_env: 'W_PASS', vault_path: '/new-vault' });
      stubApi({ order: awaitingPayment, stream: ready });
      expect(await purchaseCommand(['--resume', ORDER_ID])).toBe(0);
      const [wallet, , , passphrase, , vault] = vi.mocked(signTransaction).mock.lastCall!;
      expect([wallet, passphrase, vault]).toEqual([name, 'fake-passphrase', '/new-vault']);
    });

    it('says which flags to pass when the saved vault path is wrong', async () => {
      await interrupt('--vault-path', '/wrong-vault');
      expect(errors()).not.toContain('--vault-path');
      configure({ vault_path: '/config-vault' });
      walletFails(getWallet, "wallet not found: 'w'");
      expect(await purchaseCommand(['--resume', ORDER_ID])).toBe(1);
      expect(vi.mocked(getWallet).mock.lastCall![1]).toBe('/wrong-vault');
      expect(errors()).toMatch(/--passphrase-env .*--vault-path/);

      const flags = ['--vault-path', '/right-vault'];
      expect(await purchaseCommand(['--resume', ORDER_ID, ...flags])).toBe(0);
      expect(vi.mocked(getWallet).mock.lastCall![1]).toBe('/right-vault');
    });

    it('saves neither the key nor the passphrase', async () => {
      vi.stubEnv('W_PASS', 'fake-passphrase');
      configure({ passphrase_env: 'W_PASS' });
      await interrupt();
      const file = fs.readFileSync(path.join(tmpDir, `order-${ORDER_ID}.json`), 'utf8');
      expect(file).toContain('keyFingerprint');
      expect(file).not.toMatch(/test-key|fake-passphrase/);
    });

    it('prefers the environment when both have the wallet, and the file for what it lacks', async () => {
      const file = {
        api_key: 'test-key',
        api_url: API,
        wallet_name: 'w',
        passphrase_env: 'W_PASS',
      };
      saveCards402Config({ ...file, created_at: new Date().toISOString() });
      vi.stubEnv('OWS_WALLET_NAME', 'w');
      vi.stubEnv('CARDS402_BASE_URL', '');
      fromWallet('w');
      expect(await purchaseCommand(['--resume', ORDER_ID])).toBe(2);
      expect(errors()).toContain('W_PASS');

      vi.stubEnv('W_PASS', 'secret');
      expect(await purchaseCommand(['--resume', ORDER_ID])).toBe(0);
      expect(new Set(keys())).toEqual(new Set(['env-key']));
    });

    it('stops when neither has the wallet, unless told which to use', async () => {
      fromWallet('gone');
      expect(await purchaseCommand(['--resume', ORDER_ID])).toBe(1);
      expect(errors()).toContain('created with the wallet "gone"');
      expect(fetch).not.toHaveBeenCalled();
      expect(await purchaseCommand(['--resume', ORDER_ID, '--wallet-name', 'gone'])).toBe(0);
    });

    it('a new purchase still uses the config file, and saves the wallet but no key', async () => {
      stubApi({ order: json(401, {}) });
      expect(await purchaseCommand(buy)).toBe(1);
      expect(new Set(keys())).toEqual(new Set(['test-key']));
      expect(saved()).toMatchObject({ walletName: 'w' });
      const file = path.join(tmpDir, `order-${ORDER_ID}.json`);
      expect(fs.readFileSync(file, 'utf8')).not.toContain('test-key');
    });
  });

  it('buys the card although nothing can be saved', async () => {
    fs.chmodSync(tmpDir, 0o500);
    stubApi({ stream: ready });
    expect(await purchaseCommand(buy)).toBe(0);
    expect(submitSorobanTx).toHaveBeenCalledTimes(1);
    expect(errors()).toContain(`Could not save order ${ORDER_ID}`);
    expect(errors()).not.toContain('--resume');
  });

  it('flushes each saved order to the disk before the rename', async () => {
    const steps: string[] = [];
    const { fsyncSync, renameSync } = fs;
    const stubs = {
      fsyncSync: (fd: number) => (steps.push('fsync'), fsyncSync(fd)),
      renameSync: (from: string, to: string) => (steps.push('rename'), renameSync(from, to)),
    };
    stubApi({ stream: ready });
    expect(await withBuiltin('fs', stubs, () => purchaseCommand(buy))).toBe(0);
    expect(steps).toEqual(['fsync', 'rename', 'fsync', 'rename']);
  });

  /** Run `other` while the payment of the next purchase or resume is being built. */
  const whileBuilding = async (other: () => unknown) => {
    const { tx, server } = await buildContractPaymentTx({} as never);
    vi.mocked(buildContractPaymentTx).mockImplementationOnce(async () => {
      await other();
      return { tx, server };
    });
  };
  const orderPath = () => path.join(tmpDir, `order-${ORDER_ID}.json`);
  const resume = ['--resume', ORDER_ID];

  it.each([
    ['a purchase', buy],
    ['a resume', resume],
  ])('%s does not pay after another resume has finished the order', async (_n, argv) => {
    if (argv === resume)
      save({ orderId: ORDER_ID, phase: 'unpaid', mayBePaid: false, asset: 'xlm' });
    stubApi({ order: awaitingPayment, stream: ready });
    await whileBuilding(async () => {
      expect(await purchaseCommand(resume)).toBe(0);
      expect(saved()).toBeNull();
    });
    expect(await purchaseCommand(argv)).toBe(1);
    expect(submitSorobanTx).toHaveBeenCalledTimes(1);
    expect(errors()).toContain('another process is already paying it');
    expect(errors()).not.toContain('No payment was taken');
    expect(saved()).toBeNull();
  });

  it('does not pay once the record says that the order expired', async () => {
    stubApi({ order: awaitingPayment, stream: ready });
    await whileBuilding(() => {
      const state = JSON.parse(fs.readFileSync(orderPath(), 'utf8')) as object;
      fs.writeFileSync(orderPath(), JSON.stringify({ ...state, expired: true }));
    });
    expect(await purchaseCommand(buy)).toBe(1);
    expect(submitSorobanTx).not.toHaveBeenCalled();
    expect(saved()).toMatchObject({ expired: true });
  });

  it('does not pay when the record it resumed is gone before its first save', async () => {
    save({ orderId: ORDER_ID, phase: 'unpaid', mayBePaid: false, asset: 'xlm' });
    stubApi({
      order: () => {
        fs.rmSync(lastOrder(), { force: true });
        return awaitingPayment();
      },
      stream: ready,
    });
    expect(await purchaseCommand(resume)).toBe(1);
    expect(errors()).toContain('another process is already paying it');
    expect(submitSorobanTx).not.toHaveBeenCalled();
  });

  const theirs = { orderId: ORDER_ID, txHash: 'tx-other', txExpiresAt: NEW_EXPIRES };
  const saveTheirs = () =>
    fs.writeFileSync(orderPath(), JSON.stringify({ ...theirs, phase: 'unpaid', mayBePaid: true }));
  const attempt = (resumed?: PurchaseCardOwsOpts['resume']) =>
    failure(purchaseAndSave({ ...common, walletName: 'w', resume: resumed }, 'xlm'));

  it('reports the payment that another process sent after a drop', async () => {
    const known = { orderId: ORDER_ID, phase: 'unpaid' as const, txHash: 'tx-1' };
    let waited = false;
    stubApi({
      order: awaitingPayment,
      stream: () => {
        waited = true;
        saveTheirs();
        return json(401, {})();
      },
      horizon: () => (waited ? text(404, '')() : networkDown()),
    });
    const err = await attempt({ ...known, txExpiresAt: EXPIRES });
    expect(err).toBeInstanceOf(ResumableError);
    expect(err).toMatchObject({ ...theirs, mayBePaid: true, cause: expect.any(AuthError) });
    expect(err.message).not.toContain('No payment was taken');
    expect(saved()).toMatchObject(theirs);
  });

  it('reports the payment of another process when its own simulation fails', async () => {
    vi.mocked(buildContractPaymentTx).mockImplementationOnce(async () => {
      saveTheirs();
      throw new Error('simulation failed');
    });
    stubApi();
    const err = await attempt();
    expect(err).toBeInstanceOf(ResumableError);
    expect(err).toMatchObject({ ...theirs, mayBePaid: true });
    expect(err.message).toContain('tx-other');
    expect(err.message).not.toContain('No payment was taken');
    expect(submitSorobanTx).not.toHaveBeenCalled();
    expect(saved()).toMatchObject(theirs);
  });

  it('keeps the payment that another process saved when the order fails', async () => {
    save({ orderId: ORDER_ID, phase: 'unpaid', mayBePaid: false, asset: 'xlm' });
    stubApi({
      order: () => {
        save({ orderId: ORDER_ID, phase: 'unpaid', asset: 'xlm', txHash: 'tx-other' });
        return json(200, { phase: 'expired' })();
      },
    });
    expect(await purchaseCommand(['--resume', ORDER_ID])).toBe(1);
    expect(saved()).toMatchObject({ txHash: 'tx-other' });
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
    save({ orderId: ORDER_ID, phase: 'unpaid', mayBePaid: false, asset: 'xlm' });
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
  const call = async (name: string, args: object, signal = new AbortController().signal) => {
    vi.stubEnv('CARDS402_API_KEY', 'test-key');
    vi.stubEnv('CARDS402_BASE_URL', API);
    vi.stubEnv('OWS_WALLET_NAME', 'w');
    vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    await import('../mcp');
    const request = { params: { name, arguments: args } };
    const result = (await handlers[1]!(request, { signal })) as {
      isError: boolean;
      content: Array<{ text: string }>;
    };
    return { isError: result.isError, text: result.content[0]!.text };
  };
  const args = { amount_usdc: '10.00', payment_asset: 'xlm' };
  const buy = (signal?: AbortSignal) => call('purchase_vcc', args, signal);
  const check = (signal?: AbortSignal) => call('check_order', { order_id: ORDER_ID }, signal);
  const creates = () =>
    vi.mocked(fetch).mock.calls.filter(([, init]) => init?.method === 'POST').length;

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
    expect(text).toContain(`npx -y cards402@latest purchase --resume ${ORDER_ID}`);
    expect(text).not.toContain('check_order');

    // There is no config file here: the command runs on the server's own environment variables.
    stubApi({ order: awaitingPayment, stream: ready });
    expect(await purchaseCommand(['--resume', ORDER_ID])).toBe(0);
    expect(submitSorobanTx).toHaveBeenCalledTimes(1);
  });

  it('an order bought here resumes with the key and on the server that made it', async () => {
    saveCards402Config({
      api_key: 'file-key',
      api_url: 'https://file.test/v1',
      wallet_name: 'w',
      created_at: new Date().toISOString(),
    });
    vi.mocked(buildContractPaymentTx).mockRejectedValueOnce(new Error('no funds'));
    stubApi();
    await buy();
    stubApi({ order: awaitingPayment, stream: ready });
    vi.stubEnv('CARDS402_BASE_URL', '');
    expect(await purchaseCommand(['--resume', ORDER_ID])).toBe(0);
    expect(apiRequests()).toEqual(['api.test test-key']);
  });

  it('resumes with a passphrase that was set after the purchase failed', async () => {
    walletFails(signTransaction, 'decryption failed: aead::Error');
    stubApi();
    const { text } = await buy();
    expect(text).toContain(`purchase --resume ${ORDER_ID}`);
    expect(text).toMatch(/--passphrase-env .*--vault-path/);

    vi.stubEnv('OWS_WALLET_PASSPHRASE', 'fake-passphrase');
    stubApi({ order: awaitingPayment, stream: ready });
    expect(await purchaseCommand(['--resume', ORDER_ID])).toBe(0);
    expect(vi.mocked(signTransaction).mock.lastCall![3]).toBe('fake-passphrase');
  });

  it('gives no resume command for an unpaid order that could not be saved', async () => {
    vi.mocked(buildContractPaymentTx).mockRejectedValueOnce(new Error('no funds'));
    stubApi();
    fs.chmodSync(tmpDir, 0o500);
    const { text } = await buy();
    fs.chmodSync(tmpDir, 0o700);
    expect(text).toContain('It is safe to buy again');
    expect(text).not.toContain('--resume');
  });

  it('says when the order awaits approval', async () => {
    stubApi({ create: approvalNeeded });
    const { text } = await buy();
    expect(text).toContain('awaiting approval by the account owner');
    expect(text).not.toContain('check_order');
  });

  it('check_order clears a paid order with the card, and keeps one that expired', async () => {
    const note = 'Payment window expired. No funds were taken.';
    stubApi();
    await buy();
    stubApi({ order: json(200, { phase: 'expired', note }) });
    const { text } = await check();
    expect(text).toContain('a payment may have been taken (tx: tx-new)');
    expect(text).not.toContain('No funds were taken');
    expect(loadSavedOrder(ORDER_ID)).toMatchObject({ txHash: 'tx-new', expired: true });

    stubApi({ order: json(200, { phase: 'ready', card: CARD }) });
    expect((await check()).text).toContain(CARD.number);
    expect(loadSavedOrder(ORDER_ID)).toBeNull();
  });

  it('check_order does not repeat that no funds were taken when there is no saved record', async () => {
    for (const order of [
      { phase: 'expired', note: 'Payment window expired. No funds were taken.' },
      { phase: 'failed', error: OLD_ERROR },
    ]) {
      stubApi({ order: json(200, order) });
      const { text } = await check();
      expect(text).not.toContain('No funds were taken');
      expect(text.includes('No payment was credited')).toBe(order.phase === 'expired');
      expect(text).toContain('contact support@cards402.com with the order id and transaction hash');
    }
  });

  it('check_order says how to finish an order that took no payment', async () => {
    vi.mocked(submitSorobanTx).mockRejectedValueOnce(submitError({ failedTxHash: 'tx-failed' }));
    stubApi();
    await buy();
    stubApi({ order: awaitingPayment });
    const { text } = await check();
    expect(text).toContain('No payment was taken');
    expect(text).toContain(`npx -y cards402@latest purchase --resume ${ORDER_ID}`);
    stubApi({ order: json(200, { phase: 'expired', note: 'over' }) });
    expect((await check()).text).toContain('No payment was credited');
    expect(loadSavedOrder(ORDER_ID)).toBeNull();
  });

  it('leads to a card that was issued after the client gave up', async () => {
    const client = new AbortController();
    vi.mocked(submitSorobanTx).mockImplementationOnce(async () => {
      client.abort();
      return 'tx-new';
    });
    stubApi({ stream: ready });
    await buy(client.signal);
    expect(submitSorobanTx).toHaveBeenCalledTimes(1);
    expect(loadSavedOrder(ORDER_ID)).toMatchObject({ txHash: 'tx-new', mayBePaid: true });

    stubApi({ order: json(200, { order_id: ORDER_ID, phase: 'ready', card: CARD }) });
    await check(client.signal);
    expect(loadSavedOrder(ORDER_ID)).not.toBeNull();
    expect((await check()).text).toContain(CARD.number);
    expect(loadSavedOrder(ORDER_ID)).toBeNull();
  });

  it('buys the card although there is no home directory to save the order in', async () => {
    vi.stubEnv('CARDS402_CONFIG_DIR', '');
    const homedir = () => {
      throw new Error('no home directory');
    };
    stubApi({ stream: ready });
    const { text } = await withBuiltin('os', { homedir }, () => buy());
    expect(text).toContain('Virtual Visa Card Ready');
    expect(submitSorobanTx).toHaveBeenCalledTimes(1);
    expect(vi.mocked(process.stderr.write).mock.calls.join('')).toContain(
      `Could not save order ${ORDER_ID}`,
    );
  });

  it('does not pay after check_order has found the order finished', async () => {
    const { tx, server } = await buildContractPaymentTx({} as never);
    vi.mocked(buildContractPaymentTx).mockImplementationOnce(async () => {
      expect((await check()).text).toContain(CARD.number);
      expect(loadSavedOrder(ORDER_ID)).toBeNull();
      return { tx, server };
    });
    stubApi({ order: json(200, { phase: 'ready', card: CARD }), stream: ready });
    const { isError, text } = await buy();
    expect(isError).toBe(true);
    expect(text).toContain('another process is already paying it');
    expect(text).toContain('check_order');
    expect(submitSorobanTx).not.toHaveBeenCalled();
  });

  it('creates no order once the client has cancelled', async () => {
    stubApi({ stream: ready });
    const { isError, text } = await buy(AbortSignal.abort());
    expect(isError).toBe(true);
    expect(text).toContain('nothing was bought');
    expect(creates()).toBe(0);
    expect(fs.readdirSync(tmpDir)).toEqual([]);
  });

  it.each([
    ['while the order is created', 'create', 0],
    ['while the payment is built', 'build', 1],
  ])('sends nothing when the client cancels %s', async (_n, step, builds) => {
    const client = new AbortController();
    const { tx, server } = await buildContractPaymentTx({} as never);
    vi.mocked(buildContractPaymentTx)
      .mockClear()
      .mockImplementation(async () => {
        client.abort();
        return { tx, server };
      });
    const create = json(201, { order_id: ORDER_ID, payment: PAYMENT });
    stubApi({
      create: () => {
        if (step === 'create') client.abort();
        return create();
      },
      stream: ready,
    });
    expect((await buy(client.signal)).text).toContain('No payment was taken');
    expect(buildContractPaymentTx).toHaveBeenCalledTimes(builds);
    expect(submitSorobanTx).not.toHaveBeenCalled();
    const saved = loadSavedOrder(ORDER_ID);
    expect(saved).toMatchObject({ phase: 'unpaid', mayBePaid: false, asset: 'xlm' });
    expect(saved!.txHash).toBeUndefined();
  });

  it('does not send a dropped payment again once the client has cancelled', async () => {
    const client = new AbortController();
    vi.mocked(submitSorobanTx).mockImplementationOnce(async () => {
      client.abort();
      const { setTimeout: later } = globalThis;
      vi.spyOn(globalThis, 'setTimeout').mockImplementation(((f: () => void) =>
        later(f, 0)) as never);
      throw submitError({ txHash: 'tx-new', dropped: true });
    });
    stubApi({ stream: ready });
    await buy(client.signal);
    expect(submitSorobanTx).toHaveBeenCalledTimes(1);
    expect(loadSavedOrder(ORDER_ID)).toMatchObject({ txHash: 'tx-new', mayBePaid: false });
  });

  it('buys whenever it is called, and keeps the record of an earlier order', async () => {
    const earlier = { orderId: 'order-paid', phase: 'paid', txHash: 'tx-paid' };
    fs.writeFileSync(path.join(tmpDir, 'order-order-paid.json'), JSON.stringify(earlier));
    stubApi({ stream: ready });
    expect((await buy()).text).toContain('Virtual Visa Card Ready');
    expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).includes('order-paid'))).toBe(
      false,
    );
    expect(loadSavedOrder('order-paid')).toMatchObject(earlier);
  });

  it.each(['failed', 'refunded', 'rejected'])(
    'check_order clears an order once %s',
    async (phase) => {
      stubApi({ order: json(429, {}) });
      await buy();
      expect(loadSavedOrder(ORDER_ID)).not.toBeNull();
      stubApi({ order: json(200, { phase }) });
      await check(AbortSignal.abort());
      expect(loadSavedOrder(ORDER_ID)).not.toBeNull();
      expect((await check()).text).toContain('tx-new');
      expect(loadSavedOrder(ORDER_ID)).toBeNull();
    },
  );

  it('check_order says so once the ledger shows that no payment was taken', async () => {
    const state = { orderId: ORDER_ID, phase: 'unpaid', mayBePaid: true, txHash: 'tx-1' };
    const file = path.join(tmpDir, `order-${ORDER_ID}.json`);
    fs.writeFileSync(file, JSON.stringify({ ...state, txExpiresAt: EXPIRES }));
    stubApi({ order: awaitingPayment, horizon: text(404, '') });
    expect((await check()).text).toContain('No payment was taken');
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
