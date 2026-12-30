// Per-IP limiters against the real app, one X-Forwarded-For per simulated client.

require('../helpers/env');
process.env.MPP_CHALLENGE_RATE_LIMIT = '5';
delete process.env.AUTH_FAILURE_LIMIT_PER_WINDOW; // exercise the production default

const { describe, it, before, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const http = require('node:http');
const bcrypt = require('bcryptjs');
const supertest = require('supertest');
const { db, createTestKey, seedOrder, resetDb } = require('../helpers/app');
const app = require('../../src/app');

let server;
let request;

const BAD_KEY = `cards402_${'0'.repeat(48)}`;

const LIMITERS = [
  { name: 'claim', limit: 10, send: () => request.post('/v1/agent/claim').send({}) },
  { name: 'login', limit: 10, send: () => request.post('/auth/login').send({}) },
  { name: 'verify', limit: 20, send: () => request.post('/auth/verify').send({}) },
  { name: 'MPP challenge', limit: 5, send: () => request.get('/v1/cards/visa/0') },
  {
    name: 'MPP payment retry',
    limit: 300,
    send: () => request.get('/v1/cards/visa/1').set('Authorization', 'Payment x'),
  },
  {
    name: 'auth failure',
    limit: 60,
    send: () => request.get('/v1/usage').set('X-Api-Key', BAD_KEY),
  },
  { name: 'dashboard', limit: 1000, send: () => request.get('/dashboard') },
  { name: 'internal', limit: 1000, send: () => request.get('/internal/stats') },
  { name: 'status', limit: 180, send: () => request.get('/status') },
];

async function countAllowed(send, ips) {
  let allowed = 0;
  for (const ip of ips) {
    const res = await send().set('X-Forwarded-For', ip);
    if (res.status !== 429) allowed++;
  }
  return allowed;
}

let subnet = 0;

describe('per-IP rate limits', () => {
  // One shared server: a fresh ephemeral port per request can collide with other local listeners.
  before(async () => {
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    request = supertest(server);
  });
  after(() => server.close());

  beforeEach(() => {
    resetDb();
    subnet++;
  });

  for (const { name, limit, send } of LIMITERS) {
    it(`${name}: allows ${limit} per client, then 429, with a separate counter per IP`, async () => {
      const a = `203.0.${subnet}.1`;
      const b = `203.0.${subnet}.2`;
      assert.equal(await countAllowed(send, Array(limit + 3).fill(a)), limit);
      assert.equal(await countAllowed(send, [b]), 1);
    });
  }

  it('a client-supplied X-Forwarded-For prefix does not buy a new counter', async () => {
    const { send, limit } = LIMITERS[0];
    const ips = Array.from({ length: limit + 3 }, (_, i) => `198.51.100.${i}, 203.0.${subnet}.1`);
    assert.equal(await countAllowed(send, ips), limit);
  });

  it('IPv6: one /56 shares a counter, a different /56 does not', async () => {
    const { send, limit } = LIMITERS[0];
    const sameNetwork = Array.from({ length: limit + 3 }, (_, i) => `2001:db8:0:${i}::1`);
    assert.equal(await countAllowed(send, sameNetwork), limit);
    assert.equal(await countAllowed(send, ['2001:db8:0:100::1']), 1);
  });

  describe('auth failure budget', () => {
    const LIMIT = 60;
    const badKeysAllowed = (ip) =>
      countAllowed(
        () => request.get('/v1/usage').set('X-Api-Key', BAD_KEY),
        Array(LIMIT + 3).fill(ip),
      );

    it("is not spent by a valid key's 404s", async () => {
      const ip = `203.0.${subnet}.1`;
      const { key } = await createTestKey();
      for (let i = 0; i < LIMIT + 5; i++) {
        const res = await request
          .get('/v1/orders/missing')
          .set('X-Api-Key', key)
          .set('X-Forwarded-For', ip);
        assert.equal(res.status, 404);
      }
      assert.equal(await badKeysAllowed(ip), LIMIT);
    });

    for (const [error, fields] of [
      ['api_key_suspended', { suspended: 1 }],
      ['api_key_expired', { expiresAt: '2020-01-01T00:00:00Z' }],
    ]) {
      it(`is not spent by a key refused with ${error}`, async () => {
        const ip = `203.0.${subnet}.1`;
        const { key } = await createTestKey(fields);
        for (let i = 0; i < LIMIT + 5; i++) {
          const res = await request
            .get('/v1/usage')
            .set('X-Api-Key', key)
            .set('X-Forwarded-For', ip);
          assert.equal(res.status, 401);
          assert.equal(res.body.error, error);
        }
        assert.equal(await badKeysAllowed(ip), LIMIT);
      });
    }

    it('is not spent by a disabled key, which leaves a healthy key on the same IP working', async () => {
      const [disabled, healthy] = [await createTestKey({ enabled: 0 }), await createTestKey()];
      const send = (key) =>
        request.get('/v1/usage').set('X-Api-Key', key).set('X-Forwarded-For', `203.0.${subnet}.1`);
      for (let i = 0; i < LIMIT + 5; i++) {
        const res = await send(disabled.key);
        assert.equal(res.status, 401);
        assert.deepEqual(res.body, { error: 'invalid_api_key' });
      }
      assert.equal((await send(healthy.key)).status, 200);
    });

    it('disabled legacy keys do not crowd out an enabled one', async () => {
      for (let i = 0; i < 20; i++) await createTestKey({ enabled: 0 });
      const { key } = await createTestKey();
      db.prepare(`UPDATE api_keys SET key_prefix = NULL`).run();
      const res = await request
        .get('/v1/usage')
        .set('X-Api-Key', key)
        .set('X-Forwarded-For', `203.0.${subnet}.1`);
      assert.equal(res.status, 200);
    });

    it('once spent, refuses every request before the hash compare', async (t) => {
      const ip = `203.0.${subnet}.1`;
      const { key } = await createTestKey();
      const send = (k) => request.get('/v1/usage').set('X-Api-Key', k).set('X-Forwarded-For', ip);
      const compare = t.mock.method(bcrypt, 'compare');
      // Same prefix as a real key, so each guess costs a hash compare.
      const wrongKey = key.slice(0, 21) + '0'.repeat(key.length - 21);
      for (let i = 0; i < LIMIT; i++) assert.equal((await send(wrongKey)).status, 401);
      assert.equal(compare.mock.callCount(), LIMIT);

      for (const k of [wrongKey, key]) {
        const res = await send(k);
        assert.equal(res.status, 429);
        assert.equal(res.body.error, 'too_many_failed_auth_attempts');
        assert.ok(Number(res.headers['retry-after']) > 0);
      }
      assert.equal(compare.mock.callCount(), LIMIT);
    });

    it('lets the IP back in once the window ends', async (t) => {
      const ip = `203.0.${subnet}.1`;
      const { key } = await createTestKey();
      const send = (k) => request.get('/v1/usage').set('X-Api-Key', k).set('X-Forwarded-For', ip);
      t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
      await badKeysAllowed(ip);
      t.mock.timers.tick(15 * 60 * 1000 - 1000);
      assert.equal((await send(key)).status, 429);
      t.mock.timers.tick(1001);
      assert.equal((await send(key)).status, 200);
      assert.equal(await badKeysAllowed(ip), LIMIT);
    });

    it('is not spent by 100 simultaneous valid requests on warm connections', async () => {
      const { id, key } = await createTestKey();
      // Production hash cost, so all 100 are waiting on the compare at once.
      const hash = await bcrypt.hash(key, 10);
      db.prepare(`UPDATE api_keys SET key_hash = ? WHERE id = ?`).run(hash, id);
      const agent = new http.Agent({ keepAlive: true, maxSockets: 100, maxFreeSockets: 100 });
      const headers = { 'X-Api-Key': key, 'X-Forwarded-For': `203.0.${subnet}.1` };
      const send = async (path) => {
        const req = http.get({
          host: '127.0.0.1',
          port: server.address().port,
          path,
          agent,
          headers,
        });
        const [res] = await once(req, 'response');
        res.resume();
        await once(res, 'end');
        return { status: res.statusCode, warm: req.reusedSocket };
      };
      const burst = (path) => Promise.all(Array.from({ length: 100 }, () => send(path)));

      await burst('/not-a-route');
      const ok = { status: 200, warm: true };
      assert.deepEqual(await burst('/v1/usage'), Array(100).fill(ok));
      for (let i = 0; i < 3; i++) assert.deepEqual(await send('/v1/usage'), ok);
      agent.destroy();
    });

    it("is not spent by a valid key's dropped streams", async () => {
      const ip = `203.0.${subnet}.1`;
      const { id, key } = await createTestKey();
      const orderId = seedOrder({ api_key_id: id });
      for (let i = 0; i < LIMIT + 5; i++) {
        const stream = http.get({
          host: '127.0.0.1',
          port: server.address().port,
          path: `/v1/orders/${orderId}/stream`,
          headers: { 'X-Api-Key': key, 'X-Forwarded-For': ip },
        });
        const [[res], [, serverRes]] = await Promise.all([
          once(stream, 'response'),
          once(server, 'request'),
        ]);
        assert.equal(res.statusCode, 200);
        const closed = once(serverRes, 'close');
        stream.destroy();
        await closed;
      }
      assert.equal(await badKeysAllowed(ip), LIMIT);
    });

    it('is spent by a wrong key even when the client hangs up before the answer', async (t) => {
      const ip = `203.0.${subnet}.1`;
      const { key } = await createTestKey();
      // Same prefix as a real key, so auth reaches the hash compare, held here until the close.
      const wrongKey = key.slice(0, 21) + '0'.repeat(key.length - 21);
      let closed;
      const compare = t.mock.method(bcrypt, 'compare', async () => {
        await closed;
        return false;
      });
      for (let i = 0; i < 10; i++) {
        const attempt = http.get({
          host: '127.0.0.1',
          port: server.address().port,
          path: '/v1/usage',
          headers: { 'X-Api-Key': wrongKey, 'X-Forwarded-For': ip },
        });
        attempt.on('error', () => {});
        const serverRes = await new Promise((resolve) => {
          server.once('request', (req, res) => {
            closed = once(res, 'close');
            req.socket.destroy();
            resolve(res);
          });
        });
        await closed;
        assert.equal(serverRes.writableEnded, false);
      }
      assert.equal(compare.mock.callCount(), 10);
      assert.equal(await badKeysAllowed(ip), LIMIT - 10);
    });
  });

  it('authenticated limiters count per API key, not per IP', async () => {
    const [one, two] = [await createTestKey(), await createTestKey()];
    const remaining = async (key, ip) => {
      const res = await request.get('/v1/orders').set('X-Api-Key', key).set('X-Forwarded-For', ip);
      assert.equal(res.status, 200);
      return Number(/remaining=(\d+)/.exec(res.headers.ratelimit)[1]);
    };
    assert.equal(await remaining(one.key, `203.0.${subnet}.1`), 599);
    assert.equal(await remaining(one.key, `203.0.${subnet}.2`), 598);
    assert.equal(await remaining(two.key, `203.0.${subnet}.1`), 599);
  });
});
