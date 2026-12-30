// Tests for sdk/src/mpp.ts — MPP client helper.
//
// Injects stub fetch + stub payViaContractOWS so the test doesn't
// need a real server or OWS wallet. Verifies the wire sequence:
// 402 → pay → retry with Authorization: Payment → 200 or 202+poll.

import { describe, it, expect } from 'vitest';
import { mppCharge, type MppChargeOpts } from '../mpp';
import { MppRedeemError } from '../errors';

type Body = Record<string, unknown>;

interface FetchCall {
  url: string;
  method: string;
  headers: Record<string, string>;
}

function buildFetchStub(
  steps: Array<() => { status: number; body: Body; headers?: Record<string, string> }>,
): {
  fetch: typeof fetch;
  calls: FetchCall[];
} {
  const calls: FetchCall[] = [];
  let stepIdx = 0;
  const stub = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({
      url: String(input),
      method: init?.method ?? 'GET',
      headers: (init?.headers as Record<string, string>) ?? {},
    });
    const step = steps[Math.min(stepIdx, steps.length - 1)];
    stepIdx += 1;
    const { status, body, headers = {} } = step();
    return {
      status,
      headers: new Headers(headers),
      json: async () => body,
      text: async () => JSON.stringify(body),
    } as unknown as Response;
  }) as typeof fetch;
  return { fetch: stub, calls };
}

function mockChallengeBody(overrides: Partial<Body> = {}): Body {
  return {
    error: 'payment_required',
    protocol: 'mpp/1.0',
    challenge_id: 'mpp_c_test123',
    amount: { value: '10.00', currency: 'USD' },
    expires_at: new Date(Date.now() + 600_000).toISOString(),
    methods: [
      {
        scheme: 'stellar',
        kind: 'soroban_contract',
        contract_id: 'CAFEBABEDEADBEEF',
        function: 'pay_usdc',
        asset: 'USDC:GA5...',
        amount: '10.00',
        amount_stroops: '100000000',
        memo_field: 'order_id',
        memo_value: 'mpp_c_test123',
      },
    ],
    retry_url: '/v1/cards/visa/10.00',
    ...overrides,
  };
}

describe('mppCharge — happy path', () => {
  it('runs the 402 → pay → 200 sequence and returns card details', async () => {
    const { fetch: fetchStub, calls } = buildFetchStub([
      // First call: 402 with challenge
      () => ({
        status: 402,
        body: mockChallengeBody(),
      }),
      // Second call: 200 with card
      () => ({
        status: 200,
        body: {
          state: 'delivered',
          order_id: 'order-uuid-1',
          challenge_id: 'mpp_c_test123',
          tx_hash: 'ab'.repeat(32),
          card: {
            number: '4111111111110000',
            cvv: '123',
            expiry: '12/27',
            brand: 'USD Visa Card',
          },
        },
      }),
    ]);

    const payCalls: unknown[] = [];
    const stubPay = async (opts: unknown) => {
      payCalls.push(opts);
      return 'ab'.repeat(32); // fake tx hash
    };

    const result = await mppCharge({
      url: 'https://api.cards402.test/v1/cards/visa/10.00',
      walletName: 'test-wallet',
      _deps: {
        fetch: fetchStub,
        payViaContractOWS: stubPay as never,
      },
    });

    expect(result.delivery).toBe('sync');
    expect(result.orderId).toBe('order-uuid-1');
    expect(result.card.number).toBe('4111111111110000');
    expect(result.txHash).toBe('ab'.repeat(32));

    // Two fetches: challenge + credentialed retry.
    expect(calls.length).toBe(2);
    expect(calls[0].headers.Authorization).toBeUndefined();
    expect(calls[1].headers.Authorization).toMatch(/^Payment scheme="stellar"/);
    expect(calls[1].headers.Authorization).toContain('tx_hash="' + 'ab'.repeat(32) + '"');
  });

  it('passes paymentAsset through to payViaContractOWS', async () => {
    const { fetch: fetchStub } = buildFetchStub([
      () => ({
        status: 402,
        body: mockChallengeBody({
          methods: [
            {
              scheme: 'stellar',
              kind: 'soroban_contract',
              contract_id: 'CAFEBABE',
              function: 'pay_usdc',
              asset: 'USDC:G...',
              amount: '10.00',
            },
            {
              scheme: 'stellar',
              kind: 'soroban_contract',
              contract_id: 'CAFEBABE',
              function: 'pay_xlm',
              asset: 'native',
              amount: '33.3333',
            },
          ],
        }),
      }),
      () => ({
        status: 200,
        body: {
          order_id: 'o1',
          challenge_id: 'mpp_c_test123',
          tx_hash: 'aa'.repeat(32),
          card: { number: '4', cvv: '1', expiry: '1/1', brand: 'Visa' },
        },
      }),
    ]);

    let seenAsset: string | undefined;
    const stubPay = async (opts: { paymentAsset?: string }) => {
      seenAsset = opts.paymentAsset;
      return 'aa'.repeat(32);
    };

    await mppCharge({
      url: 'https://x/v1/cards/visa/10.00',
      walletName: 'w',
      paymentAsset: 'xlm',
      _deps: { fetch: fetchStub, payViaContractOWS: stubPay as never },
    });

    expect(seenAsset).toBe('xlm');
  });
});

