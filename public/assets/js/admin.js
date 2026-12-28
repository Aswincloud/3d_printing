/* Dashboard behaviour.
 *
 * Every value that comes back from the API is rendered with textContent or
 * created as a DOM node — never interpolated into innerHTML. That matters more
 * here than on the public site: this page displays customer-supplied strings
 * (names, addresses, order notes) to the one person whose session can issue
 * refunds, so a stored-XSS here would be a privilege-escalation bug. */

const $ = (id) => document.getElementById(id);

const el = (tag, cls, text) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
};

const rupees = (paise) =>
  '₹' + (Math.round(Number(paise) || 0) / 100).toLocaleString('en-IN', { maximumFractionDigits: 2 });

// Always IST. The shop, the couriers and the customers are in India; a
// timestamp that silently shifted with wherever the laptop happened to be would
// make "paid at 11:40" mean two different things on two days.
const IST = 'Asia/Kolkata';
const when = (ms) => {
  if (!ms) return '—';
  const d = new Date(Number(ms));
  return d.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: IST }) +
    ' ' + d.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', timeZone: IST }) + ' IST';
};

/* ── api ───────────────────────────────────────────────────────── */
async function api(path, opts = {}) {
  const res = await fetch(path, {
    headers: { 'Content-Type': 'application/json' },
    // Never reuse a stored answer for a dashboard request. The server now sends
    // `private, no-store` on everything under /api/ except the public catalogue,
    // which stops these being cached in the first place — but that only governs
    // responses issued from now on.
    //
    // The reason this is here at all: /api/auth/me had already been cached at the
    // edge for 25 minutes with {"signedIn":false}. Deploying the header fixed new
    // responses and did nothing about the stored one, so sign-in stayed broken while
    // that entry lived. Asking for no-cache on the request side skips it immediately
    // rather than waiting for an eviction nobody controls, and it keeps a browser or
    // an intermediary from doing the same thing later.
    cache: 'no-store',
    ...opts,
  });
  // A 401 means the session lapsed or OWNER_EMAIL changed. Drop straight back
  // to the sign-in panel rather than showing half a dashboard.
  if (res.status === 401) {
    showSignin();
    throw new Error('Your session has expired. Please sign in again.');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

function flash(message, isError = false) {
  const okBox = $('adminOk');
  const errBox = $('adminError');
  okBox.hidden = true;
  errBox.hidden = true;
  const box = isError ? errBox : okBox;
  box.textContent = message;
  box.hidden = false;
  if (!isError) setTimeout(() => { box.hidden = true; }, 4000);
  box.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}

/* ── auth ──────────────────────────────────────────────────────── */
// Button text, and the ONLY thing about the pipeline this file owns. Which
// stages an order may move to, what they are called to a customer, and whether a
// refund is still possible all arrive on the order from /api/admin/orders — see
// listOrders() in src/admin.js. A missing entry falls back to "Mark <status>", so
// adding a stage server-side degrades to a working button rather than a blank one.
const STAGE_ACTION = {
  in_production: 'Start production',
  ready: 'Mark ready to ship',
  shipped: 'Mark shipped',
  delivered: 'Mark delivered',
};

const AUTH_MESSAGES = {
  denied: "That account isn't an owner of this shop.",
  state: 'Sign-in expired or was tampered with. Please try again.',
  config: 'Sign-in is not configured on this deployment yet.',
};

function showSignin() {
  $('signinPanel').hidden = false;
  $('adminMain').hidden = true;
  $('signOutBtn').hidden = true;
  $('adminWho').hidden = true;
}

async function boot() {
  // Surface ?auth=… from the OAuth redirect, then strip it so a refresh doesn't
  // re-show a stale error.
  const params = new URLSearchParams(location.search);
  const authFlag = params.get('auth');
  if (authFlag && authFlag !== 'ok') {
    const box = $('signinError');
    box.textContent = AUTH_MESSAGES[authFlag] || 'Sign-in failed. Please try again.';
    box.hidden = false;
  }
  if (authFlag) history.replaceState({}, '', location.pathname);

  let me;
  try {
    me = await api('/api/auth/me');
  } catch {
    showSignin();
    await loadProviders();
    return;
  }

  if (!me.signedIn) {
    showSignin();
    await loadProviders();
    if (!me.configured) {
      const box = $('signinError');
      box.textContent = AUTH_MESSAGES.config;
      box.hidden = false;
    }
    return;
  }

  $('signinPanel').hidden = true;
  $('adminMain').hidden = false;
  $('signOutBtn').hidden = false;
  const who = $('adminWho');
  who.textContent = me.email;
  who.hidden = false;

  await Promise.all([loadStats(), loadOrders(), loadProducts(), loadCoupons(), loadQuoteBadge(), loadReviews(), loadActivity()]);
}

// New quote requests are the one thing on this page with a person waiting on
// the other end, and they were invisible until the Quotes tab was clicked. A
// count on the tab itself, fetched at boot and refreshed whenever the list is.
async function loadQuoteBadge(counts) {
  const badge = $('quotesBadge');
  if (!badge) return;
  try {
    if (!counts) counts = (await api('/api/admin/quotes?status=new')).counts || {};
    const n = Number(counts.new || 0);
    badge.textContent = String(n);
    badge.hidden = n === 0;
    badge.setAttribute('aria-label', `${n} new quote request${n === 1 ? '' : 's'}`);
  } catch { badge.hidden = true; }
}

async function loadProviders() {
  const box = $('signinProviders');
  box.innerHTML = '';
  let list = [];
  try {
    list = (await (await fetch('/api/auth/providers')).json()).providers || [];
  } catch { /* leave empty */ }

  if (!list.length) {
    // Shouldn't happen now the broker knows this site, but if it ever returns an
    // empty list the email-code route on the main page reaches the same
    // allowlist check. There is no /login page any more — sign-in is a modal
    // there, so just send them home.
    box.appendChild(el('p', 'admin-muted',
      'OAuth sign-in is unavailable. Sign in from the main page instead.'));
    const a = el('a', 'provider-btn', 'Go to the shop');
    a.href = '/';
    box.appendChild(a);
    return;
  }
  for (const prov of list) {
    const id = String(prov.id || '');
    if (!/^[a-z]+$/.test(id)) continue;   // the id goes into a URL path
    const a = el('a', 'provider-btn', 'Continue with ' + (prov.name || id));
    a.href = '/api/auth/login/' + id;
    box.appendChild(a);
  }
}

$('signOutBtn')?.addEventListener('click', async () => {
  try { await api('/api/auth/logout', { method: 'POST' }); } catch { /* ignore */ }
  location.reload();
});

/* ── stats ─────────────────────────────────────────────────────── */
async function loadStats() {
  const row = $('statRow');
  try {
    const s = await api('/api/admin/stats');
    row.innerHTML = '';
    const card = (label, value, accent) => {
      const c = el('div', 'stat-card' + (accent ? ' accent' : ''));
      c.append(el('div', 'stat-label', label), el('div', 'stat-value', value));
      row.appendChild(c);
    };
    card('Revenue', rupees(s.revenue_paise), true);
    card('Paid orders', String(s.paid_orders));
    card('Pending', String(s.pending_orders));
    card('Listed', `${s.products_visible}/${s.products_total}`);
  } catch (e) {
    row.innerHTML = '';
    row.appendChild(el('p', 'admin-muted', e.message));
  }
}

/* ── orders ────────────────────────────────────────────────────── */
async function loadOrders() {
  const box = $('ordersList');
  const status = $('orderFilter').value;
  box.innerHTML = '';
  box.appendChild(el('p', 'admin-muted', 'Loading…'));

  let data;
  try {
    data = await api('/api/admin/orders' + (status ? `?status=${encodeURIComponent(status)}` : ''));
  } catch (e) {
    box.innerHTML = '';
    box.appendChild(el('p', 'admin-muted', e.message));
    return;
  }

  // Live counts on the filter itself — "Paid (3)" — so the dropdown says where
  // the work is before it is opened, and an empty status is visibly empty.
  const byStatus = new Map((data.counts || []).map((c) => [c.status, c.n]));
  for (const opt of $('orderFilter').options) {
    const base = opt.dataset.label || (opt.dataset.label = opt.textContent);
    const n = opt.value ? (byStatus.get(opt.value) || 0)
                        : [...byStatus.values()].reduce((a, b) => a + b, 0);
    opt.textContent = `${base} (${n})`;
  }

  box.innerHTML = '';
  if (!data.orders.length) {
    const label = $('orderFilter').selectedOptions[0]?.dataset.label || status;
    box.appendChild(el('p', 'admin-muted', status ? `No orders in "${label}".` : 'No orders yet.'));
    return;
  }
  for (const o of data.orders) box.appendChild(orderCard(o));
}

function orderCard(o) {
  const card = el('div', 'order-card');

  const top = el('div', 'order-top');
  const ref = el('div', 'order-ref');
  ref.append(document.createTextNode(o.receipt));
  const badge = el('span', 'badge badge-' + o.status, o.status_label || o.status);
  ref.appendChild(badge);
  // A sale's free gift: a packing instruction, so it sits by the receipt.
  if (o.gift) {
    const g = el('span', 'badge badge-gift', '🎁 Gift');
    g.title = 'Include ' + o.gift;
    ref.appendChild(g);
  }
  ref.appendChild(el('span', 'order-date', when(o.created_at)));
  top.append(ref, el('div', 'order-amount', rupees(o.total_paise)));
  card.appendChild(top);

  const items = el('ul', 'order-items');
  for (const it of o.items || []) {
    const li = el('li');
    const label = el('span', null, `${it.name} × ${it.qty}`);
    // The whole point of the feature lands here. An order for a personalised
    // item is not actionable without this line, so it is rendered with the item
    // rather than tucked into the order notes.
    if (String(it.personalisation || '').trim()) {
      label.appendChild(el('div', 'oi-pz', it.personalisation));
    }
    // A custom keychain: its print-ready Bambu Studio file, built HERE in the
    // browser from the order's inputs (public/assets/js/kc-build.js) — the
    // Worker's free plan cannot spend the CPU. Over 24 keychains → several files.
    if (it.has_print) {
      const b = el('button', 'oi-print', 'Download .3mf for Bambu Studio');
      b.type = 'button';
      b.addEventListener('click', () => downloadPrint(o.id, it.pos, b));
      label.appendChild(b);
    }
    li.append(label, el('strong', null, rupees(it.price_paise * it.qty)));
    items.appendChild(li);
  }
  card.appendChild(items);

  const grid = el('dl', 'order-grid');
  // Wrap each pair so the grid keeps a label with its own value — see the
  // .order-pair note in admin.css.
  const pair = (label, value) => {
    if (!value) return;
    const cell = el('div', 'order-pair');
    cell.append(el('dt', null, label), el('dd', null, value));
    grid.appendChild(cell);
  };
  pair('Customer', o.cust_name);
  pair('Email', o.cust_email);
  pair('Phone', o.cust_phone);
  // Only shown for the legacy value: pickup is no longer offered, so on every new
  // order this row would just say "Ship" on every line. Still rendered when an old
  // row has it, rather than hiding information that is actually in the database.
  if (o.delivery === 'pickup') pair('Delivery', 'Local pickup (legacy)');
  if (o.delivery !== 'pickup') {
    pair('Address', [o.addr_line, o.addr_city, o.addr_state, o.addr_pin].filter(Boolean).join(', '));
  }
  // A discounted order otherwise showed only a smaller total with no explanation
  // of why — the coupon columns were being stored but never surfaced here.
  if (o.discount_paise > 0) pair('Promo', `${o.coupon_code || ''} −${rupees(o.discount_paise)}`);
  pair('Shipping', rupees(o.shipping_paise));
  pair('Payment id', o.rzp_payment_id);
  pair('Paid at', o.paid_at ? when(o.paid_at) : null);
  pair('Production at', o.production_at ? when(o.production_at) : null);
  pair('Ready at', o.ready_at ? when(o.ready_at) : null);
  pair('Shipped at', o.shipped_at ? when(o.shipped_at) : null);
  pair('Delivered at', o.delivered_at ? when(o.delivered_at) : null);
  // Shown here because this is where you look when a customer asks "where is my
  // parcel?" a week later — the email that carried it was sent once.
  pair('Free gift', o.gift ? 'Include ' + o.gift : null);
  pair('Courier', o.courier);
  pair('Tracking', o.tracking_id);
  pair('Notes', o.notes);
  card.appendChild(grid);

  const actions = el('div', 'order-actions');

  // Where the inline forms below open, under the buttons, inside the card.
  const drawer = el('div', 'order-drawer');
  drawer.hidden = true;
  const openDrawer = (node) => { drawer.innerHTML = ''; drawer.appendChild(node); drawer.hidden = false; };
  const closeDrawer = () => { drawer.innerHTML = ''; drawer.hidden = true; };

  // One button per stage this order may legally move to. Mirrors
  // ALLOWED_TRANSITIONS in src/admin.js, which re-checks and is the authority —
  // a button that should not be here earns a 409, not a bad write.
  //
  // Forward skips are offered on purpose: something already on the shelf goes
  // paid -> shipped in one click, exactly as before these stages existed.
  // 'cancelled' is reachable from most stages but has its own button below, with
  // a confirmation — it is not a step forward and should not sit among them.
  for (const next of (o.next_stages || []).filter((x) => x !== 'cancelled')) {
    const label = STAGE_ACTION[next] || `Mark ${next}`;
    if (next === 'shipped') {
      // An inline form rather than two prompt() dialogs. The prompts could not
      // be corrected once dismissed, had no field labels, and on a phone the
      // second one appeared with no context. Both fields stay optional: a print
      // handed to a local courier with no tracking number is still shipped.
      actions.appendChild(actionBtn(label, 'admin-btn', async () => {
        openDrawer(shipForm(o, {
          courier: o.courier || '', tracking: o.tracking_id || '',
          submitLabel: `Ship & email ${o.cust_email}`,
          onCancel: closeDrawer,
          onSubmit: async (fields) => {
            const out = await api(`/api/admin/orders/${o.id}`, {
              method: 'PATCH', body: JSON.stringify({ status: 'shipped', ...fields }),
            });
            flash(`${o.receipt} → Shipped` + (out.emailed ? ` — ${o.cust_email} notified.` : '.'));
            await Promise.all([loadOrders(), loadStats()]);
          },
        }));
      }));
      continue;
    }

    actions.appendChild(actionBtn(label, 'admin-btn', async () => {
      const out = await api(`/api/admin/orders/${o.id}`, {
        method: 'PATCH', body: JSON.stringify({ status: next }),
      });
      // `emailed` comes back false for 'ready', which sends nothing on purpose —
      // so the toast says what happened rather than claiming a mail went out.
      flash(`${o.receipt} → ${STAGE_ACTION[next] || next}` +
        (out.emailed ? ` — ${o.cust_email} notified.` : '.'));
      await Promise.all([loadOrders(), loadStats()]);
    }));
  }

  // Ship together: this customer has other orders still to ship. One parcel, one
  // tracking number, one email and one WhatsApp. The server re-checks every rule
  // (same customer, shippable, tracking present) — this only offers the button.
  const group = Array.isArray(o.ship_together) ? o.ship_together : [];
  if (group.length >= 2) {
    actions.appendChild(actionBtn(`Ship together (${group.length})`, 'admin-btn', async () => {
      openDrawer(shipTogetherForm(o, group, {
        onCancel: closeDrawer,
        onDone: async (out) => {
          flash(`Shipped together: ${out.shipped.join(', ')}` + (out.emailed ? ` — ${o.cust_email} notified once.` : '.'));
          await Promise.all([loadOrders(), loadStats()]);
        },
      }));
    }));
  }

  // A shipped or delivered order can have its courier and tracking corrected —
  // a typo'd tracking number used to be permanent, because the only way to set
  // one was the transition to shipped, which happens once. PATCH without a
  // status change stores the fields and stamps no new time (see updateOrder).
  if (o.status === 'shipped' || o.status === 'delivered') {
    actions.appendChild(actionBtn(o.tracking_id ? 'Edit tracking' : 'Add tracking', 'admin-btn-ghost', async () => {
      openDrawer(shipForm(o, {
        courier: o.courier || '', tracking: o.tracking_id || '',
        submitLabel: 'Save',
        onCancel: closeDrawer,
        onSubmit: async (fields) => {
          await api(`/api/admin/orders/${o.id}`, { method: 'PATCH', body: JSON.stringify(fields) });
          flash(`${o.receipt} — tracking updated.`);
          await loadOrders();
        },
      }));
    }));
  }

  if (o.can_refund) {
    actions.appendChild(actionBtn('Refund', 'admin-btn admin-btn-danger', async () => {
      // Real money leaves the account, so require a typed confirmation rather
      // than a single click.
      const typed = prompt(
        `Refund ${o.receipt}?\n\nLeave blank for the full ${rupees(o.total_paise)}, ` +
        `or enter a smaller rupee amount for a partial refund.\n\nType REFUND to confirm:`
      );
      if (typed === null) return;
      const entry = parseRefundEntry(typed);
      if (entry.error) { flash(entry.error, true); return; }
      const body = entry.amount_paise === null ? {} : { amount_paise: entry.amount_paise };
      const out = await api(`/api/admin/orders/${o.id}/refund`, {
        method: 'POST', body: JSON.stringify(body),
      });
      flash(`Refunded ${rupees(out.amount_paise)}${out.partial ? ' (partial)' : ''} — ${out.refund_id || 'no id'}.`);
      await Promise.all([loadOrders(), loadStats()]);
    }));
  }

  // An unpaid order: send the customer a WhatsApp with their Complete-payment
  // link. Pressed by you, never sent automatically.
  if (o.status === 'pending' && o.cust_phone) {
    const sent = o.pay_reminder_at ? ` (sent ${new Date(o.pay_reminder_at).toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata' })})` : '';
    actions.appendChild(actionBtn('Send payment reminder' + sent, 'admin-btn', async () => {
      if (o.pay_reminder_at && !confirm(`A reminder was already sent${sent}. Send another?`)) return;
      if (!o.pay_reminder_at && !confirm(`Send ${o.cust_name} a WhatsApp reminder with a link to pay ${o.receipt}?`)) return;
      try {
        const r = await api(`/api/admin/orders/${o.id}/remind`, { method: 'POST', body: '{}' });
        flash(`Reminder sent to ${o.cust_name}. Link: ${r.link}`);
        await loadOrders();
      } catch (e) { flash(e.message, true); }
    }));
  }

  if (['pending', 'paid', 'in_production', 'ready', 'failed'].includes(o.status)) {
    actions.appendChild(actionBtn('Cancel', 'admin-btn-ghost', async () => {
      if (!confirm(`Cancel ${o.receipt}? This does not refund any money.`)) return;
      await api(`/api/admin/orders/${o.id}`, {
        method: 'PATCH', body: JSON.stringify({ status: 'cancelled' }),
      });
      flash(`${o.receipt} cancelled.`);
      await Promise.all([loadOrders(), loadStats()]);
    }));
  }

  if (actions.children.length) card.appendChild(actions);
  card.appendChild(drawer);
  return card;
}

// Courier + tracking, as labelled fields. Shared by "Mark shipped" (where it
// also fires the transition and the email) and "Edit tracking" (where it only
// saves the two columns).
// The couriers ShipTrack knows, by display name. These are what the shipped
// WhatsApp's Track button can open; anything else still ships and is named,
// but the button lands on ShipTrack's unknown-carrier page. DTDC's button opens
// DTDC's own tracking page (via ShipTrack's /track/dtdc/), with no live status.
// Kept in step with CARRIERS in the invoicer's src/shipment.js — names, no ids.
const SHIPTRACK_CARRIERS = ['Blue Dart', 'Delhivery', 'DTDC', 'Shiprocket', 'ST Courier', 'The Professional Couriers'];

// A stored courier string → the list entry it means, or "" if it is not in the
// list. Letters only, so "bluedart", "Blue-Dart" and "BLUE DART" all match,
// and "TPC" reaches The Professional Couriers.
function matchCarrier(text) {
  const key = String(text || '').toLowerCase().replace(/[^a-z]/g, '');
  if (!key) return '';
  if (key === 'tpc') return 'The Professional Couriers';
  return SHIPTRACK_CARRIERS.find((c) => c.toLowerCase().replace(/[^a-z]/g, '') === key) || '';
}

// The orders to put in one parcel (all ticked), whose address it went to, then
// the usual courier + tracking fields. Tracking is required here: one shared
// number is the whole point, and the server refuses without it.
function shipTogetherForm(o, group, { onCancel, onDone }) {
  const wrap = el('div', 'ship-together');
  wrap.appendChild(el('p', 'admin-muted', `${o.cust_name || 'This customer'} has ${group.length} orders to ship. Untick any that aren't in this parcel.`));
  const list = el('div', 'st-list');
  const picks = new Map();
  const radios = [];
  for (const g of group) {
    const row = el('div', 'st-row');
    const cb = document.createElement('input');
    // Per card: two cards of one group can have their forms open at once, and a
    // shared id would make one form's labels tick the other form's boxes.
    cb.type = 'checkbox'; cb.checked = true; cb.id = `st-${o.id}-${g.id}`;
    const lab = el('label', 'st-label');
    lab.htmlFor = cb.id;
    lab.append(el('strong', null, g.receipt), document.createTextNode(` · ${rupees(g.total_paise)} · ${g.status}`));
    const addr = el('span', 'st-addr', (g.addr_line || '—') + (g.addr_pin ? ' · ' + g.addr_pin : ''));
    const rb = document.createElement('input');
    rb.type = 'radio'; rb.name = 'st-shipto-' + o.id; rb.value = g.id; rb.checked = g.id === o.id;
    rb.setAttribute('aria-label', `Parcel went to ${g.receipt}'s address`);
    const rlab = el('label', 'st-shipto');
    rlab.append(rb, document.createTextNode(' ship to this address'));
    cb.addEventListener('change', () => { rb.disabled = !cb.checked; if (!cb.checked && rb.checked) { const alt = radios.find((r) => !r.disabled); if (alt) alt.checked = true; } });
    picks.set(g.id, cb); radios.push(rb);
    row.append(cb, lab, addr, rlab);
    list.appendChild(row);
  }
  wrap.appendChild(list);
  wrap.appendChild(shipForm(o, {
    courier: '', tracking: '',
    trackingRequired: true,
    submitLabel: 'Ship together & notify once',
    onCancel,
    onSubmit: async (fields) => {
      const ids = [...picks].filter(([, cb]) => cb.checked).map(([id]) => id);
      if (ids.length < 2) throw new Error('Pick at least two orders, or use Mark shipped for one.');
      if (!fields.tracking_id) throw new Error('Enter the tracking number for the parcel.');
      const shipTo = radios.find((r) => r.checked && !r.disabled)?.value;
      const out = await api('/api/admin/orders/ship-together', {
        method: 'POST', body: JSON.stringify({ ids, ship_to: shipTo, ...fields }),
      });
      await onDone(out);
    },
  }));
  return wrap;
}

function shipForm(o, { courier, tracking, submitLabel, onSubmit, onCancel, trackingRequired = false }) {
  const form = el('form', 'ship-form');
  form.setAttribute('aria-label', `Courier and tracking for ${o.receipt}`);

  const field = (id, label, value, placeholder, maxLength) => {
    const wrap = el('label', 'ship-field');
    wrap.htmlFor = id;
    wrap.appendChild(el('span', null, label));
    const input = document.createElement('input');
    input.type = 'text';
    input.id = id;
    input.value = value;
    input.placeholder = placeholder;
    input.maxLength = maxLength;
    input.autocomplete = 'off';
    input.className = 'ship-input';
    wrap.appendChild(input);
    return [wrap, input];
  };
  // Courier: a dropdown of the carriers ShipTrack can track, plus "Other…" for
  // anything else. The SELECT submits the carrier's display name ("Blue Dart"),
  // not an id — every surface downstream reads the stored text as-is (the shipped
  // email, My Orders, the chat bot's answer), and both trackingUrlFor() here and
  // Invoicer's shopCourier() match on letters, so the name resolves everywhere an
  // id would and reads properly where an id would not. "Other…" reveals the free
  // text box, so a local courier can still be recorded by name.
  const cWrap = el('label', 'ship-field');
  cWrap.htmlFor = `courier-${o.id}`;
  cWrap.appendChild(el('span', null, 'Courier (optional)'));
  const cSel = document.createElement('select');
  cSel.id = `courier-${o.id}`;
  cSel.className = 'ship-input ship-select';
  const OTHER = '__other__';
  for (const [value, label] of [['', 'None'], ...SHIPTRACK_CARRIERS.map((c) => [c, c]), [OTHER, 'Other…']]) {
    const opt = document.createElement('option');
    opt.value = value; opt.textContent = label;
    cSel.appendChild(opt);
  }
  // The free-text box, shown only for "Other…". Its own aria-label so it is still
  // named when revealed; the visible label points at the select.
  const cIn = document.createElement('input');
  cIn.type = 'text';
  cIn.className = 'ship-input';
  cIn.placeholder = 'Courier name, e.g. DTDC, India Post';
  cIn.maxLength = 60;
  cIn.autocomplete = 'off';
  cIn.setAttribute('aria-label', 'Courier name');
  // Pre-select from what the order already has: a listed carrier selects itself
  // (matched on letters, so "bluedart" or "BLUE DART" from an older row still
  // lands on Blue Dart); anything else opens "Other…" with the text in the box.
  const known = matchCarrier(courier);
  if (known) cSel.value = known;
  else if (courier) { cSel.value = OTHER; cIn.value = courier; }
  cIn.hidden = cSel.value !== OTHER;
  cSel.addEventListener('change', () => {
    cIn.hidden = cSel.value !== OTHER;
    if (!cIn.hidden) setTimeout(() => cIn.focus(), 0);
  });
  cWrap.append(cSel, cIn);
  // What the form submits: the carrier's name, the typed text for Other, or "".
  const courierValue = () => cSel.value === OTHER ? cIn.value.trim() : cSel.value;
  const [tWrap, tIn] = field(`tracking-${o.id}`, trackingRequired ? 'Tracking number' : 'Tracking number (optional)', tracking, 'e.g. EK123456789IN', 80);
  if (trackingRequired) tIn.required = true;

  const row = el('div', 'ship-row');
  const submit = el('button', 'admin-btn', submitLabel);
  submit.type = 'submit';
  // "Close", not "Cancel": the order card's own Cancel button (which cancels
  // the ORDER) sits a few pixels above this one.
  const cancel = el('button', 'admin-btn-ghost', 'Close');
  cancel.type = 'button';
  cancel.addEventListener('click', onCancel);
  row.append(submit, cancel);

  form.append(cWrap, tWrap, row);
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    submit.disabled = true;
    const original = submit.textContent;
    submit.textContent = 'Working…';
    try {
      await onSubmit({ courier: courierValue(), tracking_id: tIn.value.trim() });
    } catch (err) {
      flash(err.message, true);
      submit.disabled = false;
      submit.textContent = original;
    }
  });
  // Focus the first field once it is in the DOM.
  setTimeout(() => cSel.focus(), 0);
  return form;
}

