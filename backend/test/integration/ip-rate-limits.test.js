// Per-IP limiters against the real app, one X-Forwarded-For per simulated client.

require('../helpers/env');
process.env.MPP_CHALLENGE_RATE_LIMIT = '5';
process.env.AUTH_FAILURE_LIMIT_PER_WINDOW = '5';

const { describe, it, before, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const supertest = require('supertest');
const { createTestKey, resetDb } = require('../helpers/app');
const app = require('../../src/app');

let server;
let request;

const LIMITERS = [
  { name: 'claim', limit: 10, send: () => request.post('/v1/agent/claim').send({}) },
  { name: 'login', limit: 10, send: () => request.post('/auth/login').send({}) },
  { name: 'verify', limit: 20, send: () => request.post('/auth/verify').send({}) },
  { name: 'MPP challenge', limit: 5, send: () => request.get('/v1/cards/visa/0') },
  { name: 'auth failure', limit: 5, send: () => request.get('/v1/usage') },
  { name: 'dashboard', limit: 100, send: () => request.get('/dashboard') },
  { name: 'internal', limit: 100, send: () => request.get('/internal/stats') },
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