describe('mppCharge — async 202 path', () => {
  it('polls the receipt URL until 200', async () => {
    const { fetch: fetchStub } = buildFetchStub([
      // 402 challenge
      () => ({ status: 402, body: mockChallengeBody() }),
      // retry → 202 + Location
      () => ({
        status: 202,
        body: {
          state: 'fulfilling',
          receipt_id: 'mpp_r_abc',
          order_id: 'o1',
          poll_url: '/v1/mpp/receipts/mpp_r_abc',
        },
      }),
      // first poll → still fulfilling
      () => ({
        status: 202,
        body: { state: 'fulfilling', receipt_id: 'mpp_r_abc', order_id: 'o1' },
      }),
      // second poll → delivered
      () => ({
        status: 200,
        body: {
          state: 'delivered',
          receipt_id: 'mpp_r_abc',
          order_id: 'o1',
          card: { number: '4', cvv: '1', expiry: '1/1', brand: 'Visa' },
        },
      }),
    ]);

    const stubPay = async () => 'cc'.repeat(32);
    const sleep = async (_ms: number) => {};

    const result = await mppCharge({
      url: 'https://api.cards402.test/v1/cards/visa/10.00',
      walletName: 'w',
      _deps: { fetch: fetchStub, payViaContractOWS: stubPay as never, sleep },
    });

    expect(result.delivery).toBe('async');
    expect(result.card.number).toBe('4');
    expect(result.receiptUrl).toBe('https://api.cards402.test/v1/mpp/receipts/mpp_r_abc');
  });

  it('throws on 502 from receipt endpoint', async () => {
    const { fetch: fetchStub } = buildFetchStub([
      () => ({ status: 402, body: mockChallengeBody() }),
      () => ({
        status: 202,
        body: { receipt_id: 'mpp_r_x', order_id: 'o', poll_url: '/r/x' },
      }),
      () => ({
        status: 502,
        body: { state: 'failed', message: 'CTX timed out' },
      }),
    ]);
    const stubPay = async () => 'dd'.repeat(32);
    await expect(
      mppCharge({
        url: 'https://x/v1/cards/visa/1.00',
        walletName: 'w',
        _deps: { fetch: fetchStub, payViaContractOWS: stubPay as never, sleep: async () => {} },
      }),
    ).rejects.toThrow(/CTX timed out/);
  });
});

describe('mppCharge — errors', () => {
  it('rejects non-402 challenge response', async () => {
    const { fetch: fetchStub } = buildFetchStub([() => ({ status: 500, body: { oops: 1 } })]);
    const stubPay = async () => 'ee'.repeat(32);
    await expect(
      mppCharge({
        url: 'https://x/v1/cards/visa/1.00',
        walletName: 'w',
        _deps: { fetch: fetchStub, payViaContractOWS: stubPay as never },
      }),
    ).rejects.toThrow(/expected 402 challenge/);
  });

  it('rejects unsupported protocol version', async () => {
    const { fetch: fetchStub } = buildFetchStub([
      () => ({ status: 402, body: mockChallengeBody({ protocol: 'mpp/999' }) }),
    ]);
    const stubPay = async () => 'ff'.repeat(32);
    await expect(
      mppCharge({
        url: 'https://x/v1/cards/visa/1.00',
        walletName: 'w',
        _deps: { fetch: fetchStub, payViaContractOWS: stubPay as never },
      }),
    ).rejects.toThrow(/unsupported MPP protocol/);
  });

  it('rejects non-soroban methods', async () => {
    const { fetch: fetchStub } = buildFetchStub([
      () => ({
        status: 402,
        body: mockChallengeBody({
          methods: [
            {
              scheme: 'stellar',
              kind: 'classic_payment',
              contract_id: '',
              function: 'pay_usdc',
              asset: 'USDC',
              amount: '10.00',
            },
          ],
        }),
      }),
    ]);
    const stubPay = async () => 'aa'.repeat(32);
    await expect(
      mppCharge({
        url: 'https://x/v1/cards/visa/10.00',
        walletName: 'w',
        _deps: { fetch: fetchStub, payViaContractOWS: stubPay as never },
      }),
    ).rejects.toThrow(/only soroban_contract stellar methods supported/);
  });

  it('requires either url or baseUrl+amountUsdc', async () => {
    await expect(mppCharge({ walletName: 'w' } as MppChargeOpts)).rejects.toThrow(
      /either `url`, or both/,
    );
  });
});

