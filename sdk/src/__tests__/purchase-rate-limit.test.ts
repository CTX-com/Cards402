// A 429 after payment must stay resumable: a plain failure loses the order id and invites the
// agent to pay for a second card. Only the wallet, the Soroban network and fetch are stubbed.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';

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
  buildContractPaymentTx: async () => ({
    tx: { sequence: '1', signatures: [], toEnvelope: () => ({ toXDR: () => '' }) },
    server: {},
  }),
  submitSorobanTx: vi.fn(async () => 'tx-hash'),
}));

import { purchaseCardOWS } from '../ows';
import { submitSorobanTx } from '../soroban';
import { ResumableError } from '../errors';
import { saveCards402Config } from '../config';
import { loadLastOrder, purchaseCommand } from '../commands/purchase';

const ORDER_ID = 'order-429';
const ORDER = {
  order_id: ORDER_ID,
  payment: {
    type: 'soroban_contract',
    contract_id: 'CB2JZVAJYFJZV4FMVTE2QCSF7EZKQ6SQB44JKON24WHZPRO43HRKUSA3',
    order_id: ORDER_ID,
    usdc: { amount: '10.00', asset: 'USDC:ISSUER' },
    xlm: { amount: '72.00' },
  },
};
const purchase = {
  apiKey: 'test-key',
  baseUrl: 'https://api.test/v1',
  walletName: 'w',
  amountUsdc: '10.00',
  paymentAsset: 'xlm' as const,
};

let tmpDir: string;

/** Order creation succeeds; every other request is refused with a 429 and this body. */
function refuseAfterCreate(body: string) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: string, init?: RequestInit) =>
      init?.method === 'POST'
        ? new Response(JSON.stringify(ORDER), { status: 201 })
        : new Response(body, { status: 429, headers: { 'Retry-After': '600' } }),
    ),
  );
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cards402-429-test-'));
  vi.stubEnv('CARDS402_CONFIG_DIR', tmpDir);
  vi.spyOn(Math, 'random').mockReturnValue(0); // no retry backoff
  vi.mocked(submitSorobanTx).mockClear();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('a 429 while waiting for a paid card', () => {
  it.each([
    ['rate_limit_exceeded', '{"error":"rate_limit_exceeded"}'],
    ['too_many_failed_auth_attempts', '{"error":"too_many_failed_auth_attempts"}'],
    ['too_many_requests', '{"error":"too_many_requests"}'],
    ['a code the SDK does not know', '{"error":"some_new_limit"}'],
    ['a proxy page that is not JSON', 'Too many requests'],
  ])('is resumable and names the order: %s', async (_name, body) => {
    refuseAfterCreate(body);
    const err = await purchaseCardOWS(purchase).catch((e: unknown) => e);
    expect(submitSorobanTx).toHaveBeenCalledTimes(1);
    expect(err).toBeInstanceOf(ResumableError);
    expect(err).toMatchObject({ orderId: ORDER_ID, phase: 'paid' });
    expect((err as Error).message).toContain(ORDER_ID);
  });

  it('on resume, stays resumable and keeps the payment context', async () => {
    refuseAfterCreate('{"error":"too_many_failed_auth_attempts"}');
    const resume = (r: string | { orderId: string; txHash: string; phase: 'unpaid' }) =>
      purchaseCardOWS({ ...purchase, resume: r }).catch((e: unknown) => e);

    const known = await resume({ orderId: ORDER_ID, txHash: 'tx-1', phase: 'unpaid' });
    expect(known).toBeInstanceOf(ResumableError);
    expect(known).toMatchObject({ orderId: ORDER_ID, txHash: 'tx-1', phase: 'unpaid' });

    const bare = await resume(ORDER_ID);
    expect(bare).toBeInstanceOf(ResumableError);
    expect(bare).toMatchObject({ orderId: ORDER_ID, phase: 'paid' });
    expect(submitSorobanTx).not.toHaveBeenCalled();
  });

  it('makes the CLI print the order id and save it for --resume', async () => {
    refuseAfterCreate('{"error":"too_many_failed_auth_attempts"}');
    saveCards402Config({
      api_key: purchase.apiKey,
      api_url: purchase.baseUrl,
      wallet_name: 'w',
      created_at: new Date().toISOString(),
    });
    vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);

    expect(await purchaseCommand(['--amount', '10.00', '--asset', 'xlm'])).toBe(1);
    expect(stderr.mock.calls.join('')).toContain(`cards402 purchase --resume ${ORDER_ID}`);
    expect(loadLastOrder()).toMatchObject({ orderId: ORDER_ID, phase: 'paid' });
  });
});
