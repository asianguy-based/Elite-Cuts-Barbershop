import { MANAGER_TOKEN_KEY, api, apiConfigured, escapeHtml } from './api.js';
import { shopConfig } from './config.js';

// WALK-IN COUNTER (Manager Studio): charge a client's wallet or a gift card and give a stamp, with no booking.
// The server records each sale once per requestId, so a second tap or a retry never charges or stamps twice.

const el = (id) => document.getElementById(id);
const money = (n) => `$${Number(n).toFixed(2)}`;
const newRequestId = () => (crypto.randomUUID ? crypto.randomUUID() : [...crypto.getRandomValues(new Uint8Array(16))].map(b => b.toString(16).padStart(2, '0')).join(''));

let requestId = newRequestId();
let source = 'none';         // what pays: 'none' (till) | 'wallet' | 'gift'
let customer = null;         // last phone looked up
let gift = null;             // last gift card looked up
let picked = new Set();      // service ids ticked
let busy = false;

const live = () => !!(apiConfigured() && sessionStorage.getItem(MANAGER_TOKEN_KEY));
const digits = (v) => String(v || '').replace(/\D/g, '');
const totalNow = () => { const n = Number(el('walkinTotal').value); return Number.isFinite(n) && n > 0 ? Math.round(n * 100) / 100 : 0; };
const available = () => (source === 'wallet' ? (customer ? customer.walletBalance : 0) : source === 'gift' ? (gift ? gift.balance : 0) : 0);
/** What comes off the credit: all of the total, or whatever is left on the wallet or card. */
export const creditFor = (total, have) => Math.min(Math.round(total * 100), Math.round(have * 100)) / 100;

async function call(path, method, body) {
  try {
    const res = await api(path, { method, body });
    if (res.ok) return { data: res.data };
    if (res.status === 401 && !(res.data && /PIN/.test(res.data.error || ''))) {
      sessionStorage.removeItem(MANAGER_TOKEN_KEY);
      return { error: 'Your manager login expired. Close the studio and log in again.' };
    }
    return { error: (res.data && res.data.error) || `Server error ${res.status}`, data: res.data, status: res.status };
  } catch (err) {
    return { error: 'Could not reach the booking server. Check the connection and tap again: a sale that already went through is not charged twice.' };
  }
}

export function renderWalkin() {
  el('walkinLive').classList.toggle('hidden', !live());
  el('walkinDemoNote').classList.toggle('hidden', live());
  if (!live()) return;
  el('walkinServices').innerHTML = shopConfig.services.map(s => `
    <button type="button" data-id="${escapeHtml(s.id)}" onclick="toggleWalkinService(this.dataset.id)" aria-pressed="${picked.has(s.id)}"
      class="px-2.5 py-2 rounded-lg text-[11px] text-left border ${picked.has(s.id) ? 'bg-accent text-[#1a1a2e] border-accent font-bold' : 'bg-primary text-gray-200 border-white/15'}">
      ${escapeHtml(s.name)} <span class="${picked.has(s.id) ? '' : 'text-accent'} font-semibold">$${escapeHtml(s.price)}</span></button>`).join('');
  drawPay();
  loadWalkins();
}

export function toggleWalkinService(id) {
  if (picked.has(id)) picked.delete(id); else picked.add(id);
  const chosen = shopConfig.services.filter(s => picked.has(s.id));
  el('walkinTotal').value = chosen.length ? String(Math.round(chosen.reduce((t, s) => t + Number(s.price), 0) * 100) / 100) : '';
  renderWalkinServicesOnly();
  drawPay();
}
function renderWalkinServicesOnly() {
  el('walkinServices').querySelectorAll('button').forEach(b => {
    const on = picked.has(b.dataset.id);
    b.setAttribute('aria-pressed', String(on));
    b.className = `px-2.5 py-2 rounded-lg text-[11px] text-left border ${on ? 'bg-accent text-[#1a1a2e] border-accent font-bold' : 'bg-primary text-gray-200 border-white/15'}`;
    b.querySelector('span').className = `${on ? '' : 'text-accent'} font-semibold`;
  });
}