describe('mppCharge — interrupted after payment', () => {
  const url = 'https://x/v1/cards/visa/10.00';
  const challenge = () => ({
    status: 402,
    body: mockChallengeBody({ expires_at: '2030-01-01T00:00:00.000Z' }),
  });
  const accepted = () => ({
    status: 202,
    body: { receipt_id: 'r', order_id: 'o', poll_url: '/v1/mpp/receipts/r' },
  });
  const networkDown = () => {
    throw new TypeError('fetch failed');
  };
  const charge = (steps: Parameters<typeof buildFetchStub>[0], pay: () => Promise<string>) =>
    mppCharge({
      url,
      walletName: 'w',
      _deps: {
        fetch: buildFetchStub(steps).fetch,
        payViaContractOWS: pay as never,
        sleep: async () => {},
      },
    }).then(
      () => expect.fail('expected a failure'),
      (e: unknown) => e as Error,
    );

  const failures = [429, 500, 503, 401, 502].map(
    (status) => [String(status), () => ({ status, body: { error: 'nope' } })] as const,
  );
  const interruptions = [...failures, ['network error', networkDown] as const];

  it.each(interruptions)('redeem hitting %s carries what is needed to redeem', async (_n, step) => {
    const err = await charge([challenge, step], async () => 'tx-1');
    expect(err).toBeInstanceOf(MppRedeemError);
    expect(err).toMatchObject({
      url,
      challengeId: 'mpp_c_test123',
      txHash: 'tx-1',
      receiptUrl: undefined,
      expiresAt: '2030-01-01T00:00:00.000Z',
    });
    for (const part of [
      url,
      'Authorization: Payment scheme="stellar", challenge="mpp_c_test123", tx_hash="tx-1"',
      'before 2030-01-01T00:00:00.000Z',
      'do not pay again',
    ]) {
      expect(err.message).toContain(part);
    }
  });

  it.each(interruptions)('polling hitting %s also carries the receipt url', async (_n, step) => {
    const err = await charge([challenge, accepted, step], async () => 'tx-1');
    expect(err).toBeInstanceOf(MppRedeemError);
    expect(err).toMatchObject({
      challengeId: 'mpp_c_test123',
      txHash: 'tx-1',
      receiptUrl: 'https://x/v1/mpp/receipts/r',
    });
  });

  const past = () => ({
    status: 402,
    body: mockChallengeBody({ expires_at: new Date(Date.now() - 1000).toISOString() }),
  });
  const refused = () => ({ status: 401, body: { error: 'challenge_expired' } });
  it.each([
    ['the deadline has passed', [past, networkDown], undefined],
    ['redeeming is refused as expired', [challenge, refused], undefined],
    ['the deadline passed while polling', [past, accepted, networkDown], '/v1/mpp/receipts/r'],
  ])('sends the caller to support when %s', async (_n, steps, receipt) => {
    const err = await charge(steps, async () => 'tx-1');
    expect(err).toBeInstanceOf(MppRedeemError);
    expect(err.message).toContain('do not pay again');
    expect(err.message).toContain('contact support@cards402.com with the transaction hash tx-1');
    expect(err.message).not.toContain('Redeem it with');
    if (receipt) expect(err.message).toContain(receipt);
  });

  it('an ambiguous submit keeps the hash', async () => {
    const err = await charge([challenge], async () => {
      throw Object.assign(new Error('did not finalize'), { txHash: 'tx-maybe' });
    });
    expect(err).toBeInstanceOf(MppRedeemError);
    expect(err).toMatchObject({ challengeId: 'mpp_c_test123', txHash: 'tx-maybe' });
  });

  it('a dropped payment is reported as not taken, not as redeemable', async () => {
    const dropped = Object.assign(new Error('expired'), { txHash: 'tx-1', dropped: true });
    const err = await charge([challenge], () => Promise.reject(dropped));
    expect(err).not.toBeInstanceOf(MppRedeemError);
    expect(err.message).toContain('no payment was taken');
    expect(err).toMatchObject({ cause: dropped });
  });

  it('leaves an error from before the payment was sent alone', async () => {
    const simulation = new Error('simulation failed');
    expect(await charge([challenge], () => Promise.reject(simulation))).toBe(simulation);
  });

  it('leaves a final failure reported by the server alone', async () => {
    const failed = () => ({ status: 502, body: { state: 'failed', message: 'refunding' } });
    for (const steps of [
      [challenge, failed],
      [challenge, accepted, failed],
    ]) {
      const err = await charge(steps, async () => 'tx-1');
      expect(err).not.toBeInstanceOf(MppRedeemError);
      expect(err.message).toContain('refunding');
    }
  });
});

describe('mppCharge — url resolution', () => {
  it('builds the URL from baseUrl + amountUsdc', async () => {
    const { fetch: fetchStub, calls } = buildFetchStub([
      () => ({ status: 402, body: mockChallengeBody() }),
      () => ({
        status: 200,
        body: {
          order_id: 'o',
          challenge_id: 'mpp_c_test123',
          tx_hash: 'aa'.repeat(32),
          card: { number: '4', cvv: '1', expiry: '1/1', brand: 'Visa' },
        },
      }),
    ]);
    const stubPay = async () => 'aa'.repeat(32);

    await mppCharge({
      baseUrl: 'https://api.cards402.test/v1/',
      amountUsdc: '10.00',
      walletName: 'w',
      _deps: { fetch: fetchStub, payViaContractOWS: stubPay as never },
    });

    expect(calls[0].url).toBe('https://api.cards402.test/v1/cards/visa/10.00');
  });
});
