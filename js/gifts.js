import { api, apiConfigured, escapeHtml, paymentsInfo } from './api.js';
import { shopConfig } from './config.js';
import { loadWalletBalance, walletAvailable, walletCredentials } from './loyalty.js';

// GIFT CARDS (live mode with the Worker). One person buys a card through Stripe Checkout and gets a code; whoever
// holds the code adds it to their own VIP wallet here, or shows it at the counter (js/walkin.js).

const el = (id) => document.getElementById(id);
const money = (n) => `$${Number(n).toFixed(2)}`;
const LAST_GIFT_KEY = 'EC_LAST_GIFT';   // the buyer's private token, kept until they tap Done
const POLL_MS = 2500, POLL_TRIES = 24;  // wait about a minute for Stripe to confirm

const onSale = () => !!(apiConfigured() && paymentsInfo && paymentsInfo.options && paymentsInfo.options.giftCards);
/** An API that knows about gift cards (even if none are on sale now: cards already sold must still work). */
const giftsKnown = () => !!(apiConfigured() && paymentsInfo && paymentsInfo.giftTerms);

let chosenAmount = 0;

export function renderGiftCards() {
  const known = giftsKnown();
  el('giftUseCard').classList.toggle('hidden', !known);
  el('giftBuyCard').classList.toggle('hidden', !onSale());
  el('homeGiftBtn').classList.toggle('hidden', !onSale());
  el('giftClaimBtn').classList.toggle('hidden', !walletAvailable());
  el('giftClaimFields').classList.toggle('hidden', !walletAvailable());
  if (!onSale()) return;
  const amounts = paymentsInfo.giftAmounts || [];
  if (!amounts.includes(chosenAmount)) chosenAmount = amounts[Math.min(1, amounts.length - 1)] || 0;
  el('giftAmountButtons').innerHTML = amounts.map(a => `
    <button type="button" data-amount="${escapeHtml(a)}" onclick="pickGiftAmount(Number(this.dataset.amount))" aria-pressed="${a === chosenAmount}"
      class="py-2.5 rounded-xl font-bold text-sm border ${a === chosenAmount ? 'gold-gradient text-[#1a1a2e] border-accent' : 'bg-secondary text-white border-white/15'}">$${escapeHtml(a)}</button>`).join('');
  el('giftTerms').textContent = paymentsInfo.giftTerms;
  el('giftBuyBtnText').textContent = `Buy $${chosenAmount} Gift Card`;
  el('giftTestNote').classList.toggle('hidden', !paymentsInfo.testMode);
}

export function pickGiftAmount(amount) {
  chosenAmount = amount;
  renderGiftCards();
}

export function openGiftCards() {
  window.switchTab('loyalty');
  setTimeout(() => el('giftBuyCard').scrollIntoView({ block: 'start', behavior: 'smooth' }), 60);
}

async function send(path, body) {
  try {
    const res = await api(path, { method: 'POST', body });
    return res.ok ? { data: res.data } : { error: (res.data && res.data.error) || `Server error ${res.status}`, status: res.status };
  } catch (err) {
    return { error: 'Could not reach the booking server.' };
  }
}

export async function buyGiftCard() {
  const btn = el('giftBuyBtn');
  if (btn.disabled) return;
  btn.disabled = true;
  const r = await send('/api/gifts/checkout', {
    amount: chosenAmount,
    recipientName: el('giftTo').value.trim(), buyerName: el('giftFrom').value.trim(),
    buyerEmail: el('giftEmail').value.trim(), message: el('giftMessage').value.trim()
  });
  btn.disabled = false;
  if (r.error) { alert(r.error); return; }
  try { localStorage.setItem(LAST_GIFT_KEY, r.data.token); } catch (err) { /* the return link carries it too */ }
  window.location.assign(r.data.checkoutUrl);
}

// THE BUYER'S PAGE: waits for the payment, then shows the code to pass on.
let shownGift = null;
let pollRun = 0;

const showOnly = (state) => ['Wait', 'Ready', 'Problem'].forEach(s => el(`giftResult${s}`).classList.toggle('hidden', s !== state));

/** Back from Stripe: ?gift=<token> or ?gift=cancelled. */
export function handleGiftReturn(value) {
  if (value === 'cancelled') {
    try { localStorage.removeItem(LAST_GIFT_KEY); } catch (err) { /* ignore */ }
    alert('Gift card not bought. Nothing was charged.');
    return;
  }
  if (!/^[0-9a-f]{64}$/.test(value)) return;
  try { localStorage.setItem(LAST_GIFT_KEY, value); } catch (err) { /* ignore */ }
  openGiftResult(value);
}

/** Closed the page too early? Bring the bought card back until Done is tapped. */
export async function resumeGift() {
  let token = '';
  try { token = localStorage.getItem(LAST_GIFT_KEY) || ''; } catch (err) { /* ignore */ }
  if (!/^[0-9a-f]{64}$/.test(token) || !apiConfigured()) return;
  const r = await send('/api/gifts/order', { token });
  if (r.data && r.data.status === 'active') openGiftResult(token);
  else if (r.status === 404 || (r.data && r.data.status !== 'pending')) {
    try { localStorage.removeItem(LAST_GIFT_KEY); } catch (err) { /* ignore */ }
  }
}

