// Regression tests for submitSorobanTx() error handling.
//
// 2026-04-14 bug: a submit whose tx was accepted by Soroban RPC (hash
// known) but then FAILED at apply time — or never made it into a
// ledger at all — was being treated as "finalization timed out, tx
// may still land" and thrown with `txHash` attached. purchaseCardOWS
// catches that txHash-attached error and falls through to waitForCard,
// leaving the CLI polling forever for a card that would never come.
//
// These tests pin the new contract:
//
//   - SUCCESS from getTransaction           → returns hash, no throw
//   - FAILED  from getTransaction           → throws WITHOUT txHash
//   - NOT_FOUND loop + Horizon 2xx success  → returns hash, no throw
//   - NOT_FOUND loop + Horizon 2xx failure  → throws WITHOUT txHash
//   - NOT_FOUND loop + Horizon 404, tx expired → throws WITH txHash + dropped
//   - NOT_FOUND loop + Horizon 404, not yet    → throws WITH txHash
//   - NOT_FOUND loop + Horizon unreachable  → throws WITH    txHash
//
// Only the last two cases should allow purchaseCardOWS to fall through to
// waitForCard. Every other case must propagate the error.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { buildContractPaymentTx, lookUpTx, submitSorobanTx } from '../soroban';
import { Account, Networks, rpc, type Transaction } from '@stellar/stellar-sdk';

// Minimal mock Transaction — submitSorobanTx only passes it through to
// server.sendTransaction, which our mock doesn't care about.
const mockTx = {} as unknown as Transaction;

interface MockServer {
  sendTransaction: ReturnType<typeof vi.fn>;
  getTransaction: ReturnType<typeof vi.fn>;
}

function makeServer(getResponses: Array<{ status: string } | Error>): MockServer {
  const server: MockServer = {
    sendTransaction: vi.fn().mockResolvedValue({ status: 'PENDING', hash: 'HASH_ABC' }),
    getTransaction: vi.fn(),
  };
  let i = 0;
  server.getTransaction.mockImplementation(async () => {
    const r = getResponses[Math.min(i, getResponses.length - 1)];
    i++;
    if (r instanceof Error) throw r;
    return r;
  });
  return server;
}

/** Horizon whose latest ledger closed at `closedAt` and that answers a tx lookup with `status`. */
const horizon = (closedAt: number, status: number) =>
  vi.fn(async (url: string) =>
    url.endsWith('/')
      ? Response.json({ history_latest_ledger_closed_at: new Date(closedAt * 1000).toISOString() })
      : new Response('{}', { status }),
  ) as unknown as typeof fetch;

// Fake fetch for the Horizon-last-resort check. Each test installs the
// behaviour it wants.
const realFetch = global.fetch;
afterEach(() => {
  global.fetch = realFetch;
  vi.useRealTimers();
});

beforeEach(() => {
  // Use fake timers so the 2s inter-poll sleep and the 120s deadline
  // don't make the tests slow. `shouldAdvanceTime` lets scheduled
  // timers fire automatically as the virtual clock moves — we just
  // need to nudge it forward with runAllTimersAsync once the promise
  // is in flight.
  vi.useFakeTimers({ shouldAdvanceTime: true });
});

// Catch the promise first, then advance timers until it settles.
// Returns either the resolved value or the error, never both.
async function runAndSettle<T>(
  promise: Promise<T>,
): Promise<{ value?: T; error?: Error & { txHash?: string } }> {
  let resolved = false;
  let rejected = false;
  let value: T | undefined;
  let error: (Error & { txHash?: string }) | undefined;
  // Attach handlers immediately so vitest doesn't count intermediate
  // states as unhandled rejections.
  const tracked = promise.then(
    (v) => {
      value = v;
      resolved = true;
    },
    (e) => {
      error = e as Error & { txHash?: string };
      rejected = true;
    },
  );
  // 130s of virtual time covers the 120s poll deadline comfortably.
  for (let i = 0; i < 70 && !resolved && !rejected; i++) {
    await vi.advanceTimersByTimeAsync(2000);
  }
  await tracked;
  return { value, error };
}