// Disables the button while its request is in flight, so a double-click can't
// fire two refunds.
function actionBtn(label, cls, fn) {
  const b = el('button', cls, label);
  b.type = 'button';
  b.addEventListener('click', async () => {
    b.disabled = true;
    const original = b.textContent;
    b.textContent = 'Working…';
    try {
      await fn();
    } catch (e) {
      flash(e.message, true);
    } finally {
      b.disabled = false;
      b.textContent = original;
    }
  });
  return b;
}

$('orderFilter')?.addEventListener('change', loadOrders);

/* ── products ──────────────────────────────────────────────────── */
// ── listing a photo that has been pushed but not priced ───────────
//
// Photos live in the repo (public/assets/images/) and deploy with the site. The
// dashboard learns what exists from assets/images.json, generated by
// `npm run images` — a Worker cannot list a directory, so without that manifest
// there is no way to know a new photo arrived.
//
// This section turns "I pushed a photo" into "type a price, click List it".
const CATEGORIES = ['figurine', 'decor', 'functional', 'set'];

// Counts the loads, so when two overlap only the newest one draws.
let unlistedLoad = 0;

async function loadUnlisted() {
  const box = $('unlistedList');
  if (!box) return;
  const load = ++unlistedLoad;
  box.innerHTML = '';

  // Fetched WITHOUT api(), which force-signs-out on a 401.
  //
  // This panel is a convenience, not the dashboard. Routing its failures through
  // api() means a hiccup on this one endpoint tears down the whole screen —
  // caught when two existing browser suites, which stub /api/admin/products but
  // not this route, went from passing to a blank page.
  //
  // The catalogue below is what matters; if this panel cannot load, it stays
  // hidden and everything else works.
  let data;
  try {
    const res = await fetch('/api/admin/products/unlisted', {
      headers: { 'Content-Type': 'application/json' },
    });
    if (!res.ok) {
      if (load !== unlistedLoad) return;
      const wrap = $('unlistedPanel');
      if (wrap) wrap.hidden = true;
      return;
    }
    data = await res.json();
  } catch {
    if (load !== unlistedLoad) return;
    const wrap = $('unlistedPanel');
    if (wrap) wrap.hidden = true;
    return;
  }

  if (load !== unlistedLoad) return;
  renderExtras(data.extras || []);

  const head = $('unlistedHead');
  const wrap = $('unlistedPanel');

  if (data.manifest_missing) {
    if (wrap) wrap.hidden = false;
    if (head) head.textContent = 'Photo list unavailable';
    box.appendChild(el('p', 'admin-muted', data.error));
    return;
  }

  const list = data.images || [];
  if (!list.length) {
    // Hidden rather than showing an empty box: the normal state is nothing to
    // list, and a permanent empty panel is noise.
    if (wrap) wrap.hidden = true;
    return;
  }

  if (wrap) wrap.hidden = false;
  if (head) head.textContent = `Not yet listed (${list.length})`;

  // Drop selections for photos that are no longer unlisted — otherwise listing
  // three and then hiding "the selection" would act on rows that are already
  // products.
  const present = new Set(list.map((i) => i.file));
  for (const f of [...ulSelected]) if (!present.has(f)) ulSelected.delete(f);

  // Rebuilt from scratch on every render, so a stale entry can never point at a
  // detached input — which would submit a price the admin can no longer see.
  ulRows.length = 0;
  for (const img of list) box.appendChild(unlistedRow(img));
  refreshUlBar();
}