/** The phone was edited after a lookup: what is on screen no longer belongs to it. */
export function walkinPhoneChanged() {
  el('walkinDone').classList.add('hidden');
  if (customer && digits(el('walkinPhone').value) !== customer.phone) { customer = null; drawCustomer(); drawPay(); }
}

export async function lookupWalkinClient() {
  const r = await call('/api/manager/walkins/lookup', 'POST', { phone: el('walkinPhone').value });
  if (r.error) { customer = null; drawCustomer(r.error); drawPay(); return; }
  customer = r.data.customer;
  if (customer.name && !el('walkinName').value.trim()) el('walkinName').value = customer.name;
  drawCustomer();
  drawPay();
}

function drawCustomer(error = '') {
  const box = el('walkinClient');
  if (error) { box.innerHTML = `<p class="text-rose-300">${escapeHtml(error)}</p>`; return; }
  if (!customer) { box.innerHTML = ''; return; }
  if (!customer.known) { box.innerHTML = '<p class="text-emerald-300">New client. Add a name and their stamp card starts today.</p>'; return; }
  box.innerHTML = `
    <p><span class="font-bold text-white">${escapeHtml(customer.name || 'Client')}</span>
      • ${escapeHtml(customer.stamps)} / 10 stamps • wallet <span class="text-accent font-semibold">${escapeHtml(money(customer.walletBalance))}</span></p>
    ${customer.stamps >= 10 ? '<p class="text-emerald-300 font-semibold">Card is full: today\'s cut is free. Set the total to 0 and give the stamp to start a new card.</p>' : ''}`;
}

export function pickWalkinSource(next) {
  source = next;
  drawPay();
}

export async function lookupWalkinGift() {
  const r = await call('/api/manager/walkins/lookup', 'POST', { giftCode: el('walkinGiftCode').value.trim() || 'none' });
  gift = r.error ? null : r.data.gift;
  el('walkinGiftInfo').textContent = r.error || `${money(gift.balance)} left of ${money(gift.amount)}${gift.recipientName ? `, for ${gift.recipientName}` : ''}${gift.testMode ? ' (test card, no real money)' : ''}`;
  el('walkinGiftInfo').className = `text-[11px] ${r.error ? 'text-rose-300' : 'text-emerald-300'}`;
  drawPay();
}

export function walkinGiftChanged() {
  if (gift) { gift = null; el('walkinGiftInfo').textContent = ''; drawPay(); }
}

export function drawPay() {
  el('walkinDone').classList.add('hidden');   // staff are on the next client now: the last sale's message would mislead
  ['none', 'wallet', 'gift'].forEach(s => {
    const b = el(`walkinSource-${s}`);
    b.setAttribute('aria-pressed', String(s === source));
    b.className = `py-2 rounded-lg text-[11px] font-semibold border ${s === source ? 'bg-accent text-[#1a1a2e] border-accent' : 'bg-primary text-gray-200 border-white/15'}`;
  });
  el('walkinWalletBox').classList.toggle('hidden', source !== 'wallet');
  el('walkinGiftBox').classList.toggle('hidden', source !== 'gift');
  const wInfo = el('walkinWalletInfo');
  wInfo.textContent = !customer ? 'Look up the client\'s phone number above first.'
    : !customer.hasWallet ? 'This client has no wallet yet.'
    : !customer.hasPin ? `${money(customer.walletBalance)} on the wallet. No PIN yet: the one the client types now becomes theirs.`
    : `${money(customer.walletBalance)} on the wallet. Ask the client to type their PIN.`;
  const total = totalNow(), credit = source === 'none' ? 0 : creditFor(total, available());
  const due = Math.round((total - credit) * 100) / 100;
  const parts = [];
  if (credit) parts.push(`${money(credit)} from the ${source === 'gift' ? 'gift card' : 'wallet'}`);
  if (due) parts.push(`collect ${money(due)} at the till`);
  if (el('walkinStamp').checked) parts.push('1 stamp');
  el('walkinSummary').textContent = parts.length ? parts.join(' + ') : 'Pick a service or type a total.';
  el('walkinSubmitText').textContent = credit ? `Charge ${money(credit)}${el('walkinStamp').checked ? ' & Stamp' : ''}` : 'Give Stamp';
}