describe('submitSorobanTx — terminal states', () => {
  it('returns the hash on SUCCESS without any Horizon call', async () => {
    const server = makeServer([{ status: 'SUCCESS' }]);
    global.fetch = vi.fn().mockRejectedValue(new Error('should not be called'));
    const res = await runAndSettle(
      submitSorobanTx(mockTx, server as unknown as Parameters<typeof submitSorobanTx>[1]),
    );
    expect(res.value).toBe('HASH_ABC');
    expect(res.error).toBeUndefined();
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('throws WITHOUT txHash on FAILED (tx applied on-chain but failed)', async () => {
    const server = makeServer([{ status: 'FAILED' }]);
    global.fetch = vi.fn();
    const res = await runAndSettle(
      submitSorobanTx(mockTx, server as unknown as Parameters<typeof submitSorobanTx>[1]),
    );
    expect(res.error).toBeDefined();
    expect(res.error!.message).toContain('failed on-chain');
    // The critical regression guard: no txHash attached → purchaseCardOWS
    // will propagate the error instead of entering waitForCard.
    expect(res.error!.txHash).toBeUndefined();
  });
});

describe('submitSorobanTx — NOT_FOUND timeout then Horizon', () => {
  it('returns the hash when Horizon confirms the tx was successful', async () => {
    const server = makeServer([{ status: 'NOT_FOUND' }]);
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ successful: true }),
    });
    const res = await runAndSettle(
      submitSorobanTx(mockTx, server as unknown as Parameters<typeof submitSorobanTx>[1]),
    );
    expect(res.value).toBe('HASH_ABC');
    expect(res.error).toBeUndefined();
    expect(global.fetch).toHaveBeenCalled();
  });

  it('throws WITHOUT txHash when Horizon confirms the tx failed on-chain', async () => {
    const server = makeServer([{ status: 'NOT_FOUND' }]);
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ successful: false }),
    });
    const res = await runAndSettle(
      submitSorobanTx(mockTx, server as unknown as Parameters<typeof submitSorobanTx>[1]),
    );
    expect(res.error).toBeDefined();
    expect(res.error!.message).toContain('applied on-chain but failed');
    expect(res.error!.txHash).toBeUndefined();
  });

  // A 404 alone proves nothing: Horizon may lag behind the ledger that holds the tx.
  it.each([
    ['past the expiry and the margin', 1016, true],
    ['within the margin', 1015, undefined],
    ['at the expiry', 1000, undefined],
    ['before the expiry', 999, undefined],
  ])('on a 404 with the latest ledger %s, dropped is %s', async (_n, closedAt, dropped) => {
    const server = makeServer([{ status: 'NOT_FOUND' }]);
    global.fetch = horizon(closedAt, 404);
    const tx = { timeBounds: { minTime: '0', maxTime: '1000' } } as unknown as Transaction;
    const { error } = await runAndSettle(
      submitSorobanTx(tx, server as unknown as Parameters<typeof submitSorobanTx>[1]),
    );
    expect(error!.txHash).toBe('HASH_ABC');
    expect((error as Error & { dropped?: boolean }).dropped).toBe(dropped);
  });

  it('can still prove a drop at the end of the poll when Horizon is one ledger behind', async () => {
    const server = makeServer([{ status: 'NOT_FOUND' }]);
    global.fetch = vi.fn((url: string) =>
      horizon(Date.now() / 1000 - 6, 404)(url),
    ) as unknown as typeof fetch;
    const maxTime = String(Math.floor(Date.now() / 1000) + 90);
    const tx = { timeBounds: { minTime: '0', maxTime } } as unknown as Transaction;
    const { error } = await runAndSettle(
      submitSorobanTx(tx, server as unknown as Parameters<typeof submitSorobanTx>[1]),
    );
    expect(error).toMatchObject({ txHash: 'HASH_ABC', dropped: true });
  });

  it('throws WITH txHash when Horizon is unreachable (network error)', async () => {
    const server = makeServer([{ status: 'NOT_FOUND' }]);
    global.fetch = vi.fn().mockRejectedValue(new Error('ECONNREFUSED'));
    const res = await runAndSettle(
      submitSorobanTx(mockTx, server as unknown as Parameters<typeof submitSorobanTx>[1]),
    );
    expect(res.error).toBeDefined();
    expect(res.error!.message).toContain('Horizon is unreachable');
    // This is the ONLY case where we want the fall-through to waitForCard.
    expect(res.error!.txHash).toBe('HASH_ABC');
  });
});