// Photos marked as extras, each with a way back. The rows are built when the list is
// opened: it stays shut nearly always and can hold hundreds of thumbnails.
let extraPhotos = [];

function renderExtras(list) {
  extraPhotos = list;
  const panel = $('extrasPanel');
  if (!panel) return;
  panel.hidden = !list.length;
  $('extrasHead').textContent = `Extra photos (${list.length})`;
  fillExtras();
}

function fillExtras() {
  const box = $('extrasList');
  box.innerHTML = '';
  if (!$('extrasPanel').open) return;
  for (const img of extraPhotos) {
    const row = el('div', 'extras-row');
    const thumb = document.createElement('img');
    thumb.src = '/' + img.path;
    thumb.alt = '';
    thumb.loading = 'lazy';
    const undo = actionBtn('Not an extra', 'admin-btn-ghost', async () => {
      await api('/api/admin/products/extras', {
        method: 'POST',
        body: JSON.stringify({ images: [img.file], extra: false }),
      });
      flash(`${img.file} is back under “Not yet listed”.`);
      await loadUnlisted();
    });
    undo.setAttribute('aria-label', `${img.file} is not an extra`);
    row.append(thumb, el('code', 'ul-file', img.file), undo);
    box.appendChild(row);
  }
}

$('extrasPanel')?.addEventListener('toggle', fillExtras);

// ── batch selection ───────────────────────────────────────────────
//
// Every rendered row registers a reader here so one handler can collect the whole
// panel without querying the DOM for inputs it did not create.
const ulRows = [];

// Rows with a usable price, in render order. This is the set "List priced photos"
// acts on: a blank price is how the admin says "not this one", so it is a skip
// rather than an error.
function ulPricedRows() {
  return ulRows.filter((r) => {
    const paise = toPaise(r.priceValue());
    return paise !== null && paise >= 100;
  });
}

function refreshUlBar() {
  const bar = $('ulBulkBar');
  const count = $('ulBulkCount');
  const all = $('ulSelectAll');
  if (!bar) return;

  const n = ulSelected.size;
  const priced = ulPricedRows().length;

  // Visible when there is anything to do. The two actions are independent now:
  // listing is driven by which rows have prices, hiding by what is ticked, so a bar
  // shown only on selection would hide the List button exactly when it is usable.
  bar.hidden = n === 0 && priced === 0;

  if (count) {
    const parts = [];
    if (priced) parts.push(`${priced} priced`);
    if (n) parts.push(`${n} selected`);
    count.textContent = parts.join(' · ');
  }

  const listBtn = $('ulListPriced');
  if (listBtn) {
    listBtn.disabled = priced === 0;
    listBtn.textContent = priced === 0
      ? 'List priced photos'
      : `List ${priced} priced photo${priced === 1 ? '' : 's'}`;
  }

  const hide = $('ulBulkHide');
  if (hide) {
    hide.disabled = n === 0;
    hide.textContent = n > 1 ? `Hide ${n}` : 'Hide selected';
  }

  const extra = $('ulBulkExtra');
  if (extra) {
    extra.disabled = n === 0;
    extra.textContent = n > 1 ? `Mark ${n} as extras` : 'Mark as extra';
  }

  // Reflect partial selection, so the header checkbox is never a lie.
  if (all) {
    const total = document.querySelectorAll('.unlisted-row').length;
    all.checked = total > 0 && n === total;
    all.indeterminate = n > 0 && n < total;
  }
}

function clearUlSelection() {
  ulSelected.clear();
  for (const cb of document.querySelectorAll('.ul-pick')) cb.checked = false;
  for (const r of document.querySelectorAll('.unlisted-row')) r.classList.remove('is-picked');
  const err = $('ulBulkError');
  if (err) err.hidden = true;
  refreshUlBar();
}

$('ulSelectAll')?.addEventListener('change', (e) => {
  const rows = [...document.querySelectorAll('.unlisted-row')];

  // From a PARTIAL selection, this must select everything.
  //
  // A checkbox showing indeterminate is visually neither on nor off, and
  // browsers resolve a click on it to checked = false — so reading e.target
  // .checked would make "Select all" behave as "select none" whenever some rows
  // were already ticked. Decide from the selection instead: anything less than
  // all means select all.
  const on = ulSelected.size < rows.length;
  e.target.checked = on;
  e.target.indeterminate = false;

  ulSelected.clear();
  for (const row of rows) {
    const cb = row.querySelector('.ul-pick');
    if (cb) cb.checked = on;
    row.classList.toggle('is-picked', on);
    if (on && row.dataset.file) ulSelected.add(row.dataset.file);
  }
  refreshUlBar();
});

$('ulBulkClear')?.addEventListener('click', clearUlSelection);

async function runUlBatch(path, payload, btn, describe) {
  const err = $('ulBulkError');
  if (err) err.hidden = true;
  const label = btn.textContent;
  btn.disabled = true;
  btn.textContent = 'Working…';
  try {
    const out = await api(path, { method: 'POST', body: JSON.stringify(payload) });
    clearUlSelection();
    flash(describe(out));
    // loadProducts() refreshes the unlisted panel itself, so awaiting BOTH ran
    // loadUnlisted() twice concurrently: each cleared the list, then each
    // appended to it, leaving every row rendered twice. Found by a test counting
    // 8 checkboxes for 4 photos — which then made "select all" look broken.
    await loadProducts();
  } catch (e) {
    // Server errors from the batch path name the offending FILE — "Enter a price in
    // rupees for x.jpg", "x.jpg is already a product". Put the message on that row
    // when it can be matched, because in a panel of twenty a message at the bottom
    // of the bar means scrolling and guessing.
    const hit = ulRows.find((r) => e.message && e.message.includes(r.file));
    if (hit) hit.showError(e.message);
    if (err) { err.textContent = e.message; err.hidden = false; }
  } finally {
    btn.disabled = false;
    btn.textContent = label;
    refreshUlBar();   // the label above is from before the batch
  }
}

// One click, every row that has a price, each at its own.
$('ulListPriced')?.addEventListener('click', (e) => {
  const err = $('ulBulkError');
  const rows = ulPricedRows();
  if (!rows.length) {
    // The button is disabled in this state, so this is only reachable by a stray
    // programmatic click — but silently posting an empty batch would be worse.
    if (err) { err.textContent = 'Enter a price on at least one photo first.'; err.hidden = false; }
    return;
  }

  const items = rows.map((r) => r.read());
  runUlBatch('/api/admin/products/batch', { items }, e.target, (out) => {
    const total = items.reduce((sum, it) => sum + it.price_paise, 0);
    return `${out.created} photo${out.created === 1 ? '' : 's'} listed — ${rupees(total)} of stock.`;
  });
});

$('ulBulkHide')?.addEventListener('click', (e) => {
  const n = ulSelected.size;
  // Confirmed because it writes rows, and undoing a 15-photo mistake means
  // finding and un-hiding each one in the products list below.
  if (!confirm(`Hide ${n} photo${n === 1 ? '' : 's'} from the shop?\n\nThe files stay in the repo — you can show them again from the products list.`)) return;
  runUlBatch('/api/admin/products/hide', { images: [...ulSelected] }, e.target,
    (out) => `${out.hidden} photo${out.hidden === 1 ? '' : 's'} hidden from the shop.`);
});

// Not confirmed, unlike Hide: nothing is written to the catalogue, and "Extra photos"
// below the panel puts any of them back with one click.
$('ulBulkExtra')?.addEventListener('click', (e) => {
  runUlBatch('/api/admin/products/extras', { images: [...ulSelected], extra: true }, e.target,
    (out) => `${out.count} photo${out.count === 1 ? '' : 's'} marked as extra.`);
});

// Which unlisted photos are ticked. Keyed on filename, which is what both batch
// endpoints take — so nothing has to be translated at submit time.
const ulSelected = new Set();

function unlistedRow(img) {
  const row = el('div', 'unlisted-row');
  row.dataset.file = img.file;

  const pick = document.createElement('input');
  pick.type = 'checkbox';
  pick.className = 'ul-pick';
  pick.checked = ulSelected.has(img.file);
  pick.setAttribute('aria-label', 'Select ' + img.file);
  pick.addEventListener('change', () => {
    if (pick.checked) ulSelected.add(img.file);
    else ulSelected.delete(img.file);
    row.classList.toggle('is-picked', pick.checked);
    refreshUlBar();
  });
  row.classList.toggle('is-picked', pick.checked);
  row.appendChild(pick);

  const thumb = document.createElement('img');
  thumb.className = 'pr-thumb';
  thumb.src = '/' + img.path;
  thumb.alt = '';
  thumb.loading = 'lazy';
  row.appendChild(thumb);

  const form = el('div', 'ul-form');

  const field = (label, node) => {
    const w = el('label', 'ul-field');
    w.appendChild(el('span', 'ul-label', label));
    w.appendChild(node);
    return w;
  };

  const name = document.createElement('input');
  name.type = 'text';
  name.className = 'ul-input';
  // Guessed from the filename. A camera-default name yields nothing, and an
  // empty box is more honest than a made-up word.
  name.value = img.suggested_name || '';
  name.placeholder = 'Product name';
  name.setAttribute('aria-label', 'Name for ' + img.file);

  const priceWrap = el('div', 'price-input');
  priceWrap.appendChild(el('span', null, '₹'));
  const price = document.createElement('input');
  price.type = 'text';
  price.inputMode = 'decimal';
  // "skip", not "349". A numeric placeholder is fine when a price is mandatory, but
  // blank now MEANS "do not list this one" — and a greyed 349 in every empty box
  // reads as four priced rows above a button offering to list three. The placeholder
  // states the behaviour instead of demonstrating the format.
  price.placeholder = 'skip';
  price.setAttribute('aria-label', 'Price for ' + img.file);
  // Typing a price is what puts a row into the batch, so the button's count has to
  // follow the keystrokes. Without this the label would only be right after a
  // re-render, and "List 2" over three filled rows is the kind of wrong that gets
  // trusted.
  const markPriced = () => {
    const paise = toPaise(price.value);
    row.classList.toggle('is-priced', paise !== null && paise >= 100);
  };
  price.addEventListener('input', () => { markPriced(); refreshUlBar(); });
  priceWrap.appendChild(price);

  const cat = document.createElement('select');
  cat.className = 'ul-input';
  cat.setAttribute('aria-label', 'Category for ' + img.file);
  for (const c of CATEGORIES) {
    const o = document.createElement('option');
    o.value = c;
    o.textContent = c;
    cat.appendChild(o);
  }

  const desc = document.createElement('input');
  desc.type = 'text';
  desc.className = 'ul-input';
  desc.placeholder = 'Short description (optional)';
  desc.setAttribute('aria-label', 'Description for ' + img.file);

  form.append(
    field('Name', name),
    field('Price', priceWrap),
    field('Category', cat),
    field('Description', desc),
  );

  const err = el('p', 'ul-error');

  // Register this row so "List priced photos" can read it. Closures over the actual
  // inputs, not a DOM query — the values submitted are then necessarily the ones on
  // screen in this row, and there is no selector to drift out of sync with the markup.
  ulRows.push({
    file: img.file,
    priceValue: () => price.value,
    showError: (msg) => { err.textContent = msg; err.hidden = false; },
    read: () => ({
      file: img.file,
      name: name.value.trim(),
      price_paise: toPaise(price.value),
      category: cat.value,
      description: desc.value.trim(),
    }),
  });
  err.hidden = true;

  const listBtn = actionBtn('List it', 'admin-btn', async () => {
    err.hidden = true;
    const paise = toPaise(price.value);
    // Price is the one field with no safe default — it is what a customer pays.
    if (!name.value.trim() || name.value.trim().length < 2) {
      err.textContent = 'Give it a name first.';
      err.hidden = false;
      name.focus();
      return;
    }
    if (paise === null || paise < 100) {
      err.textContent = 'Enter a price in rupees, e.g. 349.';
      err.hidden = false;
      price.focus();
      return;
    }

    try {
      await api('/api/admin/products', {
        method: 'POST',
        body: JSON.stringify({
          name: name.value.trim(),
          price_paise: paise,
          image: img.path,
          category: cat.value,
          description: desc.value.trim(),
          visible: true,
        }),
      });
    } catch (e) {
      err.textContent = e.message;
      err.hidden = false;
      return;
    }

    flash(`"${name.value.trim()}" is live in the shop.`);
    // loadProducts() refreshes the unlisted panel too — see the note in
    // runUlBatch(). Calling both duplicates every row.
    await loadProducts();
  });

  const meta = el('div', 'ul-meta');
  meta.appendChild(el('code', 'ul-file', img.file));
  meta.appendChild(el('span', 'admin-muted', ` · ${Math.round(img.bytes / 1024)} KB`));

  const right = el('div', 'ul-actions');
  right.append(listBtn);

  row.append(form, right);
  row.appendChild(meta);
  row.appendChild(err);
  return row;
}

