// /status reads the watcher's saved ledger and its timestamp to tell quiet from stuck.

require('../helpers/env');
process.env.WATCHER_POLL_INTERVAL_MS = '1';

const { describe, it, beforeEach, mock } = require('node:test');
const assert = require('node:assert/strict');
const { rpc } = require('@stellar/stellar-sdk');
const db = require('../../src/db');
const { startWatcher } = require('../../src/payments/stellar');

const OLD = '2020-01-01T00:00:00.000Z';
const cursorAt = (ledger) => `${BigInt(ledger) << 32n}-0000000000`;

const read = (key) => db.prepare(`SELECT value FROM system_state WHERE key = ?`).get(key)?.value;

function seed(ledger) {
  for (const [key, value] of [
    ['stellar_cursor', cursorAt(ledger)],
    ['stellar_start_ledger', String(ledger)],
    ['stellar_start_ledger_at', OLD],
  ]) {
    db.prepare(`INSERT OR REPLACE INTO system_state (key, value) VALUES (?, ?)`).run(key, value);
  }
}

/** Runs the watcher until the RPC has answered three polls. */
async function threePolls(answer) {
  let polls = 0;
  await new Promise((resolve) => {
    let stop;
    const getEvents = mock.method(rpc.Server.prototype, 'getEvents', async () => {
      if (++polls === 4) {
        stop();
        getEvents.mock.restore();
        resolve();
      }
      return answer(polls);
    });
    stop = startWatcher(
      async () => {},
      () => {},
    );
  });
}

describe('watcher heartbeat', () => {
  beforeEach(() => seed(1000));

  it('moves on while the contract has no events', async () => {
    await threePolls((n) => ({ events: [], latestLedger: 5000, cursor: cursorAt(1000 + n) }));
    assert.ok(Number(read('stellar_start_ledger')) >= 1003);
    assert.ok(Date.now() - Date.parse(read('stellar_start_ledger_at')) < 60_000);
  });

  it('never reports a ledger the cursor has not reached', async () => {
    await threePolls(() => ({ events: [], latestLedger: 5000, cursor: cursorAt(1200) }));
    assert.equal(read('stellar_start_ledger'), '1200');
  });

  it('stays old when the RPC answers but the cursor does not move', async () => {
    await threePolls(() => ({ events: [], latestLedger: 5000, cursor: cursorAt(1000) }));
    assert.equal(read('stellar_start_ledger_at'), OLD);
  });

  it('stays old while every poll fails', async () => {
    await threePolls(() => {
      throw new Error('rpc down');
    });
    assert.equal(read('stellar_start_ledger_at'), OLD);
  });

  it('keeps an unreadable cursor without touching the ledger', async () => {
    await threePolls(() => ({ events: [], latestLedger: 5000, cursor: 'opaque-token' }));
    assert.equal(read('stellar_cursor'), 'opaque-token');
    assert.equal(read('stellar_start_ledger'), '1000');
  });
});
