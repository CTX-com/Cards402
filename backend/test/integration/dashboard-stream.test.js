// GET /dashboard/stream: what each tenant's live feed may contain.

require('../helpers/env');

const { describe, it, before, beforeEach, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const http = require('node:http');
const { randomUUID } = require('node:crypto');
const {
  request,
  db,
  createTestKey,
  createTestSession,
  seedOrder,
  resetDb,
} = require('../helpers/app');
const app = require('../../src/app');
const { event: bizEvent } = require('../../src/lib/logger');
const { emit } = require('../../src/lib/event-bus');

const OWNER_EMAIL = 'platform-owner@cards402.test';
const REFRESH = { event: 'refresh', data: {} };

let server;
let streams;

async function createTenant(email) {
  const { token, userId } = createTestSession({ email });
  const dashboardId = randomUUID();
  db.prepare(`INSERT INTO dashboards (id, user_id, name) VALUES (?, ?, ?)`).run(
    dashboardId,
    userId,
    email,
  );
  const { id: keyId } = await createTestKey();
  db.prepare(`UPDATE api_keys SET dashboard_id = ? WHERE id = ?`).run(dashboardId, keyId);
  return { token, dashboardId, keyId, orderId: seedOrder({ api_key_id: keyId }) };
}

/** Opens a tenant's stream. `received()` returns every event sent so far, after the 'ready' one. */
async function openStream(tenant) {
  const req = http.get({
    port: server.address().port,
    host: '127.0.0.1',
    path: '/dashboard/stream',
    headers: { Authorization: `Bearer ${tenant.token}` },
  });
  streams.push(req);
  const [res] = await once(req, 'response');
  assert.equal(res.statusCode, 200);
  let text = '';
  res.setEncoding('utf8');
  res.on('data', (chunk) => (text += chunk));
  const until = async (marker) => {
    while (text.search(marker) === -1) await once(res, 'data');
  };
  await until(/event: ready\n.*\n\n/);

  return async function received() {
    // The bus is synchronous, so once this marker arrives everything before it has too.
    const marker = randomUUID();
    bizEvent('test.marker', { dashboard_id: tenant.dashboardId, marker });
    await until(new RegExp(`${marker}.*\n\n`));
    return text
      .split('\n\n')
      .filter((block) => block.startsWith('event: ') && !block.includes('test.marker'))
      .map((block) => {
        const [event, data] = block.split('\n');
        return { event: event.slice('event: '.length), data: JSON.parse(data.slice(6)) };
      })
      .slice(1);
  };
}

describe('GET /dashboard/stream', () => {
  let a;
  let b;
  let receivedByA;
  let receivedByB;

  before(async () => {
    process.env.CARDS402_PLATFORM_OWNER_EMAIL = OWNER_EMAIL;
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
  });
  after(() => {
    delete process.env.CARDS402_PLATFORM_OWNER_EMAIL;
    server.close();
  });

  beforeEach(async () => {
    streams = [];
    db.prepare(`DELETE FROM dashboards`).run();
    resetDb();
    a = await createTenant('a@cards402.test');
    b = await createTenant('b@cards402.test');
    [receivedByA, receivedByB] = [await openStream(a), await openStream(b)];
  });
  afterEach(() => {
    for (const stream of streams) stream.destroy();
    db.prepare(`DELETE FROM api_keys`).run();
    db.prepare(`DELETE FROM dashboards`).run();
  });

  it("sends a tenant its own key and dashboard events, and no one else's", async () => {
    emit('agent_state', { api_key_id: a.keyId, state: 'funded' });
    bizEvent('order.fulfilled', { api_key_id: a.keyId, order_id: a.orderId });
    bizEvent('alerts.rule_evaluate_failed', { dashboard_id: a.dashboardId, rule_id: 'r1' });

    const [state, fulfilled, alert, ...rest] = await receivedByA();
    assert.equal(state.event, 'agent_state');
    assert.equal(state.data.state, 'funded');
    assert.equal(fulfilled.data.name, 'order.fulfilled');
    assert.equal(fulfilled.data.fields.order_id, a.orderId);
    assert.equal(alert.data.fields.rule_id, 'r1');
    assert.deepEqual(rest, []);
    assert.deepEqual(await receivedByB(), []);
  });

  it('follows a key created after the stream opened', async () => {
    const res = await request
      .post('/dashboard/api-keys')
      .set('Authorization', `Bearer ${a.token}`)
      .send({ label: 'new' });
    assert.equal(res.status, 201);
    emit('agent_state', { api_key_id: res.body.id, state: 'funded' });

    assert.deepEqual(
      (await receivedByA()).map((e) => e.event),
      ['refresh', 'agent_state'],
    );
    assert.deepEqual(await receivedByB(), []);
  });

  for (const name of [
    'vcc.invoice',
    'ctx.payment_ambiguous',
    'order.quarantined',
    'refund.sent',
    'refund.send_failed',
    'refund.skipped_frozen',
    'refund.unknown_asset',
    'approval.order_state_drift',
  ]) {
    it(`${name}: refreshes only the dashboard that owns the order, without details`, async () => {
      bizEvent(name, { order_id: a.orderId, txid: 'secret-tx' });
      assert.deepEqual(await receivedByA(), [REFRESH]);
      assert.deepEqual(await receivedByB(), []);
    });
  }

  it('drops events with no owner, including unknown ones and orders with no dashboard', async () => {
    bizEvent('webhook.failed_permanently', { url: 'https://customer.example/hook' });
    bizEvent('payment.unmatched', { order_id: a.orderId, txid: 'tx' });
    bizEvent('payment.received', { order_id: a.orderId, txid: 'tx' });
    bizEvent('some.future_event', { order_id: a.orderId });
    bizEvent('refund.sent', { order_id: seedOrder(), txid: 'tx' });
    bizEvent('refund.sent', {});
    emit('order', { order_id: a.orderId, status: 'delivered' });

    assert.deepEqual(await receivedByA(), []);
    assert.deepEqual(await receivedByB(), []);
  });

  it('a badly signed callback naming a real order reaches no dashboard', async () => {
    const res = await request
      .post('/vcc-callback')
      .set('X-VCC-Order-Id', a.orderId)
      .set('X-VCC-Timestamp', String(Date.now()))
      .set('X-VCC-Signature', 'sha256=bad')
      .send({ order_id: a.orderId, status: 'fulfilled' });
    assert.equal(res.status, 401);

    assert.deepEqual(await receivedByA(), []);
    assert.deepEqual(await receivedByB(), []);
  });

  it('freeze and unfreeze send every dashboard a refresh with no details', async () => {
    emit('system', { frozen: true, consecutive_failures: 3 });
    const { token } = createTestSession({ email: OWNER_EMAIL });
    const res = await request
      .post('/dashboard/platform/unfreeze')
      .set('Authorization', `Bearer ${token}`)
      .send({ reason: 'upstream outage is over' });
    assert.equal(res.status, 200);

    assert.deepEqual(await receivedByA(), [REFRESH, REFRESH]);
    assert.deepEqual(await receivedByB(), [REFRESH, REFRESH]);
  });
});
