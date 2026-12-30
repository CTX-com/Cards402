// Drives the real poll loop against a stubbed RPC: what it reads, and when it counts as progress.

require('../helpers/env');
process.env.WATCHER_POLL_INTERVAL_MS = '1';

const { describe, it, beforeEach, afterEach, mock } = require('node:test');
const assert = require('node:assert/strict');
const { rpc, xdr, Address, Keypair, nativeToScVal } = require('@stellar/stellar-sdk');
const db = require('../../src/db');
const { startWatcher } = require('../../src/payments/stellar');

const OLD = '2020-01-01T00:00:00.000Z';
const SENDER = Keypair.random().publicKey();
const cursorAt = (ledger, position = 0) =>
  `${(BigInt(ledger) << 32n) + BigInt(position)}-0000000000`;

const read = (key) => db.prepare(`SELECT value FROM system_state WHERE key = ?`).get(key)?.value;
const write = (key, value) =>
  db.prepare(`INSERT OR REPLACE INTO system_state (key, value) VALUES (?, ?)`).run(key, value);
const isFresh = () => read('stellar_start_ledger_at') !== OLD;

const payment = (ledger, position) => ({
  id: cursorAt(ledger, position),
  ledger,
  txHash: `tx-${ledger}-${position}`,
  topic: [
    xdr.ScVal.scvSymbol('pay_usdc'),
    nativeToScVal(Buffer.from('order-1'), { type: 'bytes' }),
    new Address(SENDER).toScVal(),
  ],
  value: nativeToScVal(10_000_000n, { type: 'i128' }),
});

/** Polls `count` times and returns where each request read from. */
async function run(count, answer, onPayment = async () => {}) {
  const requests = [];
  await new Promise((resolve) => {
    let stop;
    const getEvents = mock.method(rpc.Server.prototype, 'getEvents', async (request) => {
      if (requests.length === count) {
        stop();
        getEvents.mock.restore();
        setImmediate(resolve);
        throw new Error('stopped');
      }
      requests.push(request.cursor ?? request.startLedger);
      return answer(request, requests.length);
    });
    stop = startWatcher(onPayment, () => {});
  });
  return requests;
}

describe('payment watcher poll loop', () => {
  beforeEach(() => {
    write('stellar_cursor', cursorAt(1000));
    write('stellar_start_ledger', '1000');
    write('stellar_start_ledger_at', OLD);
  });

  describe('which events are read', () => {
    it('handles each payment once across full pages and within one ledger', async () => {
      const all = Array.from({ length: 450 }, (_, i) => payment(1001 + Math.floor(i / 300), i));
      const seen = [];
      const requests = await run(
        4,
        ({ cursor, limit }) => {
          const from = all.findIndex((e) => e.id === cursor) + 1;
          const events = cursor === cursorAt(2000) ? [] : all.slice(from, from + limit);
          const full = events.length === limit;
          return { events, cursor: full ? events.at(-1).id : cursorAt(2000), latestLedger: 2000 };
        },
        async ({ txid }) => seen.push(txid),
      );
      assert.deepEqual(requests, [cursorAt(1000), all[199].id, all[399].id, cursorAt(2000)]);
      assert.deepEqual(
        seen,
        all.map((e) => e.txHash),
      );
    });

    it('starts after the last payment if the cursor is lost', async () => {
      const events = [payment(1500, 1)];
      await run(1, () => ({ events, cursor: events[0].id, latestLedger: 1500 }));
      db.prepare(`DELETE FROM system_state WHERE key = 'stellar_cursor'`).run();
      const requests = await run(1, () => ({ events: [], cursor: cursorAt(1501) }));
      assert.deepEqual(requests, [1501]);
    });
  });

  describe('a first start on an empty database', () => {
    let health;
    beforeEach(() => {
      db.prepare(`DELETE FROM system_state WHERE key LIKE 'stellar%'`).run();
      mock.method(rpc.Server.prototype, 'getLatestLedger', async () => {
        throw new Error('XDR Read Error: unknown StellarValueType member for value 3');
      });
      health = mock.method(rpc.Server.prototype, 'getHealth', async () => ({ latestLedger: 5000 }));
    });
    afterEach(() => mock.restoreAll());

    it('reads from just behind the latest ledger and picks up a payment', async () => {
      const seen = [];
      const requests = await run(
        2,
        ({ cursor }) => ({
          events: cursor ? [] : [payment(4950, 1)],
          cursor: cursorAt(5000),
          latestLedger: 5000,
        }),
        async ({ txid }) => seen.push(txid),
      );
      assert.deepEqual(requests, [4900, cursorAt(5000)]);
      assert.deepEqual(seen, ['tx-4950-1']);
    });

    for (const answer of [{ status: 'healthy' }, null]) {
      it(`goes stale if the RPC only ever answers ${JSON.stringify(answer)}`, async () => {
        const times = [];
        await new Promise((resolve) => {
          // Stops inside a poll: a watcher stopped between polls lives on when the next one starts.
          let stop;
          health.mock.mockImplementation(async () => {
            times.push(read('stellar_start_ledger_at'));
            write('stellar_start_ledger_at', OLD);
            if (times.length === 3) {
              stop();
              setImmediate(resolve);
            }
            return answer;
          });
          stop = startWatcher(
            async () => {},
            () => {},
          );
        });
        assert.ok(times[0]);
        assert.deepEqual(times.slice(1), [OLD, OLD]);
        assert.equal(read('stellar_start_ledger'), undefined);
      });
    }

    it('goes stale if every read after it fails', async () => {
      const fail = () => {
        throw new Error('rpc down');
      };
      await run(1, fail);
      assert.ok(read('stellar_start_ledger_at'));
      write('stellar_start_ledger_at', OLD);
      await run(3, fail);
      assert.ok(!isFresh());
    });
  });

  describe('what counts as progress', () => {
    it('a quiet contract whose cursor moves', async () => {
      await run(3, (_, n) => ({ events: [], cursor: cursorAt(1000 + n), latestLedger: 5000 }));
      assert.ok(isFresh());
    });

    it('a cursor in another format that moves', async () => {
      await run(2, (_, n) => ({ events: [], cursor: `opaque-${n}`, latestLedger: 5000 }));
      assert.ok(isFresh());
    });

    it('not a batch that is handled again because one payment keeps failing', async () => {
      const events = [payment(1001, 1), payment(1001, 2)];
      const handled = [];
      await run(
        3,
        () => ({ events, cursor: events[1].id, latestLedger: 1001 }),
        async ({ txid }) => {
          handled.push(txid);
          if (txid === events[1].txHash) throw new Error('dispatch failed');
        },
      );
      assert.equal(handled.length, 6);
      assert.ok(!isFresh());
    });

    it('not an RPC whose cursor stays put', async () => {
      await run(3, () => ({ events: [], cursor: cursorAt(1000), latestLedger: 5000 }));
      assert.ok(!isFresh());
    });

    it('not an RPC without cursors that stays on one ledger', async () => {
      db.prepare(`DELETE FROM system_state WHERE key = 'stellar_cursor'`).run();
      await run(3, () => ({ events: [], latestLedger: 1000 }));
      assert.ok(!isFresh());
      await run(1, () => ({ events: [], latestLedger: 1001 }));
      assert.ok(isFresh());
    });

    for (const message of [
      'rpc down',
      'startLedger must be within the ledger range: 4990 - 5000',
    ]) {
      it(`not polls that all fail with "${message}"`, async () => {
        await run(3, () => {
          throw new Error(message);
        });
        assert.ok(!isFresh());
      });
    }
  });
});
