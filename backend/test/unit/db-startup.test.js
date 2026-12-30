// Startup repair of orders approved by a build that did not store the XLM quote.

require('../helpers/env');

const { it } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

it('restores a missing XLM quote on payable orders only', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cards402-db-'));
  t.after(() => fs.rmSync(dir, { recursive: true }));
  const run = (body) =>
    execFileSync(process.execPath, ['-e', `const db = require('./src/db'); ${body}`], {
      cwd: path.join(__dirname, '../..'),
      env: { ...process.env, DB_PATH: path.join(dir, 'test.db') },
      encoding: 'utf8',
    });

  run(`
    const add = db.prepare(
      "INSERT INTO orders (id, status, amount_usdc, vcc_payment_json, expected_xlm_amount) VALUES (?, ?, '10', ?, ?)",
    );
    const quote = JSON.stringify({ usdc: { amount: '10' }, xlm: { amount: '72.0000000' } });
    add.run('missing', 'pending_payment', quote, null);
    add.run('stored', 'pending_payment', quote, '70.0000000');
    add.run('not-quoted', 'pending_payment', JSON.stringify({ usdc: { amount: '10' } }), null);
    add.run('corrupt', 'pending_payment', '{', null);
    add.run('expired', 'expired', quote, null);
  `);
  const out = run(`
    const rows = db.prepare('SELECT id, expected_xlm_amount AS xlm FROM orders').all();
    process.stdout.write('ROWS' + JSON.stringify(Object.fromEntries(rows.map((r) => [r.id, r.xlm]))));
  `);
  assert.deepEqual(JSON.parse(out.split('ROWS')[1]), {
    missing: '72.0000000',
    stored: '70.0000000',
    'not-quoted': null,
    corrupt: null,
    expired: null,
  });
});
