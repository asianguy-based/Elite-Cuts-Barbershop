// Gift cards + walk-in counter in a real browser, against the REAL worker code (worker/src/index.js) over an
// in-memory SQLite database. Stripe is a stand-in page: nothing leaves this machine and no real card is used.
//
//   node tests/gifts-walkins.e2e.mjs                  (needs Playwright, like tests/e2e.mjs)
//   SHOTS=/some/dir node tests/gifts-walkins.e2e.mjs  (also save screenshots there)
import { createRequire } from 'module';
import http from 'http';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { DatabaseSync } from 'node:sqlite';

const { chromium } = createRequire(import.meta.url)('playwright');
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SHOTS = process.env.SHOTS || '';
const { default: worker, hmacHex } = await import('../worker/src/index.js');

const assert = (c, msg) => { if (!c) throw new Error('Assertion failed: ' + msg); };
const has = (hay, needle, what) => assert(String(hay).includes(needle), `${what}: wanted ${JSON.stringify(needle)}, got ${JSON.stringify(String(hay).slice(0, 200))}`);

function makeD1() {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec(fs.readFileSync(`${ROOT}/worker/schema.sql`, 'utf8'));
  fs.readdirSync(`${ROOT}/worker/migrations`).sort().forEach(f => db.exec(fs.readFileSync(`${ROOT}/worker/migrations/${f}`, 'utf8')));
  const stmt = (sql, args = []) => ({
    bind: (...a) => stmt(sql, a),
    first: async () => db.prepare(sql).get(...args) ?? null,
    all: async () => ({ results: db.prepare(sql).all(...args) }),
    run: async () => ({ meta: { changes: Number(db.prepare(sql).run(...args).changes) } }),
    _exec: () => db.prepare(sql).run(...args)
  });
  return {
    raw: db, prepare: sql => stmt(sql),
    async batch(list) { db.exec('BEGIN'); try { list.forEach(s => s._exec()); db.exec('COMMIT'); } catch (e) { db.exec('ROLLBACK'); throw e; } return []; }
  };
}