async function openGiftResult(token) {
  const run = ++pollRun;
  el('giftResultSheet').classList.remove('hidden');
  showOnly('Wait');
  for (let i = 0; i < POLL_TRIES && run === pollRun; i++) {
    const r = await send('/api/gifts/order', { token });
    if (run !== pollRun) return;
    if (r.data && r.data.status === 'active') { showGift(r.data); return; }
    if (r.data && r.data.status !== 'pending') { problem('This gift card is no longer open. If that looks wrong, ask the shop.'); return; }
    if (r.status === 404) { problem(r.error); return; }
    await new Promise(res => setTimeout(res, POLL_MS));
  }
  if (run === pollRun) problem('Your payment is still being confirmed. Open the app again in a few minutes and your code will show here.');
}

function problem(msg) {
  el('giftResultProblemText').textContent = msg;
  showOnly('Problem');
}

function showGift(g) {
  shownGift = g;
  el('giftResultShop').textContent = shopConfig.shopName;
  el('giftResultAmount').textContent = money(g.amount);
  el('giftResultCode').textContent = g.code;
  el('giftResultTo').textContent = g.recipientName ? `For ${g.recipientName}` : 'Gift card';
  el('giftResultMessage').textContent = g.message ? `“${g.message}”` : '';
  el('giftResultFrom').textContent = g.buyerName ? `From ${g.buyerName}` : '';
  el('giftResultTest').classList.toggle('hidden', !g.testMode);
  el('giftResultTerms').textContent = g.terms || '';
  showOnly('Ready');
}

/** The link fills the code in for them. It sits after the #, so it is never sent to a web server. */
export function giftShareText(g, shopName, origin) {
  return `${g.recipientName ? `${g.recipientName}, you` : 'You'}'ve got a ${money(g.amount)} gift card to ${shopName}${g.buyerName ? ` from ${g.buyerName}` : ''}!` +
    `${g.message ? ` "${g.message}"` : ''}\n\nCode: ${g.code}\nShow it at the shop, or add it to your wallet: ${origin}/?tab=loyalty#claim=${g.code}`;
}

export async function shareGift() {
  if (!shownGift) return;
  const text = giftShareText(shownGift, shopConfig.shopName, window.location.origin);
  if (navigator.share) {
    try { await navigator.share({ text }); return; } catch (err) { if (err && err.name === 'AbortError') return; }
  }
  await copy(text, 'Copied. Paste it into a text or email.');
}

export async function copyGiftCode() {
  if (shownGift) await copy(shownGift.code, 'Code copied.');
}

async function copy(text, done) {
  try { await navigator.clipboard.writeText(text); alert(done); } catch (err) { prompt('Copy this:', text); }
}

export function closeGiftResult({ done = false } = {}) {
  if (done && !confirm('Have you shared or saved the code? Without it the card can only be found by the shop.')) return;
  pollRun++;
  if (done) { try { localStorage.removeItem(LAST_GIFT_KEY); } catch (err) { /* ignore */ } }
  shownGift = null;
  el('giftResultSheet').classList.add('hidden');
}

// GOT A GIFT CARD?
/** A shared link (#claim=CODE) opens the VIP tab with the code filled in. */
export function prefillGiftFromHash() {
  const m = /^#claim=([0-9A-Za-z-]{16,24})$/.exec(window.location.hash);
  if (!m) return false;
  el('giftCodeInput').value = m[1].toUpperCase();
  window.history.replaceState({}, document.title, window.location.pathname + window.location.search);
  window.switchTab('loyalty');
  setTimeout(() => el('giftUseCard').scrollIntoView({ block: 'center' }), 60);
  return true;
}

const say = (msg, good) => {
  const out = el('giftUseResult');
  out.textContent = msg;
  out.className = `text-xs font-semibold ${good ? 'text-emerald-300' : 'text-rose-300'}`;
};

function typedCode() {
  const code = el('giftCodeInput').value.trim();
  if (code.replace(/[^0-9A-Za-z]/g, '').length !== 16) { say('Enter the 16 letters and numbers on the gift card.', false); return ''; }
  return code;
}

export async function checkGiftBalance() {
  const code = typedCode();
  if (!code) return;
  const r = await send('/api/gifts/balance', { code });
  if (r.error) say(r.error, false);
  else say(`${money(r.data.balance)} left on this card.${r.data.testMode ? ' (Test card, no real money.)' : ''}`, true);
}

export async function claimGiftCard() {
  const code = typedCode();
  if (!code) return;
  const creds = walletCredentials({ phoneId: 'giftClaimPhone', pinId: 'giftClaimPin', pinHelp: 'Enter your 4-6 digit wallet PIN. New here? Pick one now and remember it.' });
  if (!creds) return;
  const btn = el('giftClaimBtn');
  if (btn.disabled) return;
  btn.disabled = true;
  const r = await send('/api/gifts/claim', { code, ...creds });
  btn.disabled = false;
  if (r.error) { say(r.error, false); return; }
  el('giftCodeInput').value = '';
  say(`${money(r.data.added)} added. Your wallet balance is ${money(r.data.balance)}.`, true);
  // Same phone and PIN in the wallet card, so the balance and history show right away.
  el('loyaltyLookupPhone').value = el('giftClaimPhone').value;
  el('walletPinInput').value = creds.pin;
  el('giftClaimPin').value = '';
  loadWalletBalance();
}