/* The catalogue as the server last gave it to us. Held so the search box can
   re-render from memory: /api/admin/products returns every row in one response,
   so filtering is a local operation and a round trip would only add latency. */
let allProducts = [];

async function loadProducts() {
  loadUnlisted();   // independent of the catalogue list; no need to await

  const box = $('productsList');
  box.innerHTML = '';
  box.appendChild(el('p', 'admin-muted', 'Loading…'));

  let data;
  try {
    data = await api('/api/admin/products');
  } catch (e) {
    box.innerHTML = '';
    box.appendChild(el('p', 'admin-muted', e.message));
    return;
  }

  allProducts = data.products;
  // The coupon form's product picker draws from this list.
  mountCouponCreatePicker();
  couponCreatePicker?.render();
  renderProducts();
}

/* Multi-word, all terms in any order, across every field worth searching by.
   Matches the storefront's semantics so "search" means the same thing in both
   places — and the description is included deliberately: it is now editable
   here, and finding the rows that have none is one of the reasons to look. */
function matchesQuery(p, terms) {
  if (!terms.length) return true;
  const hay = [p.name, p.slug, p.description, p.category, p.personalise_label]
    .filter(Boolean).join(' ').toLowerCase();
  return terms.every((t) => hay.includes(t));
}

function renderProducts() {
  const box = $('productsList');
  const q = ($('productSearch')?.value || '').trim().toLowerCase();
  const terms = q ? q.split(/\s+/) : [];
  const shown = allProducts.filter((p) => matchesQuery(p, terms));

  box.innerHTML = '';
  if (!allProducts.length) {
    box.appendChild(el('p', 'admin-muted', 'No products.'));
  } else if (!shown.length) {
    // Naming the term beats a bare "no results": most misses here are a typo or
    // a slug that reads differently from the name.
    box.appendChild(el('p', 'admin-muted', `Nothing matches “${q}”.`));
  } else {
    for (const p of shown) box.appendChild(productRow(p));
  }

  // A re-render builds new row elements, so any still-pending edit loses its
  // marker while pendingEdits still holds it — the bar would then claim unsaved
  // changes with nothing highlighted. Re-apply, and drop entries whose product
  // has since disappeared from the catalogue entirely. Note the test is against
  // allProducts, NOT the filtered list: a row scrolled out of view by a search
  // still has unsaved edits and must keep them.
  const live = new Set(allProducts.map((p) => p.id));
  for (const id of [...pendingEdits.keys()]) {
    if (!live.has(id)) { pendingEdits.delete(id); continue; }
    const row = [...box.querySelectorAll('.product-row')]
      .find((r) => r.dataset.productId === id);
    row?.classList.add('dirty-row');
  }

  const clear = $('productSearchClear');
  if (clear) clear.hidden = !q;
  const count = $('productSearchCount');
  if (count) {
    count.textContent = !q ? `${allProducts.length} products`
      : `${shown.length} of ${allProducts.length}`;
  }
  refreshBulkBar();
}

/* Filtering is instant on a list this size, so there is no debounce: the cost of
   a keystroke is rebuilding ~30 rows, and a delay would only make it feel slower
   than it is. */
$('productSearch')?.addEventListener('input', renderProducts);
$('productSearchClear')?.addEventListener('click', () => {
  const input = $('productSearch');
  if (!input) return;
  input.value = '';
  renderProducts();
  input.focus();
});
// Escape clears the box rather than the browser's own search-field behaviour,
// which varies and sometimes does nothing.
$('productSearch')?.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' || !e.currentTarget.value) return;
  e.preventDefault();
  e.currentTarget.value = '';
  renderProducts();
});

/* Rows with unsaved edits. Keyed by product id so re-rendering the list can't
   duplicate an entry, and so the bulk save sends each product once. */
const pendingEdits = new Map();

function refreshBulkBar() {
  const bar = $('bulkBar');
  const count = $('bulkCount');
  if (!bar) return;
  const n = pendingEdits.size;
  bar.hidden = n === 0;
  if (count) {
    count.textContent = n === 1 ? '1 unsaved change' : `${n} unsaved changes`;
  }

  // How many of those edits belong to rows the current search is hiding. Saving
  // writes all of them, so the bar has to say so — otherwise the honest reading
  // of "3 unsaved changes" above a single highlighted row is that two were lost.
  const note = $('bulkHiddenNote');
  if (!note) return;
  const visible = new Set(
    [...document.querySelectorAll('#productsList .product-row')].map((r) => r.dataset.productId),
  );
  const offscreen = [...pendingEdits.keys()].filter((id) => !visible.has(id)).length;
  note.hidden = offscreen === 0;
  note.textContent = offscreen === 1
    ? '1 is hidden by the search — it will still be saved'
    : `${offscreen} are hidden by the search — they will still be saved`;
}

function markDirty(id, patch, rowEl) {
  pendingEdits.set(id, { ...(pendingEdits.get(id) || {}), ...patch });
  rowEl?.classList.add('dirty-row');
  refreshBulkBar();
}

function clearDirty(id, rowEl) {
  pendingEdits.delete(id);
  rowEl?.classList.remove('dirty-row');
  refreshBulkBar();
}

function productRow(p) {
  // A pending edit is what the boxes show. Every search keystroke rebuilds these
  // rows from the last server response, so seeding purely from `p` would wipe an
  // unsaved edit off the screen while the bulk bar went on counting it — the row
  // would look untouched and still be saved on the next "Save all changes".
  const pending = pendingEdits.get(p.id) || {};
  const visInitial = Boolean(p.visible);
  const shownVisible = 'visible' in pending ? pending.visible : visInitial;
  const descInitial = String(p.description || '');
  const shownDesc = 'description' in pending ? pending.description : descInitial;
  const pzLabelInitial = String(p.personalise_label || '');
  const pzReqInitial = Boolean(p.personalise_required);
  const shownPzLabel = 'personalise_label' in pending ? pending.personalise_label : pzLabelInitial;
  const shownPzReq = 'personalise_required' in pending ? pending.personalise_required : pzReqInitial;

  const row = el('div', 'product-row' + (shownVisible ? '' : ' is-hidden'));
  row.dataset.productId = p.id;

  const img = document.createElement('img');
  img.src = p.image;
  img.alt = '';
  img.loading = 'lazy';
  row.appendChild(img);

  const info = el('div', 'pr-info');
  info.append(el('div', 'pr-name', p.name), el('div', 'pr-slug', p.slug));
  // A row with no description renders a thin product page. Flagging it here is
  // what makes the long-blank rows findable at a glance rather than by opening
  // each one. Reads the SHOWN value, not the saved one, so it clears as soon as
  // you type — leaving it up beside a filled-in box would read as a bug.
  if (!shownDesc.trim()) {
    info.appendChild(el('div', 'pr-nodesc', 'No description'));
  }
  row.appendChild(info);

  // Prices are edited in RUPEES for sanity, converted to paise on save. The
  // server rejects anything non-integer, so a stray "349.567" is caught there
  // too rather than only here.
  const wrap = el('div', 'price-input');
  wrap.appendChild(el('span', null, '₹'));
  const input = document.createElement('input');
  input.type = 'text';
  input.inputMode = 'decimal';
  // `initial` is the SERVER's value and stays that way — it is what "has this
  // been edited?" is measured against. What the box SHOWS is the pending edit
  // when there is one, which is not the same thing.
  const initial = String(p.price_paise / 100);
  input.value = '_text' in pending ? pending._text : initial;
  input.setAttribute('aria-label', 'Price for ' + p.name);
  const onEdit = () => {
    const priceChanged = input.value !== initial;
    const wasChanged = wasInput.value !== wasInitial;
    const descChanged = desc.value !== descInitial;
    const pzChanged = pzLabel.value !== pzLabelInitial || pzReq.checked !== pzReqInitial;
    const changed = priceChanged || wasChanged || descChanged || pzChanged || vis.checked !== visInitial;
    wrap.classList.toggle('dirty', priceChanged);
    wasWrap.classList.toggle('dirty', wasChanged);
    panel.classList.toggle('dirty', descChanged);
    if (changed) {
      // Send rupees -> paise here so the bar holds exactly what will be saved.
      const rupeeVal = Number(input.value.trim());
      markDirty(p.id, {
        id: p.id,
        price_paise: Number.isFinite(rupeeVal) && rupeeVal >= 0 ? Math.round(rupeeVal * 100) : NaN,
        // null is "no former price" and is a real value to save — it is how one
        // is cleared. NaN is a typo, caught by the save bar before anything is sent.
        compare_at_paise: readWas(wasInput),
        visible: vis.checked,
        description: desc.value,
        personalise_label: pzLabel.value,
        personalise_required: pzReq.checked,
        // Display-only, stripped before the request. Keeping the raw text means a
        // half-typed or invalid price survives a re-render instead of silently
        // reverting to the server's value while the bar still counts the row.
        _text: input.value,
        _wasText: wasInput.value,
      }, row);
    } else {
      clearDirty(p.id, row);
    }
  };
  input.addEventListener('input', onEdit);
  wrap.appendChild(input);
  row.appendChild(wrap);

  // ── the former price ──
  // A price Aswin actually sold at, struck through beside today's on the shop
  // when it is higher. His own claim about his own past prices — the placeholder
  // says so — and the server refuses anything not higher than the selling price,
  // so this cannot become the fabricated "MRP" that PR #28 removed. Blank clears.
  const wasWrap = el('div', 'price-input was');
  wasWrap.appendChild(el('span', null, 'Was ₹'));
  const wasInput = document.createElement('input');
  wasInput.type = 'text';
  wasInput.inputMode = 'decimal';
  wasInput.placeholder = 'a price you sold at';
  const wasInitial = p.compare_at_paise ? String(p.compare_at_paise / 100) : '';
  wasInput.value = '_wasText' in pending ? pending._wasText : wasInitial;
  wasInput.setAttribute('aria-label', 'Former price for ' + p.name);
  wasInput.title = 'Only a price you actually sold at. Blank means no strike-through.';
  wasInput.addEventListener('input', () => onEdit());
  wasWrap.appendChild(wasInput);
  row.appendChild(wasWrap);

  const visWrap = el('label', 'toggle pr-visible');
  const vis = document.createElement('input');
  vis.type = 'checkbox';
  vis.checked = shownVisible;
  vis.addEventListener('change', () => onEdit());
  visWrap.append(vis, el('span', null, 'Listed'));
  row.appendChild(visWrap);

  // ── description ───────────────────────────────────────────────────
  // A second grid row spanning every column, rather than a sixth column: the
  // list is scanned during a pricing pass and a textarea in every row would
  // treble its height. Collapsed by default, and only the rows being worked on
  // are open.
  const panel = el('div', 'pr-desc');
  panel.hidden = true;

  const desc = document.createElement('textarea');
  desc.className = 'pr-desc-input';
  desc.rows = 3;
  // Matches MAXLEN.desc in src/admin.js. The server clips rather than rejects,
  // so this is a courtesy that stops you writing past the limit unknowingly —
  // it is not the enforcement.
  desc.maxLength = 2000;
  desc.value = shownDesc;
  desc.placeholder = 'What it is, what it is printed in, what makes it worth buying…';
  desc.setAttribute('aria-label', 'Description for ' + p.name);

  const counter = el('div', 'pr-desc-count');
  const recount = () => { counter.textContent = `${desc.value.length} / 2000`; };
  recount();
  desc.addEventListener('input', () => { recount(); onEdit(); });

  // What this product asks the buyer for. An empty label is the off switch — it
  // is how a product stops asking — so it must be clearable, not just settable.
  const pzRow = el('div', 'pr-pz-row');

  const pzLabel = document.createElement('input');
  pzLabel.type = 'text';
  pzLabel.className = 'pr-pz-label';
  pzLabel.maxLength = 80;   // MAXLEN.personalise in src/admin.js
  pzLabel.value = shownPzLabel;
  pzLabel.placeholder = 'Ask the buyer for… (blank = ask nothing)';
  pzLabel.setAttribute('aria-label', 'Personalisation prompt for ' + p.name);

  const pzReqWrap = el('label', 'toggle');
  const pzReq = document.createElement('input');
  pzReq.type = 'checkbox';
  pzReq.checked = shownPzReq;
  pzReqWrap.append(pzReq, el('span', null, 'Required'));

  // A required flag with no prompt would block checkout on a question nobody was
  // asked. Tie the control to the thing that makes it meaningful.
  const syncPzReq = () => { pzReqWrap.hidden = !pzLabel.value.trim(); };
  syncPzReq();
  pzLabel.addEventListener('input', () => { syncPzReq(); onEdit(); });
  pzReq.addEventListener('change', () => onEdit());

  pzRow.append(pzLabel, pzReqWrap);
  panel.append(desc, counter, pzRow);
  panel.classList.toggle('dirty', desc.value !== descInitial);

  const actions = el('div', 'pr-actions');

  const descToggle = el('button', 'admin-btn-ghost pr-desc-toggle',
                        descInitial ? 'Description' : 'Add description');
  descToggle.type = 'button';
  descToggle.setAttribute('aria-expanded', 'false');
  const setOpen = (open) => {
    panel.hidden = !open;
    descToggle.setAttribute('aria-expanded', String(open));
    descToggle.classList.toggle('is-open', open);
  };
  descToggle.addEventListener('click', () => {
    const open = panel.hidden;
    setOpen(open);
    if (open) desc.focus();
  });
  // An unsaved description must be visible, or a re-render would hide the very
  // edit the bulk bar is counting behind a collapsed toggle.
  if (desc.value !== descInitial) setOpen(true);
  actions.appendChild(descToggle);

  const save = actionBtn('Save', 'admin-btn', async () => {
    const rupeeVal = Number(input.value.trim());
    if (!Number.isFinite(rupeeVal) || rupeeVal < 0) throw new Error('Enter a valid price.');
    const paise = Math.round(rupeeVal * 100);
    const wasPaise = readWas(wasInput);
    if (Number.isNaN(wasPaise)) throw new Error('Enter a valid former price, or leave it blank.');
    const out = await api(`/api/admin/products/${p.id}`, {
      method: 'PATCH',
      body: JSON.stringify({
        price_paise: paise,
        compare_at_paise: wasPaise,
        visible: vis.checked,
        description: desc.value,
        personalise_label: pzLabel.value,
        personalise_required: pzReq.checked,
      }),
    });
    wrap.classList.remove('dirty');
    wasWrap.classList.remove('dirty');
    panel.classList.remove('dirty');
    clearDirty(p.id, row);
    row.classList.toggle('is-hidden', !out.product.visible);
    // The saved row is now the baseline, so the cached catalogue has to move with
    // it. Without this a later search keystroke would rebuild this row from the
    // pre-save copy and show the old text back.
    const cached = allProducts.find((x) => x.id === p.id);
    if (cached) Object.assign(cached, out.product);
    // Says what the shop will now show. A former price the server CLEARED — the
    // price was raised past it — is worth a word, or the blank box looks like a bug.
    const was = out.product.compare_at_paise;
    const wasNote = was ? ` (was ${rupees(was)})`
      : (wasPaise && !was ? ' — former price cleared' : '');
    flash(`${p.name} updated — ${rupees(out.product.price_paise)}${wasNote}${out.product.visible ? '' : ' (hidden)'}.`);
    loadStats();
  });
  actions.appendChild(save);

  // ── photos ──
  // The product page has shown a thumbnail rail for extra views since it was
  // built, but nothing could put a photo there except a hand-written PATCH. This
  // panel is that missing editor: add, remove, and pick which photo leads.
  const photos = photoPanel(p, img);
  const extraCount = String(p.images || '').split(',').filter((x) => x.trim()).length;
  const photosToggle = el('button', 'admin-btn-ghost pr-desc-toggle',
                          extraCount ? `Photos (${extraCount + 1})` : 'Add photos');
  photosToggle.type = 'button';
  photosToggle.setAttribute('aria-expanded', 'false');
  photosToggle.addEventListener('click', () => {
    const open = photos.hidden;
    photos.hidden = !open;
    photosToggle.setAttribute('aria-expanded', String(open));
    photosToggle.classList.toggle('is-open', open);
  });
  actions.appendChild(photosToggle);

  actions.appendChild(actionBtn('Delete', 'admin-btn-ghost', async () => {
    if (!confirm(`Delete "${p.name}"?\n\nIf it appears in any order it will be hidden instead, so order history survives.`)) return;
    const out = await api(`/api/admin/products/${p.id}`, { method: 'DELETE' });
    flash(out.message || `"${p.name}" deleted.`);
    await Promise.all([loadProducts(), loadStats()]);
  }));

  row.appendChild(actions);
  // Last, so they land on implicit grid rows underneath everything else.
  row.appendChild(panel);
  row.appendChild(photos);
  return row;
}