export async function submitWalkin(confirmRepeat = false) {
  if (busy) return;
  const total = totalNow(), stamp = el('walkinStamp').checked;
  const credit = source === 'none' ? 0 : creditFor(total, available());
  if (source === 'wallet' && !customer) { alert('Look up the client first, so you can see their balance.'); return; }
  if (source === 'gift' && !gift) { alert('Check the gift card code first, so you can see its balance.'); return; }
  if (source !== 'none' && !credit) { alert(total ? 'There is no credit left to charge.' : 'Pick a service or type a total first.'); return; }
  if (!credit && !stamp) { alert('Nothing to record. Charge credit, give a stamp, or both.'); return; }
  if (stamp && digits(el('walkinPhone').value).length < 7) { alert('Enter the client\'s phone number: the stamp card is kept under it.'); return; }
  busy = true;
  el('walkinSubmit').disabled = true;
  const r = await call('/api/manager/walkins', 'POST', {
    requestId, total, credit, source, stamp, confirmRepeat,
    phone: el('walkinPhone').value.trim(), name: el('walkinName').value.trim(),
    items: shopConfig.services.filter(s => picked.has(s.id)).map(s => s.name).join(' + ').slice(0, 300),
    walletPin: source === 'wallet' ? el('walkinPin').value.trim() : undefined,
    giftCode: source === 'gift' ? el('walkinGiftCode').value.trim() : undefined
  });
  busy = false;
  el('walkinSubmit').disabled = false;
  if (r.error) {
    if (r.data && r.data.possibleRepeat) {
      if (confirm(`${r.error}. Record it again?`)) return submitWalkin(true);
      return;
    }
    alert(r.error);
    return;
  }
  const w = r.data.walkin, c = r.data.customer;
  const lines = [r.data.repeated ? 'Already recorded, nothing was charged twice.' : 'Recorded.'];
  if (w.credit) lines.push(`${money(w.credit)} came off the ${w.source === 'gift' ? 'gift card' : 'wallet'}.`);
  if (w.due) lines.push(`Collect ${money(w.due)} at the till.`);
  if (w.stamped && c) lines.push(`${c.name || 'The client'} now has ${c.stamps} of 10 stamps.`);
  resetWalkin();
  el('walkinDone').textContent = lines.join(' ');
  el('walkinDone').classList.remove('hidden');
  el('walkinDone').scrollIntoView({ block: 'center' });
  loadWalkins();
}

/** A clean form for the next client, with a new requestId: only now can another sale be recorded. */
export function resetWalkin() {
  requestId = newRequestId();
  source = 'none'; customer = null; gift = null; picked = new Set();
  ['walkinPhone', 'walkinName', 'walkinTotal', 'walkinPin', 'walkinGiftCode'].forEach(id => { el(id).value = ''; });
  el('walkinGiftInfo').textContent = '';
  el('walkinStamp').checked = true;
  drawCustomer();
  renderWalkinServicesOnly();
  drawPay();
}

async function loadWalkins() {
  const midnight = new Date(); midnight.setHours(0, 0, 0, 0);
  const r = await call(`/api/manager/walkins?since=${encodeURIComponent(midnight.toISOString())}`, 'GET');
  if (r.error) return;
  const list = r.data.walkins;
  el('walkinCount').textContent = list.filter(w => !w.undone).length;
  el('walkinList').innerHTML = list.length ? list.map(w => `
    <div class="p-2.5 rounded-xl bg-primary border border-white/10 flex items-center justify-between gap-2 text-xs ${w.undone ? 'opacity-50' : ''}">
      <div class="min-w-0">
        <div class="font-bold text-white">${escapeHtml(w.clientName || (w.giftLast4 ? `Gift card ••${w.giftLast4}` : 'Walk-in'))} <span class="text-accent">${escapeHtml(money(w.total))}</span></div>
        <div class="text-[11px] text-gray-400">${escapeHtml(new Date(w.createdAt).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' }))}${w.items ? ` • ${escapeHtml(w.items)}` : ''}${w.credit ? ` • ${escapeHtml(money(w.credit))} ${w.source === 'gift' ? 'gift card' : 'wallet'}` : ''}${w.stamped ? ' • 1 stamp' : ''}${w.undone ? ' • <span class="text-rose-300">undone</span>' : ''}</div>
      </div>
      ${w.undone ? '' : `<button data-id="${escapeHtml(w.id)}" onclick="undoWalkin(this.dataset.id)" class="shrink-0 px-2 py-1 rounded bg-rose-500/20 text-rose-300 text-[10px]">Undo</button>`}
    </div>`).join('') : '<div class="text-xs text-gray-400 py-1">No walk-ins recorded today.</div>';
}

