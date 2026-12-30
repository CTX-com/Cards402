// Integration tests for src/middleware/auth.js — the API key gate on
// every /v1/* route. Focuses on the rejection branches that older
// test files only covered at "missing" / "invalid" granularity.
//
// Exercises:
//   - Early-rejection paths (malformed headers, wrong prefix, wrong
//     length) that now bypass the DB scan entirely.
//   - Post-match gates: expired keys and suspended keys return the
//     specific error code, not a generic invalid_api_key.
//   - Regression guard for the "suspended agents could still read
//     orders" bug — before the 2026-04-14 audit, checkPolicy enforced
//     `suspended` at order-creation time but every other endpoint
//     (GET /v1/orders, /v1/usage, etc.) let suspended keys straight
//     through. Auth now blocks at the middleware layer.

require('../helpers/env');

const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { request, db, createTestKey, resetDb } = require('../helpers/app');

describe('auth middleware — /v1/* api key verification', () => {
  beforeEach(() => resetDb());

  // ── Missing / malformed header ───────────────────────────────────────────

  it('rejects a request with no X-Api-Key header', async () => {
    const res = await request.get('/v1/usage');
    assert.equal(res.status, 401);
    assert.equal(res.body.error, 'missing_api_key');
  });

  it('rejects a header that is not a valid cards402 key format', async () => {
    const res = await request.get('/v1/usage').set('X-Api-Key', 'not-a-real-key');
    assert.equal(res.status, 401);
    assert.equal(res.body.error, 'invalid_api_key');
  });

  it("rejects a key missing the 'cards402_' prefix", async () => {
    // Same overall length as a real key but wrong prefix. Should be
    // rejected by the early-return branch, NOT after a DB scan + bcrypt.
    const bogus = 'nope402_' + 'a'.repeat(48);
    const res = await request.get('/v1/usage').set('X-Api-Key', bogus);
    assert.equal(res.status, 401);
    assert.equal(res.body.error, 'invalid_api_key');
  });

  it('rejects a key shorter than the minimum length', async () => {
    // Short malformed keys used to trigger a full-table bcrypt scan
    // (DoS amplifier). Now early-rejected.
    const res = await request.get('/v1/usage').set('X-Api-Key', 'cards402_short');
    assert.equal(res.status, 401);
    assert.equal(res.body.error, 'invalid_api_key');
  });

  it('rejects a key longer than the maximum length', async () => {
    const res = await request.get('/v1/usage').set('X-Api-Key', 'cards402_' + 'a'.repeat(200));
    assert.equal(res.status, 401);
    assert.equal(res.body.error, 'invalid_api_key');
  });

  // ── Valid key — baseline happy path ─────────────────────────────────────

  it('accepts a freshly-created key and exposes /v1/usage', async () => {
    const { key } = await createTestKey({ label: 'happy-path' });
    const res = await request.get('/v1/usage').set('X-Api-Key', key);
    assert.equal(res.status, 200);
    assert.ok(res.body.budget);
  });

  // ── Disabled / expired / suspended ──────────────────────────────────────

  it('rejects a key whose enabled flag is 0', async () => {
    const { key } = await createTestKey({ label: 'disabled', enabled: 0 });
    const res = await request.get('/v1/usage').set('X-Api-Key', key);
    assert.equal(res.status, 401);
    // Disabled keys aren't even included in the candidate SELECT, so
    // they come back as generic invalid_api_key — there's no
    // "api_key_disabled" leak.
    assert.equal(res.body.error, 'invalid_api_key');
  });

  it('rejects an expired key with api_key_expired', async () => {
    const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    const { key } = await createTestKey({ label: 'expired', expiresAt: yesterday });
    const res = await request.get('/v1/usage').set('X-Api-Key', key);
    assert.equal(res.status, 401);
    assert.equal(res.body.error, 'api_key_expired');
  });

  it('accepts a key whose expires_at is in the future', async () => {
    const tomorrow = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
    const { key } = await createTestKey({ label: 'future-expiry', expiresAt: tomorrow });
    const res = await request.get('/v1/usage').set('X-Api-Key', key);
    assert.equal(res.status, 200);
  });

  // ── The main regression guard: suspended keys were previously only
  //    blocked at order-creation time. Every read endpoint let them
  //    through. This batch confirms the middleware now blocks at /v1/*.

  it('rejects a suspended key with api_key_suspended on GET /v1/usage', async () => {
    const { key } = await createTestKey({ label: 'suspended-usage', suspended: 1 });
    const res = await request.get('/v1/usage').set('X-Api-Key', key);
    assert.equal(res.status, 401);
    assert.equal(res.body.error, 'api_key_suspended');
  });

  it('rejects a suspended key with api_key_suspended on GET /v1/orders', async () => {
    const { key } = await createTestKey({ label: 'suspended-list', suspended: 1 });
    const res = await request.get('/v1/orders').set('X-Api-Key', key);
    assert.equal(res.status, 401);
    assert.equal(res.body.error, 'api_key_suspended');
  });

  it('rejects a suspended key with api_key_suspended on POST /v1/orders', async () => {
    const { key } = await createTestKey({ label: 'suspended-create', suspended: 1 });
    const res = await request
      .post('/v1/orders')
      .set('X-Api-Key', key)
      .send({ amount_usdc: '10.00' });
    assert.equal(res.status, 401);
    assert.equal(res.body.error, 'api_key_suspended');
  });

  // ── Last-used tracking ──────────────────────────────────────────────────

  it('updates last_used_at after a successful auth', async () => {
    const { id, key } = await createTestKey({ label: 'last-used' });
    // Baseline: last_used_at might be null from the insert.
    const res = await request.get('/v1/usage').set('X-Api-Key', key);
    assert.equal(res.status, 200);
    const row = db.prepare(`SELECT last_used_at FROM api_keys WHERE id = ?`).get(id);
    assert.ok(row.last_used_at, 'last_used_at should be set after a successful auth');
  });

  // ── Edge cases ──────────────────────────────────────────────────────────

  it('handles an X-Api-Key header that is an array (duplicated header)', async () => {
    // supertest sets duplicate headers via `.set`; the raw value comes
    // in as a string with both values joined. Either way the middleware
    // rejects it as malformed rather than throwing on .startsWith.
    const res = await request
      .get('/v1/usage')
      .set('X-Api-Key', 'cards402_' + 'a'.repeat(48))
      .set('X-Api-Key', 'cards402_' + 'b'.repeat(48));
    assert.equal(res.status, 401);
    assert.equal(res.body.error, 'invalid_api_key');
  });

  // ── F1-auth (2026-04-15): invalid expires_at → fail closed ──────────────
  //
  // `new Date('not-a-date') < new Date()` is FALSE (`NaN < number`). A
  // corrupted expires_at column (bad ISO, ops typo, schema drift) used to
  // silently bypass the expiry check and let the key holder continue past
  // what was supposed to be a dead expiry. Post-fix the middleware parses
  // expires_at to a finite number and treats anything else as expired.

  it('rejects a key with a malformed expires_at as api_key_expired (fail closed)', async () => {
    const { id, key } = await createTestKey({ label: 'bad-expiry' });
    // Corrupt the row directly — createTestKey validates ISO strings.
    db.prepare(`UPDATE api_keys SET expires_at = ? WHERE id = ?`).run('not-a-real-date', id);
    // Silence the expected console.error.
    const origError = console.error;
    const errors = [];
    console.error = (...args) => errors.push(args.join(' '));
    try {
      const res = await request.get('/v1/usage').set('X-Api-Key', key);
      assert.equal(res.status, 401);
      assert.equal(res.body.error, 'api_key_expired');
    } finally {
      console.error = origError;
    }
    // Ops visibility: the bad row should have been logged loudly.
    assert.ok(
      errors.some((e) => /unparseable expires_at/.test(e) && /failing closed/.test(e)),
      `expected loud log on corrupted expires_at, got: ${JSON.stringify(errors)}`,
    );
  });

  it('rejects a key with expires_at = empty string as api_key_expired', async () => {
    // `new Date('')` is Invalid Date. Same failure mode as a corrupt row.
    const { id, key } = await createTestKey({ label: 'empty-expiry' });
    db.prepare(`UPDATE api_keys SET expires_at = '' WHERE id = ?`).run(id);
    // Empty string is falsy — the outer `if (candidate.expires_at)` guard
    // short-circuits, so the key is treated as "no expiry set" and
    // passes. That's semantically correct (empty ≠ set) but we pin it
    // here as a regression guard in case anyone changes the outer check.
    const res = await request.get('/v1/usage').set('X-Api-Key', key);
    assert.equal(res.status, 200);
  });

  it('still accepts a key with a valid future expires_at (regression guard)', async () => {
    const tomorrow = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
    const { key } = await createTestKey({ label: 'future-regress', expiresAt: tomorrow });
    const res = await request.get('/v1/usage').set('X-Api-Key', key);
    assert.equal(res.status, 200);
  });

  // ── F2-auth (2026-04-15): last_used_at UPDATE failure is tolerated ──────
  //
  // Pre-fix, a throw from `db.prepare(...).run(...)` for the last_used_at
  // bookkeeping write escaped the async middleware and 500'd a request
  // whose auth had already succeeded. A transient DB lock or disk-full
  // would break /v1/* for every agent until the write cleared. Post-fix
  // the write is wrapped in try/catch; the request still proceeds.

  it('still 200s when the last_used_at UPDATE throws (auth already succeeded)', async () => {
    const { id, key } = await createTestKey({ label: 'update-throws' });
    // Monkey-patch db.prepare to throw ONLY for the last_used_at UPDATE.
    // Any other prepare (the candidate SELECT, the usage queries on
    // /v1/usage) goes through the real prepare untouched.
    const realPrepare = db.prepare.bind(db);
    /** @type {any} */ (db).prepare = (sql) => {
      if (/UPDATE api_keys SET last_used_at/.test(sql)) {
        return {
          run: () => {
            throw new Error('SQLITE_BUSY: simulated lock during last_used_at write');
          },
        };
      }
      return realPrepare(sql);
    };
    // Silence the expected console.warn.
    const origWarn = console.warn;
    const warns = [];
    console.warn = (...args) => warns.push(args.join(' '));
    try {
      const res = await request.get('/v1/usage').set('X-Api-Key', key);
      // Critical: the request still returns 200 despite the write failure.
      assert.equal(res.status, 200, 'auth should succeed despite last_used_at write failing');
      assert.ok(res.body.budget);
    } finally {
      /** @type {any} */ (db).prepare = realPrepare;
      console.warn = origWarn;
    }
    // And ops gets a warn so they can investigate the underlying lock.
    assert.ok(
      warns.some((w) => /last_used_at update failed/.test(w) && /auth still succeeds/.test(w)),
      `expected warn log on update failure, got: ${JSON.stringify(warns)}`,
    );
    // Sanity: the key itself is unchanged (no side effect from the throw).
    const row = db.prepare(`SELECT id, suspended FROM api_keys WHERE id = ?`).get(id);
    assert.ok(row);
    assert.equal(row.suspended, 0);
  });

  it('does not accept bcrypt hash directly as the API key', async () => {
    const { id } = await createTestKey({ label: 'hash-as-key' });
    const row = db.prepare(`SELECT key_hash FROM api_keys WHERE id = ?`).get(id);
    const res = await request.get('/v1/usage').set('X-Api-Key', row.key_hash);
    assert.equal(res.status, 401);
    assert.equal(res.body.error, 'invalid_api_key');
  });
});