describe('lookUpTx', () => {
  it('reads the ledger clock before the tx, so that a tx ingested in between is found', async () => {
    global.fetch = horizon(1016, 404);
    expect(await lookUpTx('H', 'https://h', 1000)).toBe('absent');
    expect(vi.mocked(global.fetch).mock.calls.map(([url]) => url)).toEqual([
      'https://h/',
      'https://h/transactions/H',
    ]);
  });

  it.each([
    ['a 404 without an expiry', 1016, 404, undefined],
    ['a server error', 1016, 500, 1000],
  ])('cannot tell from %s', async (_n, closedAt, status, expiresAt) => {
    global.fetch = horizon(closedAt, status);
    expect(await lookUpTx('H', 'https://h', expiresAt)).toBe('unknown');
  });
});

describe('submitSorobanTx — lost send responses', () => {
  const HASH = 'ab'.repeat(32);
  const tx = { hash: () => Buffer.from(HASH, 'hex') } as unknown as Transaction;
  const submit = (server: MockServer) =>
    runAndSettle(submitSorobanTx(tx, server as unknown as Parameters<typeof submitSorobanTx>[1]));

  it('finds a payment that landed although every send lost its response', async () => {
    const server = makeServer([{ status: 'SUCCESS' }]);
    server.sendTransaction.mockRejectedValue(new Error('socket hang up'));
    expect((await submit(server)).value).toBe(HASH);
  });

  it('does not trust a rejection that follows a lost response', async () => {
    const server = makeServer([{ status: 'SUCCESS' }]);
    server.sendTransaction
      .mockRejectedValueOnce(new Error('socket hang up'))
      .mockResolvedValue({ status: 'ERROR', hash: HASH });
    expect((await submit(server)).value).toBe(HASH);
  });

  it('keeps the hash when the outcome cannot be found out', async () => {
    const server = makeServer([new Error('rpc down')]);
    server.sendTransaction.mockRejectedValue(new Error('rpc down'));
    global.fetch = vi.fn().mockRejectedValue(new Error('ECONNREFUSED'));
    expect((await submit(server)).error).toMatchObject({ txHash: HASH });
  });

  it('still throws a plain rejection without a hash when nothing was lost', async () => {
    const server = makeServer([]);
    server.sendTransaction.mockResolvedValue({ status: 'ERROR', hash: HASH });
    const { error } = await submit(server);
    expect(error!.message).toContain('sendTransaction error');
    expect(error!.txHash).toBeUndefined();
  });
});

it('the expiry of a payment tx and the 15s margin fit inside the 120s poll', async () => {
  const from = 'GA3LSASMTRHWUKOUJ4VXQS6NT2S5GUHZO76MW2CZUQUWC7LSXQROAMGU';
  vi.spyOn(rpc.Server.prototype, 'getAccount').mockResolvedValue(new Account(from, '1'));
  const simulate = vi
    .spyOn(rpc.Server.prototype, 'simulateTransaction')
    .mockRejectedValue(new Error('stop here'));
  await expect(
    buildContractPaymentTx({
      contractId: 'CB2JZVAJYFJZV4FMVTE2QCSF7EZKQ6SQB44JKON24WHZPRO43HRKUSA3',
      fn: 'pay_xlm',
      fromPublicKey: from,
      amountStroops: 1n,
      orderId: 'o',
      networkPassphrase: Networks.TESTNET,
    }),
  ).rejects.toThrow('stop here');
  const { maxTime } = (simulate.mock.calls[0]![0] as Transaction).timeBounds!;
  const secondsLeft = Number(maxTime) - Date.now() / 1000;
  expect(secondsLeft).toBeGreaterThan(60);
  expect(secondsLeft + 15).toBeLessThan(120);
  vi.restoreAllMocks();
});
