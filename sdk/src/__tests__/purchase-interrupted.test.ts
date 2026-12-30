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

import { Keypair } from '@stellar/stellar-sdk';
import { purchaseCardOWS, type PurchaseCardOwsOpts } from '../ows';
import { purchaseCard } from '../stellar';
import { buildContractPaymentTx, submitSorobanTx } from '../soroban';
import { AuthError, OrderFailedError, ResumableError } from '../errors';
import { saveCards402Config } from '../config';
import { loadLastOrder, purchaseCommand } from '../commands/purchase';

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

/** `order` answers the status check, `stream` the wait, `horizon` the ledger lookup. */
function stubApi({
  create = json(201, { order_id: ORDER_ID, payment: PAYMENT }),
  order = networkDown,
  stream = order,
  horizon = networkDown,
}: { create?: Reply; order?: Reply; stream?: Reply; horizon?: Reply } = {}) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      if (String(url).includes('horizon')) return horizon();
      if (init?.method === 'POST') return create();
      return String(url).endsWith('/stream') ? stream() : order();
    }),
  );
}

type Extra = Pick<PurchaseCardOwsOpts, 'resume' | 'waitForCardOpts'>;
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
  vi.mocked(buildContractPaymentTx)
    .mockReset()
    .mockResolvedValue({
      tx: { sequence: '1', signatures: [], sign() {}, toEnvelope: () => ({ toXDR: () => '' }) },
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

  describe('resume', () => {
    const known = { orderId: ORDER_ID, txHash: 'tx-1', phase: 'unpaid' as const };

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
  const save = (state: object) => fs.writeFileSync(lastOrder(), JSON.stringify(state));
  let stderr: { mock: { calls: unknown[][] } };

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

  it('saves the order, phase and hash of an interrupted purchase', async () => {
    stubApi({ order: json(429, {}) });
    expect(await purchaseCommand(['--amount', '10.00', '--asset', 'xlm'])).toBe(1);
    expect(stderr.mock.calls.join('')).toContain(`cards402 purchase --resume ${ORDER_ID}`);
    expect(loadLastOrder()).toMatchObject({ orderId: ORDER_ID, phase: 'paid', txHash: 'tx-new' });
  });

  it.each([
    ['first check', 0],
    ['wait', 1],
  ])('a resume interrupted at the %s keeps the unpaid hash', async (_n, answered) => {
    const saved = { orderId: ORDER_ID, phase: 'unpaid', txHash: 'tx-1' };
    save(saved);
    let checks = 0;
    stubApi({
      order: () => (checks++ < answered ? awaitingPayment() : networkDown()),
      stream: networkDown,
    });
    expect(await purchaseCommand(['--resume', ORDER_ID])).toBe(1);
    expect(loadLastOrder()).toMatchObject(saved);
  });

  it.each([
    ['a failed --resume of an id with no saved state', ['--resume', 'order-2'], false],
    ['a new order that failed before paying', ['--amount', '10.00', '--asset', 'xlm'], true],
  ])("keeps another order's payment after %s", async (_n, argv, unsent) => {
    const saved = { orderId: 'order-paid', phase: 'paid', txHash: 'tx-paid' };
    save(saved);
    if (unsent) vi.mocked(buildContractPaymentTx).mockRejectedValue(new Error('no funds'));
    stubApi();
    expect(await purchaseCommand(argv)).toBe(1);
    expect(loadLastOrder()).toMatchObject(saved);
  });

  it('clears the saved order only when that order finishes', async () => {
    save({ orderId: 'order-paid', phase: 'paid', txHash: 'tx-paid' });
    stubApi({ stream: event({ phase: 'ready', card: CARD }) });
    expect(await purchaseCommand(['--amount', '10.00', '--asset', 'xlm'])).toBe(0);
    expect(loadLastOrder()).toMatchObject({ orderId: 'order-paid' });

    save({ orderId: ORDER_ID, phase: 'paid', txHash: 'tx-1' });
    stubApi({ order: json(200, { phase: 'ready', card: CARD }) });
    expect(await purchaseCommand(['--resume', ORDER_ID])).toBe(0);
    expect(loadLastOrder()).toBeNull();
  });
});

it('the MCP purchase tool names the order and says not to buy again', async () => {
  vi.stubEnv('CARDS402_API_KEY', 'test-key');
  vi.stubEnv('CARDS402_BASE_URL', API);
  vi.stubEnv('OWS_WALLET_NAME', 'w');
  await import('../mcp');
  stubApi({ order: json(429, { error: 'too_many_failed_auth_attempts' }) });
  const result = (await handlers[1]!({
    params: { name: 'purchase_vcc', arguments: { amount_usdc: '10.00', payment_asset: 'xlm' } },
  })) as { isError: boolean; content: Array<{ text: string }> };
  expect(result.isError).toBe(true);
  expect(result.content[0]!.text).toContain(`Order ID: ${ORDER_ID}`);
  expect(result.content[0]!.text).toContain('tx-new');
  expect(result.content[0]!.text).toMatch(/do not pay again or buy another card/);
  expect(result.content[0]!.text).toContain('check_order');
});