/* ── refund prompt ─────────────────────────────────────────────── */
// What was typed into the refund prompt → { amount_paise } (null = the full
// amount) or { error }.
//
// The amount used to be "the first word made only of digits and dots". So
// "REFUND ₹200", "REFUND 1,200" and "REFUND Rs200" contained no such word, the
// amount was taken as absent — and absent means a FULL refund. Now anything typed
// beside REFUND must read as a rupee amount, or nothing is refunded at all.
function parseRefundEntry(typed) {
  const words = String(typed || '').trim().split(/\s+/).filter(Boolean);
  if (!words.includes('REFUND')) return { error: 'Refund cancelled — confirmation not typed.' };
  const rest = words.filter((w) => w !== 'REFUND').join(' ');
  if (!rest) return { amount_paise: null };
  // "₹1,200", "Rs. 1200", "1200/-", "INR 1200.50"
  let num = rest.split(',').join('');
  const lower = num.toLowerCase();
  for (const prefix of ['₹', 'inr', 'rs.', 'rs']) {
    if (lower.startsWith(prefix)) { num = num.slice(prefix.length).trim(); break; }
  }
  if (num.endsWith('/-')) num = num.slice(0, -2);
  const paise = /^\d+(\.\d{1,2})?$/.test(num) ? Math.round(Number(num) * 100) : 0;
  if (!(paise > 0)) {
    return { error: `Nothing refunded — "${rest}" isn't an amount. Type REFUND alone for the full amount, or REFUND 200 for ₹200.` };
  }
  return { amount_paise: paise };
}

