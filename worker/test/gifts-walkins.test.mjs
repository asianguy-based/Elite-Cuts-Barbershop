// Gift cards and the walk-in counter. Run with: node --test test/
// Stripe and email are never called for real: globalThis.fetch is replaced by a fake that records each request.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import worker, { formatGiftCode, hmacHex, normalizeGiftCode } from '../src/index.js';

const schema = readFileSync(new URL('../schema.sql', import.meta.url), 'utf8');
const migrationsDir = new URL('../migrations/', import.meta.url);
const migrations = readdirSync(migrationsDir).filter((f) => f.endsWith('.sql')).sort()
  .map((f) => ({ name: f, sql: readFileSync(new URL(f, migrationsDir), 'utf8') }));

function makeD1({ beforeGifts } = {}) {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec(schema);
  migrations.forEach((m) => { if (m.name.startsWith('0003') && beforeGifts) beforeGifts(db); db.exec(m.sql); });
  // Like D1, every read and write is asynchronous, so requests sent together really do interleave.
  const tick = () => new Promise((r) => setImmediate(r));
  const stmt = (sql, args = []) => ({
    bind: (...a) => stmt(sql, a),
    first: async () => { await tick(); return db.prepare(sql).get(...args) ?? null; },
    all: async () => { await tick(); return { results: db.prepare(sql).all(...args) }; },
    run: async () => { await tick(); const r = db.prepare(sql).run(...args); return { meta: { changes: Number(r.changes) } }; },
    _exec: () => db.prepare(sql).run(...args)
  });
  return {
    raw: db,
    prepare: (sql) => stmt(sql),
    async batch(list) {
      await tick();
      db.exec('BEGIN');
      try { list.forEach((s) => s._exec()); db.exec('COMMIT'); } catch (e) { db.exec('ROLLBACK'); throw e; }
      return list.map(() => ({ success: true }));
    }
  };
}

const ORIGIN = 'https://elite-cuts-barbershop.app';
const newEnv = (over = {}) => ({
  DB: makeD1(), MANAGER_PIN: '4321', STRIPE_WEBHOOK_SECRET: 'whsec_test', STRIPE_SECRET_KEY: 'sk_test_51FakeKeyForUnitTests',
  ALLOWED_ORIGINS: ORIGIN, ...over
});
let ipCounter = 0;
const call = async (env, method, path, body, headers = {}) => {
  const res = await worker.fetch(new Request('https://api.test' + path, {
    method,
    headers: { 'Content-Type': 'application/json', Origin: ORIGIN, 'CF-Connecting-IP': `192.0.2.${(ipCounter++ % 200) + 1}`, ...headers },
    body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body))
  }), env);
  return { status: res.status, data: await res.json() };
};
const post = (env, path, body, headers) => call(env, 'POST', path, body, headers);
const shop = (over = {}) => ({
  shopName: 'FADE HOUSE', giftEnabled: true,
  services: [{ id: 'srv-1', name: 'Cut', price: 40, duration: 45, category: 'Hair', desc: '' }],
  barbers: [{ id: 'brb-1', firstName: 'Marcus', lastName: 'Vance', name: 'Marcus Vance', folder: 'marcus_vance', photoFilename: 'm.jpg', role: '', specialty: '', rating: '5.0', avatar: 'https://images.example.com/m.jpg' }],
  timeSlots: ['11:00 AM'], ...over
});
const login = async (env) => ({ 'X-Manager-Token': (await post(env, '/api/manager/login', { pin: '4321' })).data.token });
const setup = async (over, shopOver) => {
  const env = newEnv(over);
  const mgr = await login(env);
  assert.equal((await call(env, 'PUT', '/api/manager/shop', shop(shopOver), mgr)).status, 200);
  return { env, mgr };
};