export async function undoWalkin(id) {
  if (!confirm('Undo this walk-in? Any credit goes back and the stamp comes off. Money taken at the till is yours to hand back.')) return;
  const r = await call(`/api/manager/walkins/${encodeURIComponent(id)}/undo`, 'POST');
  if (r.error) alert(r.error);
  loadWalkins();
}

// GIFT CARDS SOLD (Customer VIP tab)
export async function renderAdminGifts() {
  const section = el('adminGiftsSection');
  section.classList.toggle('hidden', !live());
  if (!live()) return;
  const r = await call('/api/manager/gifts', 'GET');
  if (r.error) { section.classList.toggle('hidden', r.status === 404); return; }   // 404 = Worker without gift cards yet
  const STATE = { claimed: 'moved to a wallet', void: 'voided' };
  el('adminGiftCount').textContent = r.data.gifts.length;
  el('adminGiftsList').innerHTML = r.data.gifts.length ? r.data.gifts.map(g => `
    <div class="p-2.5 rounded-xl bg-primary border border-white/10 flex items-center justify-between gap-2 text-xs">
      <div class="min-w-0">
        <div class="font-bold text-white">${escapeHtml(money(g.amount))} <span class="text-gray-400 font-normal">code ends ${escapeHtml(g.last4)}${g.testMode ? ' • test' : ''}</span></div>
        <div class="text-[11px] text-gray-400">${escapeHtml(new Date(g.paidAt).toLocaleDateString())}${g.buyerName ? ` • from ${escapeHtml(g.buyerName)}` : ''}${g.recipientName ? ` • to ${escapeHtml(g.recipientName)}` : ''} •
          <span class="text-accent">${g.status === 'active' ? (g.balance ? `${escapeHtml(money(g.balance))} left` : 'used up') : `${STATE[g.status]}${g.claimedPhone ? ` (${escapeHtml(g.claimedPhone)})` : ''}`}</span></div>
      </div>
      ${g.status === 'active' && g.balance ? `<div class="flex gap-1 shrink-0">
        <button data-id="${escapeHtml(g.id)}" onclick="adminReplaceGiftCode(this.dataset.id)" class="px-2 py-1 rounded bg-white/10 text-gray-200 text-[10px]">New Code</button>
        <button data-id="${escapeHtml(g.id)}" onclick="adminVoidGift(this.dataset.id)" class="px-2 py-1 rounded bg-rose-500/20 text-rose-300 text-[10px]">Void</button>
      </div>` : ''}
    </div>`).join('') : '<div class="text-xs text-gray-400 py-1">No gift cards sold yet.</div>';
}

export async function adminReplaceGiftCode(id) {
  if (!confirm('Give this card a new code? The old code stops working. Check that the person bought it or was given it first.')) return;
  const r = await call(`/api/manager/gifts/${encodeURIComponent(id)}/replace-code`, 'POST');
  if (r.error) alert(r.error); else prompt('New code. It is shown only this once, so copy it now:', r.data.code);
  renderAdminGifts();
}

export async function adminVoidGift(id) {
  if (!confirm('Void this gift card? What is left on it is removed for good. Use this after you refund the buyer in Stripe.')) return;
  const r = await call(`/api/manager/gifts/${encodeURIComponent(id)}/void`, 'POST');
  alert(r.error || `${money(r.data.removed)} removed. The card no longer works.`);
  renderAdminGifts();
}