/* ── product photos ────────────────────────────────────────────── */
// Phone photos are 3–8 MB. The product page shows them at 800px, so they are
// shrunk here before upload: a smaller bucket, and a page that loads on 4G.
// Anything the browser cannot decode goes up as it is.
async function shrinkPhoto(file, max = 1600) {
  try {
    const bmp = await createImageBitmap(file);
    const scale = Math.min(1, max / Math.max(bmp.width, bmp.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(bmp.width * scale);
    canvas.height = Math.round(bmp.height * scale);
    canvas.getContext('2d').drawImage(bmp, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise((r) => canvas.toBlob(r, 'image/jpeg', 0.85));
    return blob && blob.size < file.size ? { blob, ext: 'jpg' } : { blob: file, ext: null };
  } catch {
    return { blob: file, ext: null };
  }
}

// The upload route refuses a name that already exists, so each photo gets one
// built from the slug and the moment — readable in the bucket, never a collision.
async function uploadPhoto(p, file, n) {
  const { blob, ext } = await shrinkPhoto(file);
  const own = (file.name.match(/\.(jpe?g|png|webp)$/i) || [, 'jpg'])[1].toLowerCase();
  const name = `${p.slug || 'product'}-${Date.now().toString(36)}${n}.${ext || own}`;
  const res = await fetch('/api/admin/gallery/upload', {
    method: 'POST',
    headers: { 'x-file-name': name, 'Content-Type': blob.type || 'image/jpeg' },
    body: blob,
    cache: 'no-store',
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Upload failed (${res.status})`);
  return data.path;
}

function photoPanel(p, rowImg) {
  const panel = el('div', 'pr-photos');
  panel.hidden = true;
  let main = p.image;
  let extras = String(p.images || '').split(',').map((x) => x.trim()).filter(Boolean);

  const save = async (nextMain, nextExtras) => {
    const name = (x) => x.replace(/^.*\//, '');
    const out = await api(`/api/admin/products/${p.id}`, {
      method: 'PATCH',
      body: JSON.stringify({ image: name(nextMain), images: nextExtras.map(name).join(',') }),
    });
    main = out.product.image;
    extras = String(out.product.images || '').split(',').filter(Boolean);
    const cached = allProducts.find((x) => x.id === p.id);
    if (cached) Object.assign(cached, out.product);
    rowImg.src = main;
    draw();
  };

  const grid = el('div', 'pr-photo-grid');
  const draw = () => {
    grid.replaceChildren();
    [main, ...extras].forEach((path, i) => {
      const tile = el('div', 'pr-photo' + (i === 0 ? ' is-main' : ''));
      const im = document.createElement('img');
      im.src = '/' + path.replace(/^\//, '');
      im.alt = '';
      im.loading = 'lazy';
      tile.appendChild(im);
      if (i === 0) {
        tile.appendChild(el('span', 'pr-photo-tag', 'Main'));
      } else {
        const btns = el('div', 'pr-photo-btns');
        btns.appendChild(actionBtn('Make main', 'admin-btn-ghost', async () => {
          await save(path, [main, ...extras.filter((x) => x !== path)]);
          flash(`Main photo changed for ${p.name}.`);
        }));
        btns.appendChild(actionBtn('Remove', 'admin-btn-ghost', async () => {
          await save(main, extras.filter((x) => x !== path));
          flash(`Photo removed from ${p.name}. It stays in the photo library.`);
        }));
        tile.appendChild(btns);
      }
      grid.appendChild(tile);
    });
  };
  draw();

  const picker = document.createElement('input');
  picker.type = 'file';
  picker.accept = 'image/jpeg,image/png,image/webp';
  picker.multiple = true;
  picker.hidden = true;
  const addBtn = actionBtn('Upload photos', 'admin-btn', async () => { picker.click(); });
  picker.addEventListener('change', async () => {
    const files = [...picker.files];
    picker.value = '';
    if (!files.length) return;
    addBtn.disabled = true;
    addBtn.textContent = `Uploading 0/${files.length}…`;
    try {
      const added = [];
      for (const [i, f] of files.entries()) {
        added.push(await uploadPhoto(p, f, i));
        addBtn.textContent = `Uploading ${i + 1}/${files.length}…`;
      }
      await save(main, [...extras, ...added]);
      flash(`${added.length} photo${added.length === 1 ? '' : 's'} added to ${p.name}.`);
    } catch (e) {
      flash(e.message, true);
    } finally {
      addBtn.disabled = false;
      addBtn.textContent = 'Upload photos';
    }
  });

  const hint = el('p', 'pr-photo-hint',
    'The main photo leads the shop card and the product page; the rest show as thumbnails. ' +
    'Good extras: in hand for size, close-up of the detail, back view, in a room, packed.');
  panel.append(grid, el('div', 'pr-photo-actions'), hint);
  panel.querySelector('.pr-photo-actions').append(addBtn, picker);
  return panel;
}


/* ── bulk save ─────────────────────────────────────────────────── */
$('bulkSave')?.addEventListener('click', async () => {
  if (!pendingEdits.size) return;
  const btn = $('bulkSave');

  // Catch bad input here so one typo doesn't send 26 rows and get the whole
  // batch rejected server-side with a less specific message.
  const bad = [...pendingEdits.values()].filter((x) => !Number.isFinite(x.price_paise));
  if (bad.length) {
    flash(`${bad.length} price(s) aren't valid numbers. Fix them and try again.`, true);
    return;
  }
  // The server's rule, applied here first so one bad row does not fail 26. Same
  // message the server would give, so the two never disagree about why.
  const badWas = [...pendingEdits.values()].filter((x) =>
    x.compare_at_paise !== null && x.compare_at_paise !== undefined &&
    (!Number.isFinite(x.compare_at_paise) || x.compare_at_paise <= x.price_paise));
  if (badWas.length) {
    flash(`${badWas.length} former price(s) aren't higher than the selling price. Fix them and try again.`, true);
    return;
  }

  btn.disabled = true;
  const label = btn.textContent;
  btn.textContent = 'Saving…';
  try {
    // Underscore-prefixed keys are for redisplay only and are not part of the
    // API's shape. Stripped here rather than never stored, so there is exactly
    // one record of what is pending.
    const items = [...pendingEdits.values()].map((x) => Object.fromEntries(
      Object.entries(x).filter(([k]) => !k.startsWith('_')),
    ));
    const out = await api('/api/admin/products', {
      method: 'PATCH',
      body: JSON.stringify({ items }),
    });
    pendingEdits.clear();
    refreshBulkBar();
    flash(`${out.updated} product${out.updated === 1 ? '' : 's'} updated.`);
    // Re-read rather than patching each row: the server is authoritative about
    // what actually landed, including any clamping.
    await Promise.all([loadProducts(), loadStats()]);
  } catch (e) {
    // The write is all-or-nothing, so nothing changed — say so, or someone will
    // wonder which half took.
    flash(e.message + ' No changes were saved.', true);
  } finally {
    btn.disabled = false;
    btn.textContent = label;
  }
});

$('bulkDiscard')?.addEventListener('click', async () => {
  if (!pendingEdits.size) return;
  if (!confirm(`Discard ${pendingEdits.size} unsaved change(s)?`)) return;
  pendingEdits.clear();
  refreshBulkBar();
  await loadProducts();
});

/* Leaving with unsaved edits is almost always an accident. */
window.addEventListener('beforeunload', (e) => {
  if (!pendingEdits.size) return;
  e.preventDefault();
  e.returnValue = '';
});

/* ── coupons ───────────────────────────────────────────────────── */

// '—' rather than "1 Jan 1970" for a missing or zero timestamp. Every real row
// has created_at NOT NULL, but rendering an epoch date is the kind of thing that
// gets read as a data-corruption bug when it is only a missing field.
const onlyDate = (ms) => (Number(ms) > 0
  ? new Date(Number(ms)).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' })
  : '—');

// An expiry, at whatever precision actually distinguishes it.
//
// onlyDate() alone was fine while every coupon was hand-made and expired on a
// date. Chat-issued codes live 30 MINUTES, so a date-only rendering shows
// "6 Aug 2026" for one that died an hour ago and one with 20 minutes left — the
// two states that matter most are indistinguishable.
//
// Anything expiring within a day gets a time and a countdown; everything else
// keeps the old format, since "expires 14 Sep 2026" is the right answer for a
// festival code and a clock on it would be noise.
function expiryLabel(ms) {
  const t = Number(ms);
  if (!(t > 0)) return 'never';
  const left = t - Date.now();
  const day = 24 * 60 * 60 * 1000;

  if (left <= 0) {
    const agoMin = Math.round(-left / 60000);
    if (agoMin < 60) return `expired ${agoMin} min ago`;
    if (-left < day) return `expired ${Math.round(-left / 3600000)}h ago`;
    return `expired ${onlyDate(t)}`;
  }
  if (left < day) {
    const time = new Date(t).toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit' });
    const mins = Math.round(left / 60000);
    return mins < 60 ? `${time} (${mins} min left)` : `${time} (${Math.round(left / 3600000)}h left)`;
  }
  return onlyDate(t);
}

// Rupees in the form, paise on the wire — the same convention as the product
// price editor, and the server rejects anything non-integer either way.
// The former-price box. Blank is a real answer — "no former price" — so it must
// come back as null and be saved, not skipped. Anything unparseable is NaN so
// the caller can refuse it before the request goes out.
const readWas = (inputEl) => {
  const t = String(inputEl.value ?? '').trim();
  if (t === '') return null;
  const n = Number(t);
  return Number.isFinite(n) && n >= 0 ? Math.round(n * 100) : NaN;
};

const toPaise = (v) => {
  const n = Number(String(v ?? '').trim());
  return Number.isFinite(n) && n >= 0 ? Math.round(n * 100) : null;
};

// What a coupon is worth, in words. The dashboard shows this rather than raw
// kind/value columns so a glance answers "what does this code do".
function couponSummary(c) {
  if (c.kind === 'shipping') return 'Free shipping';
  if (c.kind === 'percent') {
    const cap = c.max_discount_paise ? ` (max ${rupees(c.max_discount_paise)})` : '';
    return `${c.value}% off${cap}`;
  }
  return `${rupees(c.value)} off`;
}

// Why a coupon is not currently usable, or null if it is. Checked in the same
// order as applyCoupon on the server so the dashboard never claims a code works
// when checkout would reject it.
function couponBlockedReason(c) {
  if (!c.active) return 'inactive';
  if (c.expires_at && Date.now() > c.expires_at) return 'expired';
  if (c.max_uses !== null && c.uses >= c.max_uses) return 'fully claimed';
  return null;
}

// The product-scope picker: a filter box over a checklist of the catalogue,
// rendered from `allProducts` so it costs no request. Used twice — the create
// form (its elements are in shop.html) and the inline editor (built here) — so
// it takes its elements rather than owning them.
//
// Renders every product (110-odd rows is fine in a scrolling box) and filters
// by hiding, so a tick survives the filter being changed or cleared.
function mountProductPicker({ filterEl, listEl, countEl, selected = [] }) {
  const picked = new Set(selected);
  const renderCount = () => {
    if (!countEl) return;
    countEl.textContent = picked.size
      ? `Applies to ${picked.size} product${picked.size === 1 ? '' : 's'} only.`
      : 'Applies to the whole cart.';
  };
  const render = () => {
    listEl.innerHTML = '';
    const rows = [...allProducts]
      .filter((p) => p.price_paise > 0 || picked.has(p.id))
      .sort((a, b) => String(a.name).localeCompare(String(b.name)));
    for (const p of rows) {
      const lab = el('label', 'cp-product');
      lab.dataset.name = String(p.name).toLowerCase();
      const cb = document.createElement('input');
      cb.type = 'checkbox'; cb.value = p.id; cb.checked = picked.has(p.id);
      cb.addEventListener('change', () => { if (cb.checked) picked.add(p.id); else picked.delete(p.id); renderCount(); });
      lab.append(cb, el('span', null, p.name), el('span', 'cp-price', p.price_paise > 0 ? rupees(p.price_paise) : 'quote only'));
      listEl.appendChild(lab);
    }
    applyFilter();
    renderCount();
  };
  const applyFilter = () => {
    const q = (filterEl?.value || '').trim().toLowerCase();
    for (const row of listEl.children) row.hidden = q !== '' && !row.dataset.name.includes(q);
  };
  filterEl?.addEventListener('input', applyFilter);
  render();
  return {
    render,
    ids: () => [...picked],
    reset: () => { picked.clear(); if (filterEl) filterEl.value = ''; render(); },
  };
}

// The create form's picker. Mounted once; re-rendered when the catalogue loads
// (loadProducts) since init() runs the loaders concurrently and the coupons
// panel may be drawn before the products arrive.
let couponCreatePicker = null;
function mountCouponCreatePicker() {
  const listEl = $('cpProducts');
  if (!listEl || couponCreatePicker) return;
  couponCreatePicker = mountProductPicker({ filterEl: $('cpProductFilter'), listEl, countEl: $('cpProductsCount') });
}

async function loadCoupons() {
  const box = $('couponsList');
  if (!box) return;
  box.innerHTML = '';
  box.appendChild(el('p', 'admin-muted', 'Loading…'));
  let data;
  try {
    data = await api('/api/admin/coupons');
  } catch (e) {
    box.innerHTML = '';
    box.appendChild(el('p', 'admin-muted', e.message));
    return;
  }
  box.innerHTML = '';
  if (!data.coupons.length) {
    box.appendChild(el('p', 'admin-muted', 'No promo codes yet. Create one above.'));
    return;
  }

  // Chat-issued codes are separated from the ones Aswin made.
  //
  // They are minted one per visitor who asks and expire in 30 minutes, so on a
  // busy day there could be dozens — all dead, all noise, and all sitting above
  // the handful of real promos in a list sorted by creation date. Mixing them
  // would make this screen useless for the thing it is actually for.
  const mine = data.coupons.filter((c) => c.issued_by !== 'chat');
  const fromChat = data.coupons.filter((c) => c.issued_by === 'chat');

  // Expired codes are dead weight. Chat-issued ones expire every 30 minutes, so
  // without a filter this list grows by a row per visitor who asks for a
  // discount and never shrinks.
  //
  // Filtering only on EXPIRED, not on couponBlockedReason(): a paused code is
  // one you deliberately switched off and will probably switch back on, and a
  // fully-claimed one is a promo that worked. Hiding either would be hiding
  // something you still act on.
  const isExpired = (c) => c.expires_at && Date.now() > c.expires_at;
  const hide = hideExpired();

  const visibleMine = hide ? mine.filter((c) => !isExpired(c)) : mine;
  const visibleChat = hide ? fromChat.filter((c) => !isExpired(c)) : fromChat;
  const hiddenCount = (mine.length - visibleMine.length) + (fromChat.length - visibleChat.length);

  for (const c of visibleMine) box.appendChild(couponRow(c));
  if (!visibleMine.length && mine.length) {
    box.appendChild(el('p', 'admin-muted', 'All your promo codes have expired.'));
  }

  if (fromChat.length) {
    const live = fromChat.filter((c) => !couponBlockedReason(c)).length;
    const used = fromChat.filter((c) => c.uses > 0).length;

    const head = el('div', 'coupon-group-head');
    head.appendChild(el('h4', null, 'Issued by live chat'));
    // The number worth knowing is how many were REDEEMED — that is whether the
    // promo is working. The rest expired unused and cost nothing.
    //
    // Counted over ALL chat codes, not just the visible ones: the summary is
    // about the promo, and hiding expired rows must not make it look like fewer
    // codes went out.
    head.appendChild(el('p', 'admin-muted',
      `${fromChat.length} issued · ${used} redeemed · ${live} still live`));
    box.appendChild(head);

    // Newest first, and only the recent ones by default: an unbounded list of
    // expired codes is not something anyone scrolls.
    const recent = visibleChat.slice(0, 25);
    for (const c of recent) box.appendChild(couponRow(c));
    if (!recent.length) {
      box.appendChild(el('p', 'admin-muted', 'No live chat codes right now.'));
    } else if (visibleChat.length > recent.length) {
      box.appendChild(el('p', 'admin-muted',
        `+ ${visibleChat.length - recent.length} more not shown.`));
    }
  }

  // Say what was hidden. A filter that silently removes rows is how you end up
  // wondering why a code you know exists is not in the list.
  const note = $('couponHiddenNote');
  if (note) {
    note.textContent = hiddenCount
      ? `${hiddenCount} expired code${hiddenCount === 1 ? '' : 's'} hidden.`
      : '';
  }
}

const hideExpired = () => {
  const box = $('hideExpired');
  return box ? box.checked : true;   // default ON
};

// Inline editor for an existing coupon.
//
// The CODE is deliberately not editable. Renaming it after customers have it
// invalidates every copy already shared — on Instagram, in a chat window, in
// someone's notes — and the redemption history is keyed to it. The server would
// allow the rename; the UI does not offer it.
//
// Sends only what CHANGED. updateCoupon() is PATCH semantics, and validates
// against the merged row (src/coupons.js), so a percentage over 100 is caught
// server-side even though the field is a plain number input here.
function openCouponEditor(c, row) {
  if (row.querySelector('.cr-editor')) return;   // already open

  const box = el('div', 'cr-editor');
  const grid = el('div', 'cr-edit-grid');

  const field = (label, node, hint) => {
    const w = el('label', 'ul-field');
    w.appendChild(el('span', 'ul-label', label));
    w.appendChild(node);
    if (hint) w.appendChild(el('span', 'cr-hint', hint));
    return w;
  };
  const input = (value, opts = {}) => {
    const i = document.createElement('input');
    i.type = opts.type || 'text';
    i.className = 'ul-input';
    if (opts.placeholder) i.placeholder = opts.placeholder;
    i.value = value ?? '';
    return i;
  };

  // Percent codes carry a percentage; fixed codes carry rupees. Labelling both
  // "Value" would invite entering 10 on a fixed code and giving ₹0.10 off.
  const isPercent = c.kind === 'percent';
  const isShipping = c.kind === 'shipping';
  const value = input(isPercent ? c.value : rupeesPlain(c.value));
  const cap = input(c.max_discount_paise ? rupeesPlain(c.max_discount_paise) : '', { placeholder: 'no cap' });
  const min = input(c.min_order_paise ? rupeesPlain(c.min_order_paise) : '', { placeholder: '0' });
  const maxUses = input(c.max_uses ?? '', { placeholder: 'unlimited' });
  const expires = input(c.expires_at ? new Date(c.expires_at).toISOString().slice(0, 10) : '', { type: 'date' });

  const once = document.createElement('input');
  once.type = 'checkbox';
  once.checked = Boolean(c.once_per_customer);
  const onceWrap = el('label', 'cr-check');
  onceWrap.append(once, el('span', null, 'One use per customer'));

  if (!isShipping) {
    grid.appendChild(field(isPercent ? 'Percent off' : 'Amount off (₹)', value));
  }
  if (isPercent) grid.appendChild(field('Max discount (₹)', cap, 'blank = uncapped'));
  grid.appendChild(field('Minimum order (₹)', min));
  grid.appendChild(field('Total uses', maxUses, 'blank = unlimited'));
  grid.appendChild(field('Expires', expires, 'blank = never'));

  // The checkbox was built above and read on save, but was never put on the page —
  // so "Per customer" appeared in a coupon's facts as something you could set, and
  // the editor had no control for it. It could only be chosen at creation.
  //
  // Its own row rather than a grid cell: the grid is auto-fit 140px columns sized
  // for labelled inputs, and a bare checkbox dropped into one sits oddly against
  // them. Appended to the box below, next to `grid`.
  const onceRow = el('div', 'cr-edit-once');
  onceRow.appendChild(onceWrap);

  // Which products the code is limited to. Same picker as the create form,
  // pre-ticked from the row; on save the whole list is sent if it changed.
  const scopeRow = el('div', 'cr-edit-scope');
  const scopeLabel = el('span', 'ul-label', 'Only for these products');
  const scopeFilter = input('', { type: 'search', placeholder: 'Type to filter products…' });
  const scopeList = el('div', 'cp-products');
  const scopeCount = el('span', 'cr-hint');
  scopeRow.append(scopeLabel, scopeFilter, scopeList, scopeCount);
  const currentScope = (c.products || []).map((p) => p.id);
  const scopePicker = mountProductPicker({ filterEl: scopeFilter, listEl: scopeList, countEl: scopeCount, selected: currentScope });

  const err = el('p', 'ul-error');
  err.hidden = true;

  const bar = el('div', 'cr-edit-actions');
  const save = actionBtn('Save changes', 'admin-btn', async () => {
    err.hidden = true;
    const patch = {};

    if (!isShipping) {
      const v = isPercent ? Number(value.value.trim()) : toPaise(value.value);
      if (v === null || !Number.isFinite(v)) {
        err.textContent = isPercent ? 'Percent must be a number.' : 'Amount must be a number.';
        err.hidden = false; return;
      }
      if (v !== c.value) patch.value = v;
    }
    if (isPercent) {
      const capPaise = cap.value.trim() === '' ? null : toPaise(cap.value);
      if (cap.value.trim() !== '' && capPaise === null) {
        err.textContent = 'Max discount must be a number of rupees.'; err.hidden = false; return;
      }
      if (capPaise !== c.max_discount_paise) patch.max_discount_paise = capPaise;
    }

    const minPaise = min.value.trim() === '' ? 0 : toPaise(min.value);
    if (min.value.trim() !== '' && minPaise === null) {
      err.textContent = 'Minimum must be a number of rupees.'; err.hidden = false; return;
    }
    if (minPaise !== c.min_order_paise) patch.min_order_paise = minPaise;

    const mu = maxUses.value.trim() === '' ? null : Number(maxUses.value.trim());
    if (mu !== null && (!Number.isInteger(mu) || mu < 1)) {
      err.textContent = 'Total uses must be a whole number, or blank.'; err.hidden = false; return;
    }
    if (mu !== c.max_uses) patch.max_uses = mu;

    // A blank date clears the expiry. The server accepts yyyy-mm-dd and reads it
    // as end-of-day, which is why "valid until the 15th" works ON the 15th.
    //
    // Compared at DAY resolution, not by timestamp. A date input can only hold a
    // day, so a coupon expiring at 13:07 shows as "2026-09-05" and re-parses to
    // 23:59 — a 652-minute difference that made every save look like an expiry
    // change and silently moved the coupon's end time. Compare what the field can
    // actually express.
    const exp = expires.value.trim();
    const currentDay = c.expires_at ? new Date(c.expires_at).toISOString().slice(0, 10) : '';
    if (exp !== currentDay) patch.expires_at = exp || null;

    if (once.checked !== Boolean(c.once_per_customer)) patch.once_per_customer = once.checked;

    // Compared as sets: order in the picker is alphabetical, order in the row is
    // whatever the server returned, and neither is a change.
    const wantScope = scopePicker.ids().sort();
    if (wantScope.join() !== [...currentScope].sort().join()) patch.product_ids = wantScope;

    if (!Object.keys(patch).length) {
      box.remove();
      return;
    }

    try {
      await api(`/api/admin/coupons/${c.id}`, { method: 'PATCH', body: JSON.stringify(patch) });
    } catch (e) {
      err.textContent = e.message;
      err.hidden = false;
      return;
    }
    flash(`${c.code} updated.`);
    await loadCoupons();
  });

  bar.append(save, actionBtn('Cancel', 'admin-btn-ghost', () => box.remove()));

  box.append(
    el('p', 'cr-edit-note', `Editing ${c.code}. The code itself can't be changed — anyone already holding it would find it invalid.`),
    grid, onceRow, scopeRow, err, bar,
  );
  row.appendChild(box);
  (isShipping ? min : value).focus();
}

// Paise → a plain rupee number for an input field (no ₹, no grouping — those
// would come back as text the server rejects).
const rupeesPlain = (paise) => String(Math.round(Number(paise || 0)) / 100);

function couponRow(c) {
  const blocked = couponBlockedReason(c);
  const row = el('div', 'coupon-row' + (blocked ? ' is-off' : ''));

  const left = el('div', 'cr-main');
  left.appendChild(el('div', 'cr-code', c.code));
  left.appendChild(el('div', 'cr-what', couponSummary(c)));

  // Every condition, stated either way. The first version listed only the limits
  // that were SET, which reads well but means a blank space is ambiguous — you
  // cannot tell "no expiry" from "I forgot to look". Aswin asked for full
  // details, so absence is now spelled out.
  const facts = [
    ['Minimum', c.min_order_paise > 0 ? rupees(c.min_order_paise) : 'none'],
    ['Expires', expiryLabel(c.expires_at)],
    ['Uses', c.max_uses !== null ? `${c.uses} of ${c.max_uses}` : `${c.uses} (unlimited)`],
    ['Per customer', c.once_per_customer ? 'once only' : 'unlimited'],
    // Stated either way, like the rest: "whole cart" is an answer, a blank is not.
    ['Products', c.products?.length ? c.products.map((p) => p.name).join(', ') : 'whole cart'],
  ];
  if (c.kind === 'percent') {
    facts.splice(1, 0, ['Max discount', c.max_discount_paise ? rupees(c.max_discount_paise) : 'uncapped']);
  }
  facts.push(['Created', onlyDate(c.created_at)]);

  // Everything else the API returns. Previously only created_at was shown, so
  // "when did I last change this?" and "when was it last redeemed?" — the two
  // questions you actually ask about a running promo — had no answer here.
  if (c.updated_at && c.updated_at !== c.created_at) {
    facts.push(['Edited', onlyDate(c.updated_at)]);
  }
  facts.push(['Last used', c.last_used_at ? expiryLabel(c.last_used_at).replace(/^expired /, '') : 'never']);
  if (c.issued_by) {
    facts.push(['Source', c.issued_by === 'chat' ? 'live chat' : c.issued_by]);
  }
  if (c.issued_to) {
    // The Chatwoot contact the code was minted for — the only way to tell which
    // visitor a chat code belongs to.
    facts.push(['Issued to', String(c.issued_to)]);
  }

  const grid = el('div', 'cr-facts');
  for (const [k, v] of facts) {
    const pair = el('div', 'cr-fact');
    pair.appendChild(el('span', 'cr-fact-k', k));
    pair.appendChild(el('span', 'cr-fact-v', v));
    grid.appendChild(pair);
  }
  left.appendChild(grid);

  // What it has actually cost. `uses` says a code was redeemed; this says what
  // that was worth — the number that decides whether to run the promo again.
  if (c.paid_orders > 0) {
    const money = el('div', 'cr-money');
    money.appendChild(el('span', 'cr-money-item',
      `${c.paid_orders} paid order${c.paid_orders === 1 ? '' : 's'}`));
    money.appendChild(el('span', 'cr-money-item cr-given', `−${rupees(c.given_away_paise)} given`));
    money.appendChild(el('span', 'cr-money-item cr-earned', `${rupees(c.revenue_paise)} revenue`));
    if (c.last_used_at) money.appendChild(el('span', 'cr-money-item', `last ${onlyDate(c.last_used_at)}`));
    left.appendChild(money);
  }

  const state = el('div', 'cr-state');
  state.appendChild(el('span', 'badge badge-' + (blocked ? 'cancelled' : 'paid'),
    blocked || 'active'));

  const actions = el('div', 'cr-actions');

  // Who redeemed it. Loaded on demand rather than with the list: it returns
  // customer emails, and fetching those for every row on every dashboard load
  // would be more exposure than the feature needs.
  if (c.paid_orders > 0 || c.uses > 0) {
    actions.appendChild(actionBtn('Who used it', 'admin-btn-ghost', async () => {
      const existing = row.querySelector('.cr-redemptions');
      if (existing) { existing.remove(); return; }
      const data = await api(`/api/admin/coupons/${c.id}/redemptions`);
      const box = el('div', 'cr-redemptions');
      if (!data.redemptions.length) {
        box.appendChild(el('p', 'admin-muted', 'No redemptions recorded yet.'));
      } else {
        for (const r of data.redemptions) {
          const line = el('div', 'cr-redemption');
          line.appendChild(el('span', 'cr-r-email', r.email));
          line.appendChild(el('span', 'cr-r-meta',
            `${r.receipt || '—'} · ${r.status || '—'} · −${rupees(r.discount_paise || 0)} · ${when(r.created_at)}`));
          box.appendChild(line);
        }
      }
      row.appendChild(box);
    }));
  }

  // Edit. updateCoupon() has supported a full PATCH since coupons shipped; there
  // was simply no way to reach it, so changing a percentage meant deleting the
  // code and making a new one — which invalidates it for anyone already holding it.
  actions.appendChild(actionBtn('Edit', 'admin-btn-ghost', () => openCouponEditor(c, row)));

  // Pause/resume rather than only delete: the common case is ending a promo, and
  // deleting would lose the redemption history that once-per-customer relies on.
  actions.appendChild(actionBtn(c.active ? 'Pause' : 'Resume', 'admin-btn-ghost', async () => {
    await api(`/api/admin/coupons/${c.id}`, {
      method: 'PATCH',
      body: JSON.stringify({ active: !c.active }),
    });
    flash(`${c.code} ${c.active ? 'paused' : 'resumed'}.`);
    await loadCoupons();
  }));

  actions.appendChild(actionBtn('Delete', 'admin-btn-danger', async () => {
    if (!confirm(`Delete ${c.code}? A code that has been used is deactivated instead, so its history survives.`)) return;
    const out = await api(`/api/admin/coupons/${c.id}`, { method: 'DELETE' });
    flash(out.message || `${c.code} deleted.`);
    await loadCoupons();
  }));

  row.append(left, state, actions);
  return row;
}

// The value field means something different per kind, and "Max discount" only
// applies to a percentage. Relabelling beats a help text nobody reads.
function syncCouponForm() {
  const kind = $('cpKind')?.value;
  const label = $('cpValueLabel');
  const valueField = $('cpValueField');
  const capField = $('cpCapField');
  if (!kind) return;
  if (kind === 'shipping') {
    valueField.hidden = true;
    capField.hidden = true;
  } else if (kind === 'percent') {
    valueField.hidden = false;
    capField.hidden = false;
    label.textContent = 'Percent off';
    $('cpValue').placeholder = '10';
  } else {
    valueField.hidden = false;
    capField.hidden = true;
    label.textContent = 'Amount off (₹)';
    $('cpValue').placeholder = '100';
  }
}

$('cpKind')?.addEventListener('change', syncCouponForm);
syncCouponForm();

// Re-render from the data already loaded rather than refetching — the filter is
// a view concern, and a network round trip to hide rows would feel slow.
$('hideExpired')?.addEventListener('change', () => loadCoupons());

$('couponForm')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const btn = $('cpCreate');
  const kind = $('cpKind').value;

  // Percent is sent as a whole number; the two money fields are rupees→paise.
  const rawValue = $('cpValue').value.trim();
  let value = 0;
  if (kind === 'percent') value = Number(rawValue);
  else if (kind === 'fixed') value = toPaise(rawValue);

  const body = {
    code: $('cpCode').value.trim(),
    kind,
    value,
    min_order_paise: toPaise($('cpMin').value.trim() || '0'),
    max_discount_paise: kind === 'percent' && $('cpCap').value.trim()
      ? toPaise($('cpCap').value.trim()) : null,
    expires_at: $('cpExpires').value || null,
    max_uses: $('cpMaxUses').value.trim() ? Number($('cpMaxUses').value.trim()) : null,
    once_per_customer: $('cpOnce').checked,
    // Empty = whole cart. The server treats a missing key the same way, but
    // sending it keeps "what did the dashboard ask for" explicit in the request.
    product_ids: couponCreatePicker ? couponCreatePicker.ids() : [],
  };

  btn.disabled = true;
  const label = btn.textContent;
  btn.textContent = 'Creating…';
  try {
    const out = await api('/api/admin/coupons', { method: 'POST', body: JSON.stringify(body) });
    flash(`${out.coupon.code} created — ${couponSummary(out.coupon)}.`);
    $('couponForm').reset();
    couponCreatePicker?.reset();
    syncCouponForm();
    await loadCoupons();
  } catch (err) {
    flash(err.message, true);
  } finally {
    btn.disabled = false;
    btn.textContent = label;
  }
});

/* ── tabs ──────────────────────────────────────────────────────── */
// Driven by each tab's data-panel attribute rather than a boolean. The previous
// version was `const isOrders = …` with four negated toggles, which worked for
// exactly two tabs and needed rewriting to add a third — so it is written once
// here to iterate instead.
/* ── quotes ────────────────────────────────────────────────────────
   A quote request used to be two emails and nothing else. This is the record,
   and the place it gets answered: a price, a note, and a Razorpay payment link
   the customer can just pay — which arrives back as a real order through the
   payment_link.paid webhook. */

const quoteStatusLabel = {
  new: 'New', replied: 'Replied', paid: 'Paid', won: 'Won', lost: 'Lost',
};

async function loadQuotes() {
  const box = $('quotesList');
  if (!box) return;
  box.innerHTML = '';
  box.appendChild(el('p', 'admin-muted', 'Loading…'));

  const status = $('quoteFilter')?.value || '';
  let data;
  try {
    data = await api('/api/admin/quotes' + (status ? `?status=${encodeURIComponent(status)}` : ''));
  } catch (e) {
    box.innerHTML = '';
    box.appendChild(el('p', 'admin-muted', e.message));
    return;
  }

  const counts = data.counts || {};
  loadQuoteBadge(counts);
  const total = Object.values(counts).reduce((a, b) => a + b, 0);
  const cs = $('quoteCounts');
  if (cs) {
    cs.textContent = total
      ? Object.entries(counts).map(([k, n]) => `${quoteStatusLabel[k] || k}: ${n}`).join(' · ')
      : 'No quote requests yet.';
  }

  box.innerHTML = '';
  if (!data.quotes.length) {
    box.appendChild(el('p', 'admin-muted', status
      ? `No ${quoteStatusLabel[status] || status} quotes.`
      : 'No quote requests yet.'));
    return;
  }
  for (const q of data.quotes) box.appendChild(quoteCard(q));
}

function quoteCard(q) {
  const card = el('div', 'quote-card');

  const head = el('div', 'quote-head');
  head.append(
    el('strong', null, q.cust_name || '(no name)'),
    el('span', 'quote-status status-' + q.status, quoteStatusLabel[q.status] || q.status),
  );
  const meta = el('div', 'quote-meta');
  meta.textContent = `${q.receipt} · ${when(q.created_at)}`;
  head.appendChild(meta);
  card.appendChild(head);

  const who = el('div', 'quote-who');
  const mail = document.createElement('a');
  mail.href = 'mailto:' + q.cust_email;
  mail.textContent = q.cust_email;
  who.append(mail);
  if (q.cust_phone) who.append(el('span', null, ' · ' + q.cust_phone));
  card.appendChild(who);

  const facts = [
    q.ref_item ? ['About', q.ref_item] : null,
    q.type ? ['Type', q.type] : null,
    ['Qty', String(q.qty || 1)],
  ].filter(Boolean);
  const dl = el('div', 'quote-facts');
  for (const [k, v] of facts) {
    dl.append(el('span', 'qf-k', k), el('span', 'qf-v', v));
  }
  card.appendChild(dl);

  if (q.description) card.appendChild(el('div', 'quote-desc', q.description));

  // The uploaded model. It used to live only as a link inside one email, so
  // losing that email lost the thing the customer wanted printed.
  if (q.file_url) {
    const a = document.createElement('a');
    a.href = q.file_url;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    a.className = 'quote-file';
    a.textContent = '📎 ' + (q.file_name || 'attachment');
    card.appendChild(a);
  }

  // A paid quote whose order has nowhere to ship. A quote request never asks for
  // an address, so this is expected rather than broken - but it has to be chased
  // before anything goes in a box.
  if (q.needs_address) {
    card.appendChild(el('div', 'quote-warn',
      'Paid, but this order has no delivery address — ask the customer before shipping.'));
  }

  card.appendChild(q.quoted_paise != null ? quoteSent(q) : quoteReplyForm(q));

  if (q.status !== 'paid') {
    const actions = el('div', 'quote-actions');
    for (const [label, next] of [['Mark won', 'won'], ['Mark lost', 'lost']]) {
      if (q.status === next) continue;
      actions.appendChild(actionBtn(label, 'admin-btn-ghost', async () => {
        await api(`/api/admin/quotes/${q.id}`, {
          method: 'PATCH', body: JSON.stringify({ status: next }),
        });
        flash(`${q.receipt} marked ${next}.`);
        await loadQuotes();
      }));
    }
    card.appendChild(actions);
  }

  return card;
}

/* What was already sent. Shown instead of the form, because a second link for
   one job is the one thing this must not allow - the server refuses it too. */
function quoteSent(q) {
  const box = el('div', 'quote-sent');
  box.appendChild(el('div', 'quote-price', rupees(q.quoted_paise)));
  if (q.reply_note) box.appendChild(el('div', 'quote-note', q.reply_note));
  if (q.plink_url) {
    const a = document.createElement('a');
    a.href = q.plink_url;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    a.textContent = q.plink_url;
    a.className = 'quote-link';
    box.append(el('div', 'admin-muted', 'Payment link'), a);
  }
  if (q.plink_expires) {
    box.appendChild(el('div', 'admin-muted',
      q.status === 'paid' ? 'Paid.' : 'Valid until ' + onlyDate(q.plink_expires)));
  }
  return box;
}

function quoteReplyForm(q) {
  const form = el('div', 'quote-reply');

  const amtWrap = el('div', 'price-input');
  amtWrap.appendChild(el('span', null, '₹'));
  const amt = document.createElement('input');
  amt.type = 'text';
  amt.inputMode = 'decimal';
  amt.placeholder = 'Your price';
  amt.setAttribute('aria-label', 'Quoted amount for ' + q.receipt);
  amtWrap.appendChild(amt);

  const note = document.createElement('textarea');
  note.className = 'quote-note-input';
  note.rows = 3;
  note.maxLength = 3000;
  note.placeholder = 'What they get for it, timeline, anything they should know…';
  note.setAttribute('aria-label', 'Note to the customer for ' + q.receipt);

  const days = document.createElement('input');
  days.type = 'number';
  days.min = '1';
  days.max = '60';
  days.value = '7';
  days.className = 'quote-days';
  days.setAttribute('aria-label', 'Days until the payment link expires');

  const row = el('div', 'quote-reply-row');
  row.append(amtWrap, el('span', 'admin-muted', 'valid for'), days, el('span', 'admin-muted', 'days'));

  const send = actionBtn('Send quotation', 'admin-btn', async () => {
    const rupeeVal = Number(amt.value.trim());
    if (!Number.isFinite(rupeeVal) || rupeeVal <= 0) throw new Error('Enter a valid amount.');
    // This creates a LIVE payment link and emails it. Worth one confirmation:
    // the amount is typed by hand and there is no undo on a sent quotation.
    if (!confirm(`Send ${q.cust_name} a quote for ${rupees(Math.round(rupeeVal * 100))}?\n\n`
               + `This emails them a payment link they can pay immediately.`)) return;
    const out = await api(`/api/admin/quotes/${q.id}/reply`, {
      method: 'POST',
      body: JSON.stringify({
        amount_rupees: rupeeVal,
        note: note.value,
        expiry_days: parseInt(days.value, 10) || 7,
      }),
    });
    flash(out.emailed
      ? `Quotation sent to ${q.cust_email}.`
      : `Link created, but the email failed — copy it from the card.`, !out.emailed);
    await loadQuotes();
  });

  form.append(row, note, send);
  return form;
}

$('quoteFilter')?.addEventListener('change', loadQuotes);

function selectTab(panelId) {
  for (const tab of document.querySelectorAll('.admin-tab')) {
    const target = tab.dataset.panel;
    const active = target === panelId;
    tab.classList.toggle('active', active);
    tab.setAttribute('aria-selected', String(active));
    const panel = $(target);
    if (panel) panel.hidden = !active;
  }
}

for (const tab of document.querySelectorAll('.admin-tab')) {
  tab.addEventListener('click', () => {
    selectTab(tab.dataset.panel);
    if (tab.dataset.panel === 'quotesPanel') loadQuotes();
    if (tab.dataset.panel === 'activityPanel') loadActivity();
  });
}

boot();

/* ── reviews ───────────────────────────────────────────────────── */
async function loadReviews() {
  const box = $('reviewsList');
  if (!box) return;
  let data;
  try { data = await api('/api/admin/reviews'); }
  catch (e) { box.innerHTML = ''; box.appendChild(el('p', 'admin-muted', 'Could not load reviews: ' + e.message)); return; }
  box.innerHTML = '';
  if (!data.reviews.length) { box.appendChild(el('p', 'admin-muted', 'No reviews yet.')); return; }
  for (const r of data.reviews) {
    const row = el('div', 'coupon-row');
    const main = el('div', 'cr-main');
    main.appendChild(el('div', 'cr-code', '★'.repeat(r.rating) + '☆'.repeat(5 - r.rating) + '  ' + r.name));
    const tags = [r.product_name, new Date(r.created_at).toLocaleDateString('en-IN')];
    if (r.email_masked) tags.push(r.email_masked);
    if (r.verified) tags.push('verified buyer');
    if (r.source === 'owner') tags.push('added by you · ' + r.source_note);
    main.appendChild(el('div', 'cr-what', tags.join(' · ')));
    main.appendChild(el('p', 'admin-muted', r.body));
    row.appendChild(main);
    const actions = el('div', 'cr-state');
    const del = el('button', 'admin-btn admin-btn-danger', 'Delete');
    del.type = 'button';
    del.onclick = async () => {
      if (!confirm(`Delete ${r.name}'s review of ${r.product_name}? This can't be undone.`)) return;
      try { await api('/api/admin/reviews/' + r.id, { method: 'DELETE' }); flash('Review deleted.'); await loadReviews(); }
      catch (e) { flash(e.message, true); }
    };
    actions.appendChild(del);
    row.appendChild(actions);
    box.appendChild(row);
  }
}

function fillReviewProducts() {
  const sel = $('rvAddProduct');
  if (!sel || sel.options.length) return;
  for (const p of [...allProducts].filter((x) => x.slug).sort((a, b) => a.name.localeCompare(b.name))) {
    const o = document.createElement('option'); o.value = p.slug; o.textContent = p.name; sel.appendChild(o);
  }
}
$('tabReviews')?.addEventListener('click', fillReviewProducts);

$('rvAddForm')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    await api('/api/admin/reviews', { method: 'POST', body: JSON.stringify({
      slug: $('rvAddProduct').value, rating: Number($('rvAddRating').value),
      name: $('rvAddName').value, body: $('rvAddBody').value, source_note: $('rvAddNote').value,
    }) });
    flash('Review added.');
    $('rvAddForm').reset();
    await loadReviews();
  } catch (err) { flash(err.message, true); }
});