const calls = [];
let stripeDown = false, n = 0;
globalThis.fetch = async (url, init = {}) => {
  calls.push({ url: String(url), form: new URLSearchParams(String(init.body || '')), body: String(init.body || '') });
  if (String(url).includes('resend.com')) return new Response('{}', { status: 200 });
  if (stripeDown) return new Response('{"error":{"message":"boom"}}', { status: 500 });
  const id = `cs_test_${++n}`;
  return new Response(JSON.stringify({ id, url: `https://checkout.stripe.com/c/pay/${id}` }), { status: 200 });
};
async function webhook(env, type, object) {
  const payload = JSON.stringify({ type, data: { object } });
  const t = Math.floor(Date.now() / 1000);
  return call(env, 'POST', '/api/webhook/stripe', payload, { 'Stripe-Signature': `t=${t},v1=${await hmacHex('whsec_test', `${t}.${payload}`)}`, Origin: '' });
}
/** Start a purchase; returns the token and the paid Checkout Session Stripe would send. */
async function buy(env, over = {}) {
  const r = await post(env, '/api/gifts/checkout', { amount: 50, buyerName: 'Pat', recipientName: 'Sam', message: 'Enjoy', ...over });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const form = calls.filter((c) => c.url.includes('stripe.com')).at(-1).form;
  const session = {
    id: `cs_test_${n}`, payment_status: 'paid', amount_total: Number(form.get('line_items[0][price_data][unit_amount]')),
    metadata: { kind: form.get('metadata[kind]'), gift_id: form.get('metadata[gift_id]'), gift_token: form.get('metadata[gift_token]') }
  };
  return { token: r.data.token, session, form, checkoutUrl: r.data.checkoutUrl };
}
async function paidGift(env, over) {
  const b = await buy(env, over);
  assert.equal((await webhook(env, 'checkout.session.completed', b.session)).status, 200);
  const o = await post(env, '/api/gifts/order', { token: b.token });
  assert.equal(o.data.status, 'active');
  return { ...b, code: o.data.code, id: b.session.metadata.gift_id };
}
const PHONE = '(555) 010-2030', PIN = '2468';
const claim = (env, code, over = {}) => post(env, '/api/gifts/claim', { code, phone: PHONE, pin: PIN, name: 'Sam', ...over });
const wallet = async (env, phone = PHONE, pin = PIN) => (await post(env, '/api/wallet', { phone, pin })).data;
const loyalty = async (env) => { const d = (await call(env, 'GET', '/api/loyalty?phone=5550102030')).data; return [d.points, d.stamps]; };
let req = 0;
const sale = (over = {}) => ({ requestId: `request-id-number-${++req}`, total: 40, phone: PHONE, name: 'Sam Roe', items: 'Cut', stamp: true, ...over });
const walkin = (env, mgr, body) => post(env, '/api/manager/walkins', body, mgr);
const lookup = async (env, mgr, body) => (await post(env, '/api/manager/walkins/lookup', body, mgr)).data;
const count = (env, table) => env.DB.raw.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;

test('the worker file exports nothing Cloudflare refuses to load', async () => {
  for (const [name, v] of Object.entries(await import('../src/index.js'))) {
    assert.ok(['function', 'object'].includes(typeof v), `export "${name}" is a ${typeof v}: newer Cloudflare runtimes refuse to start it`);
  }
});

test('codes: typed any way, 16 characters, nothing else', () => {
  assert.equal(normalizeGiftCode(' abcd-efgh jkmn-pqrs '), 'ABCDEFGHJKMNPQRS');
  assert.equal(normalizeGiftCode('O0IL-1111-2222-3333'), '0011111122223333');
  assert.equal(normalizeGiftCode('ABCD-EFGH'), '');
  assert.equal(normalizeGiftCode('UUUU-UUUU-UUUU-UUUU'), '');
  assert.equal(normalizeGiftCode(null), '');
  assert.equal(formatGiftCode('ABCDEFGHJKMNPQRS'), 'ABCD-EFGH-JKMN-PQRS');
});