// One local server: the app, the worker under /api/, and the stand-in for Stripe's payment page under /fake-stripe/.
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png' };
let env, sessions;
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, BASE);
  if (url.pathname.startsWith('/api/')) {
    const chunks = []; for await (const c of req) chunks.push(c);
    const r = await worker.fetch(new Request(url, { method: req.method, headers: req.headers, body: ['GET', 'HEAD', 'OPTIONS'].includes(req.method) ? undefined : Buffer.concat(chunks) }), env);
    res.writeHead(r.status, Object.fromEntries(r.headers)); res.end(Buffer.from(await r.arrayBuffer())); return;
  }
  if (url.pathname.startsWith('/fake-stripe/')) {
    const s = sessions[url.pathname.split('/').pop()];
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(`<h1>Stand-in payment page</h1><p id="amt">${s.amount_total}</p><a id="pay" href="${s.success_url}">Pay</a> <a id="cancel" href="${s.cancel_url}">Cancel</a>`); return;
  }
  const file = path.join(ROOT, url.pathname === '/' ? 'index.html' : path.normalize(url.pathname));
  if (!file.startsWith(ROOT) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream' }); fs.createReadStream(file).pipe(res);
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const BASE = `http://127.0.0.1:${server.address().port}`;

globalThis.fetch = async (url, init = {}) => {   // the worker's call to Stripe
  if (!String(url).startsWith('https://api.stripe.com/')) throw new Error('unexpected outbound call to ' + url);
  const f = new URLSearchParams(String(init.body)), id = `cs_test_${Object.keys(sessions).length + 1}`;
  const metadata = {}; for (const [k, v] of f) { const m = /^metadata\[(.+)\]$/.exec(k); if (m) metadata[m[1]] = v; }
  sessions[id] = { id, payment_status: 'paid', amount_total: Number(f.get('line_items[0][price_data][unit_amount]')), metadata, success_url: f.get('success_url'), cancel_url: f.get('cancel_url') };
  return new Response(JSON.stringify({ id, url: `${BASE}/fake-stripe/${id}` }), { status: 200 });
};
async function stripeConfirms(id) {
  const payload = JSON.stringify({ type: 'checkout.session.completed', data: { object: sessions[id] } });
  const t = Math.floor(Date.now() / 1000);
  const r = await worker.fetch(new Request(`${BASE}/api/webhook/stripe`, { method: 'POST', body: payload, headers: { 'Stripe-Signature': `t=${t},v1=${await hmacHex('whsec_x', `${t}.${payload}`)}` } }), env);
  assert(r.status === 200, 'webhook accepted');
}

async function open(browser, vp) {
  const context = await browser.newContext({ viewport: { width: vp.width, height: vp.height }, serviceWorkers: 'block' });
  await context.route('**/images.unsplash.com/**', r => r.abort());
  await context.route('**/*.workers.dev/**', r => r.abort());   // never the live API
  await context.addInitScript(api => {
    const k = 'ELITE_CUTS_H5_CONFIG_V1', c = JSON.parse(localStorage.getItem(k) || '{}'); c.apiBaseUrl = api; localStorage.setItem(k, JSON.stringify(c));
    localStorage.setItem('EC_PWA_DISMISSED', '1');
  }, BASE);
  const page = await context.newPage();
  const errors = [], dialogs = [];
  page.on('pageerror', e => errors.push(e.message));
  let answer = null;
  page.on('dialog', d => { dialogs.push(d.message()); if (answer === false) d.dismiss(); else d.accept(); });
  return { context, page, errors, dialogs, answer: v => { answer = v; } };
}
async function shot(page, name) {
  if (!SHOTS) return;
  fs.mkdirSync(SHOTS, { recursive: true });
  await page.waitForTimeout(350);
  await page.screenshot({ path: path.join(SHOTS, `${name}.png`) });
}
async function fits(page, sel, what) {
  const over = await page.evaluate(s => [...document.querySelectorAll(`${s}, ${s} *`)].filter(e => e.offsetParent && (e.getBoundingClientRect().right > innerWidth + 1 || (e.children.length === 0 && e.scrollWidth > e.clientWidth + 1 && e.clientWidth && !['INPUT'].includes(e.tagName))))
    .map(e => e.id || e.textContent.trim().slice(0, 30)), sel);
  assert(over.length === 0, `${what}: these don't fit the screen: ${over.join(', ')}`);
}
const flat = async loc => (await loc.textContent()).replace(/\s+/g, ' ').trim();

async function run(browser, vp) {
  sessions = {};
  env = { DB: makeD1(), MANAGER_PIN: '4321', STRIPE_SECRET_KEY: 'sk_test_x', STRIPE_WEBHOOK_SECRET: 'whsec_x', ALLOWED_ORIGINS: BASE };
  const buyer = await open(browser, vp), friend = await open(browser, vp), staff = await open(browser, vp);
  try {
    // STAFF switches gift cards on. Before that nothing is on sale.
    const s = staff.page;
    await buyer.page.goto(BASE + '/?tab=loyalty');
    await buyer.page.waitForSelector('#giftUseCard:not(.hidden)');
    assert(!(await buyer.page.isVisible('#giftBuyCard')), 'gift cards start switched off');
    await s.goto(BASE + '/?portal=admin');
    await s.waitForSelector('#adminPinInput', { state: 'visible' });
    await s.fill('#adminPinInput', '4321'); await s.click('#adminPinGate button');
    await s.waitForSelector('#adminContent:not(.hidden)');
    await s.click('#adminTabBtn-admin');
    await s.check('#cfgGiftEnabled'); await s.fill('#cfgGiftAmounts', '30, 50, 100');
    await s.click('button:has-text("Apply Settings")');
    await s.waitForFunction(() => document.querySelector('#homeGiftBtn') && !document.querySelector('#homeGiftBtn').classList.contains('hidden'));
    has(staff.dialogs.at(-1), 'Published to every client', 'settings saved');
    await shot(s, `${vp.name}-1-settings`);

    // BUYER: home button -> amount -> cancel once -> pay -> waits -> code
    const b = buyer.page;
    await b.goto(BASE + '/'); await b.click('#homeGiftBtn');
    await b.waitForSelector('#giftBuyCard', { state: 'visible' });
    assert((await b.textContent('#giftAmountButtons')).replace(/\s/g, '') === '$30$50$100', 'the shop\'s amounts');
    await b.click('#giftAmountButtons button:has-text("$50")');
    await b.fill('#giftTo', 'Sam'); await b.fill('#giftFrom', 'Pat'); await b.fill('#giftMessage', '<b>Happy birthday</b>');
    await fits(b, '#giftBuyCard', 'buy card'); await fits(b, '#giftUseCard', 'use card');
    await shot(b, `${vp.name}-2-buy`);
    await b.click('#giftBuyBtn'); await b.waitForSelector('#cancel'); await b.click('#cancel');
    await b.waitForSelector('#view-loyalty:not(.hidden)');
    has(buyer.dialogs.at(-1), 'Nothing was charged', 'cancelled purchase');
    await b.click('#giftAmountButtons button:has-text("$50")');
    await b.fill('#giftTo', 'Sam'); await b.fill('#giftFrom', 'Pat'); await b.fill('#giftMessage', '<b>Happy birthday</b>');
    await b.click('#giftBuyBtn'); await b.waitForSelector('#pay');
    assert(await b.textContent('#amt') === '5000', '$50.00 to pay');
    await b.click('#pay');
    await b.waitForSelector('#giftResultWait', { state: 'visible' });
    assert(!b.url().includes('gift='), 'the private token is taken out of the address bar');
    assert(!(await b.isVisible('#giftResultCode')), 'no code before Stripe confirms');
    await stripeConfirms('cs_test_2');
    await b.waitForSelector('#giftResultCode', { state: 'visible' });
    const code = (await b.textContent('#giftResultCode')).trim();
    assert(/^[0-9A-Z]{4}(-[0-9A-Z]{4}){3}$/.test(code), 'code looks right: ' + code);
    has(await b.textContent('#giftResultMessage'), '<b>Happy birthday</b>', 'message shown as plain text');
    await fits(b, '#giftResultSheet', 'gift result');
    await shot(b, `${vp.name}-3-code`);
    await b.reload(); await b.waitForSelector('#giftResultCode', { state: 'visible' });
    assert((await b.textContent('#giftResultCode')).trim() === code, 'same code after reopening the app');
    await b.click('text=Done, I saved the code'); await b.reload(); await b.waitForTimeout(400);
    assert(!(await b.isVisible('#giftResultSheet')), 'gone once the buyer is done');

    // STAFF: $20 of the card at the counter by code, no phone; double click records one sale
    await s.click('#adminTabBtn-walkin');
    await s.click('#walkinSource-gift'); await s.fill('#walkinGiftCode', code.toLowerCase().replace(/-/g, ' '));
    await s.click('#walkinGiftBox button'); await s.waitForFunction(() => document.querySelector('#walkinGiftInfo').textContent.includes('$50.00 left'));
    await s.fill('#walkinTotal', '20'); await s.uncheck('#walkinStamp');
    has(await s.textContent('#walkinSummary'), '$20.00 from the gift card', 'summary');
    await s.dblclick('#walkinSubmit');
    await s.waitForSelector('#walkinDone', { state: 'visible' });
    has(await s.textContent('#walkinDone'), '$20.00 came off the gift card', 'gift sale done');
    assert(env.DB.raw.prepare('SELECT COUNT(*) AS n FROM walkins').get().n === 1, 'a double click is one sale');

    // FRIEND: opens the shared link, code is filled in, claims the $30 left with a new PIN
    const f = friend.page;
    await f.goto(`${BASE}/?tab=loyalty#claim=${code}`);
    await f.waitForSelector('#giftUseCard', { state: 'visible' });
    assert(await f.inputValue('#giftCodeInput') === code, 'link fills the code in');
    assert(!f.url().includes(code), 'and takes it out of the address bar');
    await f.click('#giftUseCard button:has-text("Balance")');
    await f.waitForFunction(() => document.querySelector('#giftUseResult').textContent.includes('$30.00 left'));
    await f.fill('#giftClaimPhone', '(555) 010-2030'); await f.fill('#giftClaimPin', '2468');
    await shot(f, `${vp.name}-4-claim`);
    await f.click('#giftClaimBtn');
    await f.waitForFunction(() => document.querySelector('#walletBalanceDisplay').textContent === '$30.00');
    has(await f.textContent('#giftUseResult'), '$30.00 added', 'claimed');
    has(await flat(f.locator('#walletHistoryList')), 'Gift card added', 'wallet history');

    // STAFF: walk-in with a service from the wallet, wrong PIN first, $15 left to collect, stamp given
    await s.fill('#walkinPhone', '555-010-2030'); await s.click('button:has-text("Look Up")');
    await s.waitForFunction(() => document.querySelector('#walkinClient').textContent.includes('$30.00'));
    await s.fill('#walkinName', 'Sam <i>Roe</i>');
    await s.click('#walkinServices button >> nth=0');
    assert(await s.inputValue('#walkinTotal') === '45', 'total from the price list');
    await s.click('#walkinSource-wallet'); await s.check('#walkinStamp');
    has(await s.textContent('#walkinSummary'), '$30.00 from the wallet + collect $15.00 at the till + 1 stamp', 'split payment');
    await s.fill('#walkinPin', '0000'); await s.click('#walkinSubmit');
    await s.waitForFunction(() => !document.querySelector('#walkinSubmit').disabled);
    has(staff.dialogs.at(-1), 'Wrong wallet PIN', 'wrong PIN refused');
    await s.fill('#walkinPin', '2468');
    await fits(s, '#adminModal', 'walk-in tab');
    await shot(s, `${vp.name}-5-walkin`);
    await s.click('#walkinSubmit'); await s.waitForSelector('#walkinDone', { state: 'visible' });
    has(await s.textContent('#walkinDone'), 'Collect $15.00 at the till. Sam <i>Roe</i> now has 1 of 10 stamps.', 'walk-in done');
    await s.waitForFunction(() => document.querySelector('#walkinCount').textContent === '2');
    await s.evaluate(() => document.querySelector('#walkinList').scrollIntoView({ block: 'end' }));
    await shot(s, `${vp.name}-6-walkin-done`);

    // The client sees the stamp and the spend
    await f.click('button:has-text("Load")'); await f.waitForFunction(() => document.querySelector('#loyaltyStampsCount').textContent.startsWith('1 /'));
    await f.click('text=Check Balance'); await f.waitForFunction(() => document.querySelector('#walletBalanceDisplay').textContent === '$0.00');

    // Same sale again asks first; saying no records nothing. Then undo puts credit and stamp back.
    await s.fill('#walkinPhone', '5550102030'); await s.click('#walkinServices button >> nth=0');
    staff.answer(false); await s.click('#walkinSubmit'); await s.waitForTimeout(300); staff.answer(null);
    has(staff.dialogs.at(-1), 'Record it again?', 'repeat warning');
    assert(env.DB.raw.prepare('SELECT COUNT(*) AS n FROM walkins').get().n === 2, 'declined repeat records nothing');
    await s.click('#walkinList button >> nth=0');
    await s.waitForFunction(() => document.querySelector('#walkinList').textContent.includes('undone'));
    await f.click('text=Check Balance'); await f.waitForFunction(() => document.querySelector('#walletBalanceDisplay').textContent === '$30.00');
    await f.click('button:has-text("Load")'); await f.waitForFunction(() => document.querySelector('#loyaltyStampsCount').textContent.startsWith('0 /'));

    // Gift cards sold list
    await s.click('#adminTabBtn-vip'); await s.waitForSelector('#adminGiftsList .font-bold');
    has(await flat(s.locator('#adminGiftsList')), 'moved to a wallet (5550102030)', 'sold list');
    await fits(s, '#adminPanel-vip', 'VIP tab');
    await s.evaluate(() => document.querySelector('#adminGiftsSection').scrollIntoView({ block: 'center' }));
    await shot(s, `${vp.name}-7-sold`);
    for (const t of ['appointments', 'barbers']) { await s.click(`#adminTabBtn-${t}`); assert(await s.isVisible(`#adminPanel-${t}`), `${t} tab still opens`); }
    for (const [who, x] of Object.entries({ buyer, friend, staff })) assert(x.errors.length === 0, `${who} page errors: ${x.errors.join('; ')}`);
  } finally { for (const x of [buyer, friend, staff]) await x.context.close(); }
}

const browser = await chromium.launch();
let failed = 0;
for (const vp of [{ name: 'small-phone', width: 360, height: 700 }, { name: 'phone', width: 390, height: 844 }, { name: 'desktop', width: 1280, height: 800 }]) {
  const t0 = Date.now();
  try { await run(browser, vp); console.log(`PASS  [${vp.name}] buy, share, claim, counter, undo (${Date.now() - t0}ms)`); }
  catch (err) { failed++; console.log(`FAIL  [${vp.name}] ${String(err.stack || err).split('\n').slice(0, 5).join('\n      ')}`); }
}
await browser.close(); server.close();
process.exit(failed ? 1 : 0);