/* ── shoppers (src/activity.js) ────────────────────────────────── */
// One row per browser: how far they got, what's in their cart, when last seen.
// Everything is set with textContent — product names are owner-written, but the
// rule here is the same for every field.
const ACT_STAGE = {
  'browsing': 'Browsing', 'cart': 'Added to cart', 'checkout': 'At checkout',
  'pressed pay': 'Pressed Pay', 'paid': 'Paid',
  'cancelled': 'Order cancelled', 'refunded': 'Refunded', 'failed': 'Payment failed',
};
const ago = (t) => {
  const s = Math.max(0, Math.round((Date.now() - t) / 1000));
  if (s < 60) return 'just now';
  if (s < 3600) return Math.round(s / 60) + ' min ago';
  if (s < 86400) return Math.round(s / 3600) + ' h ago';
  return new Date(t).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });
};

let activityTimer = null;
async function loadActivity() {
  const box = $('activityList');
  if (!box) return;
  const hours = $('activityHours')?.value || '24';
  let data;
  // Rescheduled whether or not this load works: a blip must not stop the
  // auto-refresh for the rest of the time the tab stays open.
  clearTimeout(activityTimer);
  if (!$('activityPanel')?.hidden) activityTimer = setTimeout(loadActivity, 30000);
  try { data = await api('/api/admin/activity?hours=' + encodeURIComponent(hours)); }
  catch (e) { box.innerHTML = ''; box.appendChild(el('p', 'admin-muted', 'Could not load activity: ' + e.message)); return; }

  const badge = $('activityBadge');
  if (badge) { badge.textContent = data.summary.live; badge.hidden = !data.summary.live; }

  const sum = $('activitySummary');
  if (sum) {
    sum.innerHTML = '';
    for (const [k, label] of [['live', 'Here now'], ['visitors', 'Visitors'], ['carts', 'Added to cart'], ['checkouts', 'Reached checkout'], ['paid', 'Paid']]) {
      const c = el('div', 'act-stat');
      c.appendChild(el('strong', '', String(data.summary[k])));
      c.appendChild(el('span', '', label));
      sum.appendChild(c);
    }
  }
  const upd = $('activityUpdated');
  if (upd) upd.textContent = 'Updated ' + new Date().toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit' });

  box.innerHTML = '';
  if (!data.sessions.length) { box.appendChild(el('p', 'admin-muted', 'No shoppers in this period.')); }
  for (const s of data.sessions) {
    const row = el('div', 'coupon-row act-row' + (s.live ? ' is-live' : ''));
    const main = el('div', 'cr-main');
    const who = s.user ? (s.user.name || s.user.email) : 'Guest ' + s.sid.slice(0, 4);
    const head = el('div', 'cr-code');
    if (s.live) head.appendChild(el('span', 'act-live', 'LIVE'));
    head.appendChild(document.createTextNode(who + ' — ' + (ACT_STAGE[s.stage] || s.stage)));
    main.appendChild(head);
    const tags = ['last seen ' + ago(s.last_at)];
    if (s.receipt) tags.push('order ' + s.receipt + (s.order_status ? ' (' + s.order_status + ')' : ''));
    if (s.user && s.user.name && s.user.email) tags.push(s.user.email);
    main.appendChild(el('div', 'cr-what', tags.join(' · ')));
    if (s.cart.length) main.appendChild(el('p', 'admin-muted', 'In cart: ' + s.cart.map((c) => c.name + ' × ' + c.qty).join(', ')));
    if (s.viewed.length) main.appendChild(el('p', 'admin-muted', 'Looked at: ' + s.viewed.join(', ')));
    row.appendChild(main);
    box.appendChild(row);
  }

}
$('activityRefresh')?.addEventListener('click', loadActivity);
$('activityHours')?.addEventListener('change', loadActivity);