test('gift cards are off until the shop turns them on, and need a usable Stripe key', async () => {
  const off = await setup({}, { giftEnabled: false });
  assert.equal((await call(off.env, 'GET', '/api/payments')).data.options.giftCards, false);
  assert.equal((await post(off.env, '/api/gifts/checkout', { amount: 50 })).status, 503);
  const live = await setup({ STRIPE_SECRET_KEY: 'sk_live_x' });
  assert.equal((await post(live.env, '/api/gifts/checkout', { amount: 50 })).status, 503, 'a live key stays blocked without STRIPE_ALLOW_LIVE');
  assert.equal(count(live.env, 'gift_cards'), 0);
  const on = await setup({}, { giftAmounts: [75, 30] });
  const info = (await call(on.env, 'GET', '/api/payments')).data;
  assert.equal(info.options.giftCards, true);
  assert.deepEqual(info.giftAmounts, [30, 75]);
  assert.match(info.giftTerms, /^Never expires, no fees\./);
});

test('checkout: the shop sets the amounts, the terms sit by the Pay button, bad input is refused', async () => {
  const { env } = await setup();
  const terms = (await call(env, 'GET', '/api/payments')).data.giftTerms;
  const { form, checkoutUrl, token } = await buy(env, { buyerEmail: 'pat@example.com' });
  assert.match(checkoutUrl, /^https:\/\/checkout\.stripe\.com\//);
  assert.equal(form.get('line_items[0][price_data][unit_amount]'), '5000');
  assert.equal(form.get('custom_text[submit][message]'), terms);
  assert.equal(form.get('customer_email'), 'pat@example.com');
  assert.equal(form.get('success_url'), `${ORIGIN}/?tab=loyalty&gift=${token}`);
  assert.equal(form.get('payment_intent_data[metadata][gift_token]'), null, 'the token stays off the payment itself');
  for (const bad of [{ amount: 51 }, { amount: 0 }, { amount: '50x' }, {}, { amount: 50, buyerEmail: 'nope' }, { amount: 50, message: 'x'.repeat(201) }]) {
    assert.equal((await post(env, '/api/gifts/checkout', bad)).status, 400, JSON.stringify(bad).slice(0, 60));
  }
  assert.equal(count(env, 'gift_cards'), 1);
  stripeDown = true;
  try { assert.equal((await post(env, '/api/gifts/checkout', { amount: 50 })).status, 502); } finally { stripeDown = false; }
  assert.equal(count(env, 'gift_cards'), 1, 'nothing left behind when Stripe is down');
});

test('no code exists before the payment is confirmed, and a repeated webhook pays in once', async () => {
  const { env } = await setup();
  const { token, session } = await buy(env);
  const before = (await post(env, '/api/gifts/order', { token })).data;
  assert.equal(before.status, 'pending');
  assert.equal(before.code, undefined);
  assert.equal(env.DB.raw.prepare('SELECT code_hash FROM gift_cards').get().code_hash, null);
  await webhook(env, 'checkout.session.completed', { ...session, payment_status: 'unpaid' });
  assert.equal((await post(env, '/api/gifts/order', { token })).data.status, 'pending', 'a payment still processing is not paid');

  await Promise.all([1, 2, 3].map(() => webhook(env, 'checkout.session.completed', session)));
  await webhook(env, 'checkout.session.async_payment_succeeded', session);
  await webhook(env, 'checkout.session.expired', session);
  const a = (await post(env, '/api/gifts/order', { token })).data, b = (await post(env, '/api/gifts/order', { token })).data;
  assert.equal(a.status, 'active');
  assert.match(a.code, /^[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){3}$/);
  assert.equal(a.code, b.code, 'the buyer can open the page again');
  assert.deepEqual([a.recipientName, a.buyerName, a.message, a.amount], ['Sam', 'Pat', 'Enjoy', 50]);
  assert.deepEqual((await post(env, '/api/gifts/balance', { code: a.code.toLowerCase() })).data, { balance: 50, amount: 50, testMode: true });
  assert.equal(count(env, 'gift_ledger'), 1);

  // Neither the code nor the token is in the database.
  const dump = JSON.stringify(env.DB.raw.prepare('SELECT * FROM gift_cards').all());
  assert.ok(!dump.includes(normalizeGiftCode(a.code)) && !dump.includes(a.code) && !dump.includes(token));
});

test('forged or unpaid orders never get a code', async () => {
  const { env } = await setup();
  const { token, session } = await buy(env);
  const forged = await post(env, '/api/webhook/stripe', { type: 'checkout.session.completed', data: { object: session } }, { 'Stripe-Signature': 't=1,v1=00' });
  assert.equal(forged.status, 400);
  await webhook(env, 'checkout.session.completed', { ...session, metadata: { ...session.metadata, gift_token: 'f'.repeat(64) } });
  await webhook(env, 'checkout.session.completed', { ...session, amount_total: 0 });
  assert.equal((await post(env, '/api/gifts/order', { token })).data.status, 'pending');
  await webhook(env, 'checkout.session.expired', session);
  assert.equal((await post(env, '/api/gifts/order', { token })).data.status, 'expired');
  assert.equal((await post(env, '/api/gifts/order', { token: 'a'.repeat(64) })).status, 404);
  assert.equal(count(env, 'gift_ledger'), 0);
});

test('someone else claims the card onto their own wallet, once, even when claimed twice at the same moment', async () => {
  const { env } = await setup();
  const { code } = await paidGift(env);
  const rs = await Promise.all([
    claim(env, code), claim(env, code), claim(env, code, { phone: '5559998888', pin: '1357' }), claim(env, code, { phone: '5557776666', pin: '9999' })
  ]);
  assert.deepEqual(rs.map((r) => r.status).sort(), [200, 409, 409, 409]);
  assert.equal(env.DB.raw.prepare('SELECT SUM(amount_cents) AS c FROM wallet_ledger').get().c, 5000, 'credited exactly once');
  assert.equal((await claim(env, code)).status, 409);
  assert.equal((await post(env, '/api/gifts/balance', { code })).status, 409);
});

test('claim: needs a PIN, a wrong code opens no wallet, and the credit then pays for a booking', async () => {
  const { env } = await setup();
  const { code } = await paidGift(env);
  assert.equal((await claim(env, 'ABCD-EFGH-JKMN-PQRS')).status, 404);
  assert.equal((await claim(env, 'short')).status, 400);
  assert.equal((await claim(env, code, { pin: '' })).status, 400);
  assert.equal(count(env, 'wallet_accounts'), 0);
  const ok = await claim(env, code);
  assert.deepEqual([ok.status, ok.data], [200, { added: 50, balance: 50 }]);
  assert.equal((await wallet(env)).history[0].note, 'Gift card');
  const date = new Date(Date.now() + 5 * 86400000).toISOString().slice(0, 10);
  const b = await post(env, '/api/bookings', {
    services: ['Cut'], barberId: 'brb-1', barberName: 'x', date, time: '11:00 AM', clientName: 'Sam', clientPhone: PHONE, paymentMode: 'wallet', walletPin: PIN
  });
  assert.equal(b.status, 201);
  assert.equal((await wallet(env)).balance, 10);
});

test('guessing codes is rate limited per address', async () => {
  const { env } = await setup();
  const ip = { 'CF-Connecting-IP': '203.0.113.77' };
  const codes = [];
  for (let i = 0; i < 31; i++) codes.push((await post(env, '/api/gifts/balance', { code: 'ABCD-EFGH-JKMN-PQRS' }, ip)).status);
  assert.equal(codes.filter((s) => s === 404).length, 30);
  assert.equal(codes[30], 429);
  assert.equal((await post(env, '/api/gifts/claim', { code: 'ABCD-EFGH-JKMN-PQRS' }, ip)).status, 429, 'claims share the limit');
});

test('test-mode cards stop working once the shop takes real money', async () => {
  const { env, mgr } = await setup();
  const { code } = await paidGift(env);
  const live = { ...env, STRIPE_SECRET_KEY: 'sk_live_x', STRIPE_ALLOW_LIVE: 'true' };
  assert.equal((await claim(live, code)).status, 409);
  assert.equal((await walkin(live, mgr, sale({ source: 'gift', credit: 40, giftCode: code }))).status, 409);
  assert.equal((await claim(env, code)).status, 200);
});

test('the buyer is emailed the code once, only when email is set up', async () => {
  const { env } = await setup({ RESEND_API_KEY: 're_x', EMAIL_FROM: 'Shop <a@example.com>' });
  const { session, code } = await paidGift(env, { buyerEmail: 'pat@example.com' });
  await webhook(env, 'checkout.session.completed', session);
  const mails = calls.filter((c) => c.url.includes('resend.com')).map((c) => JSON.parse(c.body));
  assert.equal(mails.length, 1);
  assert.deepEqual(mails[0].to, ['pat@example.com']);
  assert.ok(mails[0].text.includes(code));
});

test('staff: replacing a lost code kills the old one, voiding removes what is left', async () => {
  const { env, mgr } = await setup();
  const { code, id, token } = await paidGift(env);
  assert.equal((await post(env, `/api/manager/gifts/${id}/void`)).status, 401);
  assert.equal((await call(env, 'GET', '/api/manager/gifts')).status, 401);
  const r = await post(env, `/api/manager/gifts/${id}/replace-code`, {}, mgr);
  assert.equal(r.status, 200);
  assert.notEqual(r.data.code, code);
  assert.equal((await post(env, '/api/gifts/balance', { code })).status, 404);
  assert.equal((await post(env, '/api/gifts/order', { token })).status, 404);
  assert.equal((await walkin(env, mgr, sale({ source: 'gift', credit: 15, giftCode: r.data.code }))).status, 201);
  const [g] = (await call(env, 'GET', '/api/manager/gifts', undefined, mgr)).data.gifts;
  assert.deepEqual([g.status, g.balance, g.amount, g.last4], ['active', 35, 50, r.data.code.slice(-4)]);
  assert.deepEqual((await post(env, `/api/manager/gifts/${id}/void`, {}, mgr)).data, { ok: true, removed: 35 });
  assert.equal((await post(env, `/api/manager/gifts/${id}/void`, {}, mgr)).status, 409);
  assert.equal((await claim(env, r.data.code)).status, 404);
  assert.equal((await post(env, `/api/manager/gifts/${id}/replace-code`, {}, mgr)).status, 409);
});

test('walk-in: staff only, and a repeated tap charges and stamps once', async () => {
  const { env, mgr } = await setup();
  const { code } = await paidGift(env);
  await claim(env, code);
  const body = sale({ source: 'wallet', credit: 40, walletPin: PIN });
  assert.equal((await post(env, '/api/manager/walkins', body)).status, 401);
  assert.equal((await post(env, '/api/manager/walkins/lookup', { phone: PHONE })).status, 401);
  const rs = await Promise.all([walkin(env, mgr, body), walkin(env, mgr, body), walkin(env, mgr, body)]);
  assert.deepEqual(rs.map((r) => r.status).sort(), [200, 200, 201]);
  assert.equal(new Set(rs.map((r) => r.data.walkin.id)).size, 1);
  assert.equal((await walkin(env, mgr, body)).data.repeated, true);
  assert.equal((await wallet(env)).balance, 10);
  assert.deepEqual(await loyalty(env), [100, 1]);
  assert.deepEqual([rs[0].data.customer.walletBalance, rs[0].data.customer.stamps, rs[0].data.customer.name], [10, 1, 'Sam Roe']);
});

test('walk-in: the same sale under a new id asks staff to confirm first', async () => {
  const { env, mgr } = await setup();
  assert.equal((await walkin(env, mgr, sale())).status, 201);
  const again = await walkin(env, mgr, sale());
  assert.deepEqual([again.status, again.data.possibleRepeat], [409, true]);
  assert.equal((await walkin(env, mgr, sale({ total: 25 }))).status, 201, 'a different total is a different sale');
  assert.equal((await walkin(env, mgr, sale({ confirmRepeat: true }))).status, 201, 'a parent paying for two kids');
  assert.deepEqual(await loyalty(env), [300, 3]);
});

test('walk-in: wallet credit needs the client PIN and enough balance; a refusal records nothing', async () => {
  const { env, mgr } = await setup();
  assert.equal((await walkin(env, mgr, sale({ source: 'wallet', credit: 40, walletPin: PIN }))).status, 404, 'no wallet');
  const { code } = await paidGift(env);
  await claim(env, code);
  assert.equal((await walkin(env, mgr, sale({ source: 'wallet', credit: 40 }))).status, 400);
  assert.equal((await walkin(env, mgr, sale({ source: 'wallet', credit: 40, walletPin: '0000' }))).status, 401);
  const short = await walkin(env, mgr, sale({ total: 60, source: 'wallet', credit: 60, walletPin: PIN }));
  assert.deepEqual([short.status, short.data.error], [402, 'This wallet has $50.00']);
  assert.equal(count(env, 'walkins'), 0);
  assert.deepEqual(await loyalty(env), [0, 0]);
  const split = await walkin(env, mgr, sale({ total: 60, source: 'wallet', credit: 50, walletPin: PIN }));
  assert.deepEqual([split.status, split.data.walkin.credit, split.data.walkin.due], [201, 50, 10]);
});

test('walk-in: two different sales racing for the same credit cannot overspend it', async () => {
  const { env, mgr } = await setup();
  const g = await paidGift(env);
  const rs = await Promise.all([30, 35, 45].map((v) => walkin(env, mgr, sale({ total: v, credit: v, source: 'gift', giftCode: g.code, phone: '', stamp: false }))));
  assert.equal(rs.filter((r) => r.status === 201).length, 1);
  const { gift } = await lookup(env, mgr, { giftCode: g.code });
  assert.ok(gift.balance >= 0 && gift.balance < 50);
  // Claim and charge at the same moment: the money ends up in exactly one place.
  const h = await paidGift(env);
  await Promise.all([claim(env, h.code), walkin(env, mgr, sale({ total: 50, credit: 50, source: 'gift', giftCode: h.code, phone: '', stamp: false }))]);
  const w = env.DB.raw.prepare('SELECT COALESCE(SUM(amount_cents), 0) AS c FROM wallet_ledger').get().c;
  const s = env.DB.raw.prepare(`SELECT COALESCE(-SUM(amount_cents), 0) AS c FROM gift_ledger WHERE kind = 'spend' AND gift_id = ?`).get(h.id).c;
  assert.equal(w + s, 5000);
});

test('walk-in: a gift card can be spent in parts by code, with no phone and no app', async () => {
  const { env, mgr } = await setup();
  const { code } = await paidGift(env);
  const r = await walkin(env, mgr, sale({ total: 20, credit: 20, source: 'gift', giftCode: code, phone: '', name: '', stamp: false }));
  assert.equal(r.status, 201);
  assert.equal(r.data.customer, null);
  assert.equal((await lookup(env, mgr, { giftCode: code })).gift.balance, 30);
  assert.equal((await walkin(env, mgr, sale({ credit: 40, source: 'gift', giftCode: code }))).status, 402);
  const ok = await claim(env, code);
  assert.equal(ok.data.added, 30, 'the rest can still be claimed');
});

test('walk-in: stamp only, returning client keeps their name, bad input refused', async () => {
  const { env, mgr } = await setup();
  assert.equal((await lookup(env, mgr, { phone: PHONE })).customer.known, false);
  assert.equal((await walkin(env, mgr, sale())).status, 201);
  assert.equal((await walkin(env, mgr, sale({ total: 0, name: '' }))).status, 201, 'a free tenth cut');
  const { customer } = await lookup(env, mgr, { phone: PHONE });
  assert.deepEqual([customer.name, customer.stamps, customer.points], ['Sam Roe', 2, 200]);
  for (const [bad, status] of [
    [{ total: -1 }, 400], [{ total: 'x' }, 400], [{ total: 1.005 }, 400], [{ total: 2001 }, 400], [{ credit: 41, source: 'wallet' }, 400],
    [{ credit: 5 }, 400], [{ stamp: false }, 400], [{ phone: '' }, 400], [{ phone: '123' }, 400], [{ requestId: 'x' }, 400], [{ name: 'n'.repeat(61) }, 400]
  ]) assert.equal((await walkin(env, mgr, sale({ total: 33, ...bad }))).status, status, JSON.stringify(bad).slice(0, 50));
  const list = (await call(env, 'GET', `/api/manager/walkins?since=${encodeURIComponent(new Date(Date.now() - 1000 * 60).toISOString())}`, undefined, mgr)).data.walkins;
  assert.equal(list.length, 2);
});

test('undo: credit and stamp go back once, to wherever the credit lives now', async () => {
  const { env, mgr } = await setup();
  const a = await paidGift(env);
  const undo = (id) => post(env, `/api/manager/walkins/${id}/undo`, {}, mgr);
  const s1 = (await walkin(env, mgr, sale({ total: 20, credit: 20, source: 'gift', giftCode: a.code }))).data.walkin;
  assert.deepEqual(await loyalty(env), [100, 1]);
  await Promise.all([undo(s1.id), undo(s1.id)]);
  assert.equal((await undo(s1.id)).data.walkin.undone, true);
  assert.equal((await lookup(env, mgr, { giftCode: a.code })).gift.balance, 50);
  assert.deepEqual(await loyalty(env), [0, 0]);

  const s2 = (await walkin(env, mgr, sale({ total: 20, credit: 20, source: 'gift', giftCode: a.code }))).data.walkin;
  await claim(env, a.code);
  assert.equal((await wallet(env)).balance, 30);
  await undo(s1.id);   // undone before the claim: must not pay out again now
  assert.equal((await wallet(env)).balance, 30);
  await undo(s2.id); await undo(s2.id);
  assert.equal((await wallet(env)).balance, 50, 'the card is on a wallet now, so the credit follows it');

  const s3 = (await walkin(env, mgr, sale({ total: 45, credit: 45, source: 'wallet', walletPin: PIN }))).data.walkin;
  assert.equal((await wallet(env)).balance, 5);
  await undo(s3.id); await undo(s3.id);
  assert.equal((await wallet(env)).balance, 50);
  assert.deepEqual(await loyalty(env), [0, 0]);
  assert.equal((await undo('nope')).status, 404);
});

test('the migration leaves existing wallets, stamps and bookings as they were', async () => {
  const env = newEnv({ DB: makeD1({ beforeGifts: (db) => db.exec(`
    INSERT INTO customers (phone, name, phone_raw) VALUES ('5550102030', 'Old Client', '555 010 2030');
    INSERT INTO bookings (id, ref_code, customer_phone, client_name, client_phone, services, barber_id, barber_name, date, time, payment_mode, status)
      VALUES ('b1', 'EC-1000', '5550102030', 'Old Client', '555', '["Cut"]', 'brb-1', 'M', '2026-11-01', '11:00 AM', 'chair', 'Completed');
    INSERT INTO loyalty_events (phone, booking_id, kind, points) VALUES ('5550102030', 'b1', 'booking', 100), ('5550102030', NULL, 'adjustment', 7);
    INSERT INTO wallet_accounts (phone) VALUES ('5550102030');
    INSERT INTO wallet_ledger (phone, kind, amount_cents, stripe_session_id) VALUES ('5550102030', 'topup', 2500, 'cs_old');`) }) });
  assert.deepEqual(await loyalty(env), [107, 1], 'an ordinary adjustment takes no stamp away');
  const { customer } = await lookup(env, await login(env), { phone: '5550102030' });
  assert.deepEqual([customer.walletBalance, customer.stamps, customer.name, customer.hasPin], [25, 1, 'Old Client', false]);
});