/* ── custom keychain print files ─────────────────────────────────── */
async function downloadPrint(orderId, pos, btn) {
  const label = btn.textContent;
  btn.disabled = true; btn.textContent = 'Building…';
  try {
    const job = await api(`/api/admin/orders/${encodeURIComponent(orderId)}/print/${pos}`);
    const getFont = (url) => fetch(url).then((r) => { if (!r.ok) throw new Error('font ' + r.status); return r.json(); });
    const [{ buildPrintFiles }, font, initialFont] = await Promise.all([
      import('/assets/js/kc-build.js'), getFont(job.font), job.initialFont ? getFont(job.initialFont) : null,
    ]);
    const files = await buildPrintFiles({ ...job, font, initialFont });
    for (let i = 0; i < files.length; i++) {
      // Safari keeps only the last of several downloads started at once, so a
      // split line's files go one at a time.
      if (i) await new Promise((r) => setTimeout(r, 1200));
      const f = files[i];
      const url = URL.createObjectURL(new Blob([f.bytes], { type: 'application/vnd.ms-package.3dmanufacturing-3dmodel+xml' }));
      const a = document.createElement('a');
      a.href = url; a.download = f.name; document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 60000);
    }
    btn.textContent = files.length > 1 ? `Downloaded ${files.length} files` : 'Downloaded';
  } catch (e) {
    btn.textContent = 'Failed — try again';
    alert('Could not build the print file: ' + (e?.message || e));
  } finally {
    btn.disabled = false;
    setTimeout(() => { btn.textContent = label; }, 4000);
  }
}
