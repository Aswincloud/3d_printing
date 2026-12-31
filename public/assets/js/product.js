/* Product detail page — the small amount of interactivity a static page needs.
 *
 * Deliberately NOT main.js. That file is 2,287 lines built around the homepage:
 * the grid, filters, lightbox, cart drawer, checkout modal and Razorpay flow.
 * A product page needs four things — swap the photo, change a quantity, add to
 * the cart, and hand off to checkout — and loading the whole homepage script to
 * get them would mean every product page carries code for a grid it does not
 * have.
 *
 * What it MUST share is the cart contract. The key, the shape and the quantity
 * cap are duplicated here as constants because there is no module system on
 * these pages; they are marked so a change to one is a change to both.
 */

// ── the cart contract, shared with main.js ────────────────────────
// MUST match main.js and MAX_QTY / MAX_PERSONALISATION in src/shop.js. If these
// drift, an item added here becomes invisible or over-quantity in the drawer.
//
// Lines are { id, qty, pz }. `pz` is what to print on a personalised item. This
// page does not render a field for it — the cart drawer and the checkout summary
// both do — but it must PRESERVE one that is already there, or adding a second
// item from a product page would silently wipe the name off the first.
const CART_KEY = 'ap_cart';
const MAX_QTY = 100;
const MAX_PZ = 120;

function readCart() {
  try {
    const raw = JSON.parse(localStorage.getItem(CART_KEY) || '[]');
    if (!Array.isArray(raw)) return [];
    // Same normalisation main.js does: coalesce duplicate ids and clamp, so a
    // hand-edited localStorage cannot produce a cart the server will reject.
    const seen = new Map();
    for (const it of raw) {
      const id = typeof it?.id === 'string' ? it.id : '';
      const qty = parseInt(it?.qty, 10);
      if (!id || !Number.isFinite(qty) || qty < 1) continue;
      const prev = seen.get(id);
      const pz = typeof it?.pz === 'string' ? it.pz.slice(0, MAX_PZ) : '';
      seen.set(id, {
        qty: Math.min(MAX_QTY, (prev?.qty || 0) + qty),
        // Preserved, never authored here: dropping it would wipe the name off an
        // item already in the cart the moment a second one is added.
        pz: prev?.pz || pz,
      });
    }
    return [...seen].map(([id, line]) => ({ id, qty: line.qty, pz: line.pz }));
  } catch {
    return [];
  }
}

// The nav cart badge. This page cannot open the cart — the drawer lives in
// main.js — so the badge's whole job is to say "there is something in there,
// and here is the way to it".
//
// Read from localStorage rather than /api/me/cart: a guest's cart only exists
// here, and a signed-in customer's is merged on the homepage anyway. Getting the
// count slightly stale is better than a request on every product page.
function syncCartBadge() {
  const badge = document.getElementById('pdpCartBadge');
  if (!badge) return;
  // Counts only what the homepage drawer will show, matching cartCount() in
  // main.js: a line whose product has left the catalogue is ignored, or the badge
  // here promises more than the drawer the link leads to.
  //
  // catalogueIds is null until the /api/products call this page already makes
  // resolves; until then count everything, because a number briefly too high
  // beats a badge reading 0 over a cart with things in it.
  const cart = readCart();
  const counted = catalogueIds
    ? cart.filter((it) => catalogueIds.has(it.id))
    : cart;
  const n = counted.reduce((sum, it) => sum + (Number(it.qty) || 0), 0);
  badge.textContent = String(n);
  // Hidden rather than showing "0": an empty cart has nothing to advertise, and
  // a zero badge reads as a broken one.
  badge.hidden = n === 0;
}

function writeCart(cart) {
  try {
    localStorage.setItem(CART_KEY, JSON.stringify(cart));
  } catch { /* private mode, quota — the add just does not persist */ }
}

// ── the account's copy ────────────────────────────────────────────
// main.js stamps localStorage with the account the cart belongs to once a
// sign-in has adopted it (ap_cart_owner), and from then on treats the ACCOUNT
// as the source of truth: on every homepage load it fetches the account cart
// and replaces the local copy. So an add made here, written only to
// localStorage, would be wiped the moment the customer opened the cart —
// Murugan in the cart, Spiderman added on its page, badge says 2, cart drawer
// shows Murugan only. Reported 2026-09-26. (Before the refresh-doubling fix the
// homepage re-merged the local copy on every load, which carried the add over
// by accident while doubling everything else.)
//
// So: PUT the whole cart to the account after every edit here, exactly as
// main.js does. The dirty flag goes on BEFORE the request and comes off only on
// success; if the page is left mid-flight or the PUT fails, the homepage sees
// the flag and pushes the local copy up instead of replacing it.
const CART_OWNER_KEY = 'ap_cart_owner';
const CART_DIRTY_KEY = 'ap_cart_dirty';
let pendingSync = null;

function syncCartUp(cart) {
  let owner = null;
  try { owner = localStorage.getItem(CART_OWNER_KEY); } catch { return null; }
  if (!owner) return null;                 // a guest's cart stays local until sign-in merges it
  try { localStorage.setItem(CART_DIRTY_KEY, '1'); } catch { /* ignore */ }
  const p = fetch('/api/me/cart', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ items: cart.map((it) => ({ product_id: it.id, qty: it.qty, personalisation: it.pz || '' })) }),
  })
    .then((res) => { if (res.ok) { try { localStorage.removeItem(CART_DIRTY_KEY); } catch { /* ignore */ } } })
    .catch(() => { /* the flag stays; the homepage retries */ })
    .finally(() => { if (pendingSync === p) pendingSync = null; });
  pendingSync = p;
  return p;
}

// Give an in-flight sync a moment to land before handing off to the homepage,
// which will otherwise read the account cart before this edit reached it.
// Bounded: a slow network must not trap the customer on this page.
const settled = () => Promise.race([pendingSync || Promise.resolve(), new Promise((r) => setTimeout(r, 1500))]);

// ── page state ────────────────────────────────────────────────────
const el = (id) => document.getElementById(id);

// The product id is not in the markup — the page is rendered from a slug, and
// the cart keys on id. Fetched once from the catalogue, which is already cached
// at the edge, rather than embedding an id in the HTML that could go stale
// against a re-created product.
let productId = null;
const slug = location.pathname.startsWith('/p/')
  ? decodeURIComponent(location.pathname.slice(3)).replace(/\/+$/, '')
  : '';

// Every id the catalogue currently lists, captured from the fetch this page
// already makes. Null until it resolves, which is how syncCartBadge() knows the
// difference between "no products" and "not known yet".
let catalogueIds = null;

async function resolveProductId() {
  if (productId || !slug) return productId;
  try {
    const res = await fetch('/api/products');
    if (!res.ok) return null;
    const data = await res.json();
    const list = data.products || [];
    catalogueIds = new Set(list.map((p) => p.id).filter(Boolean));
    const hit = list.find((p) => p.slug === slug);
    productId = hit?.id || null;
  } catch { /* offline; the buttons report failure below */ }
  return productId;
}

// Warm it up so the first click does not wait on a round trip. Also what fills
// catalogueIds, so the badge is re-synced once it lands — the first paint counts
// every line, this corrects it.
resolveProductId().then(syncCartBadge);

// ── gallery ───────────────────────────────────────────────────────
// Only present when a product has more than one image, which is one product of
// 59 today — hence the null guard rather than an assumption.
for (const thumb of document.querySelectorAll('.pdp-thumb')) {
  thumb.addEventListener('click', () => {
    const hero = el('pdpHero');
    if (!hero) return;
    hero.src = thumb.dataset.full;
    for (const t of document.querySelectorAll('.pdp-thumb')) t.classList.remove('is-active');
    thumb.classList.add('is-active');
  });
}

// ── zoom ──────────────────────────────────────────────────────────
//
// Grid clicks navigate to this page now instead of opening the old lightbox, so
// this is the only place left to see a photo full size. Kept minimal on purpose:
// the grid's lightbox carried prev/next and buy controls because it WAS the
// product view, and this page already has all of that.
const zoom = el('pdpZoom');
const zoomImg = el('pdpZoomImg');

function openZoom() {
  const hero = el('pdpHero');
  if (!zoom || !zoomImg || !hero) return;
  zoomImg.src = hero.src;
  zoom.hidden = false;
  // Stop the page behind from scrolling under the overlay.
  document.body.style.overflow = 'hidden';
  el('pdpZoomClose')?.focus();
}

function closeZoom() {
  if (!zoom) return;
  zoom.hidden = true;
  document.body.style.overflow = '';
  // Return focus to what opened it, or a keyboard user is dumped at the top of
  // the document with no idea where they were.
  el('pdpZoomOpen')?.focus();
}

el('pdpZoomOpen')?.addEventListener('click', openZoom);
el('pdpZoomClose')?.addEventListener('click', closeZoom);

// Click the backdrop to close, but not the photo itself — clicking the thing you
// just asked to see closing it is a small, constant annoyance.
zoom?.addEventListener('click', (e) => {
  if (e.target === zoom) closeZoom();
});

document.addEventListener('keydown', (e) => {
  if (!zoom || zoom.hidden) return;
  if (e.key === 'Escape') closeZoom();
  // aria-modal says the page behind is out of reach; Tab used to walk straight
  // into it, behind the photo. Close is the dialog's only control, so holding
  // focus there is the whole of the containment.
  if (e.key === 'Tab') { e.preventDefault(); el('pdpZoomClose')?.focus(); }
});

// ── quantity ──────────────────────────────────────────────────────
const qtyInput = el('pdpQty');
const readQty = () => {
  const n = parseInt(qtyInput?.value, 10);
  return Number.isFinite(n) && n >= 1 ? Math.min(MAX_QTY, n) : 1;
};
const setQty = (n) => { if (qtyInput) qtyInput.value = String(Math.min(MAX_QTY, Math.max(1, n))); };

el('pdpMinus')?.addEventListener('click', () => setQty(readQty() - 1));
el('pdpPlus')?.addEventListener('click', () => setQty(readQty() + 1));
// Normalise on blur so a pasted "abc" or "999" becomes something the cart can
// hold, rather than silently reverting at add time.
qtyInput?.addEventListener('blur', () => setQty(readQty()));

// ── add to cart ───────────────────────────────────────────────────
async function addToCart(qty) {
  const id = await resolveProductId();
  if (!id) return false;
  // Bought only as a design, from the designer (see the same rule in main.js).
  if (location.pathname.replace(/\/+$/, '') === '/p/custom-name-keychain') { location.href = '/keychain'; return false; }

  const cart = readCart();
  const line = cart.find((it) => it.id === id);
  if (line) line.qty = Math.min(MAX_QTY, line.qty + qty);
  else cart.push({ id, qty });
  writeCart(cart);
  syncCartBadge();
  syncCartUp(cart);
  window.apTrack?.('cart_add', { product_id: id, qty: cart.find((it) => it.id === id).qty });
  return true;
}

const addBtn = el('pdpAdd');
addBtn?.addEventListener('click', async () => {
  const label = addBtn.textContent;
  addBtn.disabled = true;
  const ok = await addToCart(readQty());
  if (!ok) {
    addBtn.textContent = 'Could not add';
    setTimeout(() => { addBtn.textContent = label; addBtn.disabled = false; }, 1600);
    return;
  }
  addBtn.textContent = 'Added ✓';
  addBtn.classList.add('is-done');
  setTimeout(() => {
    addBtn.textContent = label;
    addBtn.classList.remove('is-done');
    addBtn.disabled = false;
  }, 1400);
});

// ── buy now ───────────────────────────────────────────────────────
//
// Checkout and the whole Razorpay flow live in main.js, so this hands off to the
// homepage rather than reimplementing them — the payment path is the one thing
// in this codebase that must have exactly one implementation.
//
// What it must NOT do is flatten the two meanings of "buy now". With an empty
// cart it is unambiguous. With other things in the cart it could mean this one
// piece or the whole basket, and guessing wrong either overcharges someone or
// silently drops the rest of their order, so the customer is asked. The grid
// lightbox has asked that question since the shop launched; a product page that
// just added-and-charged-everything would be a regression in the checkout path,
// which is the worst place in the site to have one.
//
// BUY_NOW_KEY is how "just this" survives the navigation. sessionStorage rather
// than a URL parameter: the intent is single-use and tab-local, and a URL
// carrying item ids would be shareable, bookmarkable and forgeable. Being
// client-side changes no threat model — priceCart prices whatever ids the
// payload carries, server-side, exactly as it does for the cart itself.
const BUY_NOW_KEY = 'ap_buynow';

function handOffToCheckout(items) {
  if (items) {
    try {
      sessionStorage.setItem(BUY_NOW_KEY, JSON.stringify(items));
    } catch {
      // Private mode or quota. Falling through would charge for the whole cart
      // when the customer asked for one item, so refuse rather than overcharge.
      return false;
    }
  }
  // The contract stays synchronous for the callers (they branch on the boolean);
  // only the navigation waits for a sync still in flight.
  settled().then(() => { location.href = '/#checkout'; });
  return true;
}

// The cart link is a plain anchor to the homepage drawer. If an add is still on
// its way to the account, hold the click for it — the drawer is going to show
// the account's cart.
el('pdpCartLink')?.addEventListener('click', (e) => {
  if (!pendingSync) return;
  e.preventDefault();
  const href = e.currentTarget?.getAttribute('href') || '/#cart';
  settled().then(() => { location.href = href; });
});

const buyBtn = el('pdpBuy');
const choiceBox = el('pdpBuyChoice');

function closeChoice() {
  if (choiceBox) choiceBox.hidden = true;
  if (buyBtn) { buyBtn.disabled = false; buyBtn.textContent = 'Buy now'; }
}

buyBtn?.addEventListener('click', async () => {
  const id = await resolveProductId();
  if (!id) {
    buyBtn.textContent = 'Try again';
    return;
  }
  const qty = readQty();
  const others = readCart().filter((it) => it.id !== id);

  if (!others.length) {
    // Nothing to confuse it with: add and check the cart out, one code path,
    // same as the cart button.
    buyBtn.disabled = true;
    buyBtn.textContent = 'Opening…';
    if (!(await addToCart(qty))) { closeChoice(); buyBtn.textContent = 'Try again'; return; }
    handOffToCheckout(null);
    return;
  }

  const otherCount = others.reduce((n, it) => n + it.qty, 0);
  const text = el('pdpBuyChoiceText');
  if (text) {
    text.textContent = `Your cart already has ${otherCount} other item` +
      (otherCount === 1 ? '' : 's') + '. Check out just this one, or all ' +
      (otherCount + qty) + '?';
  }
  if (choiceBox) {
    choiceBox.hidden = false;
    // Scroll it to the middle of the viewport, for two reasons found by measuring
    // at 390px rather than by guessing.
    //
    // The chat bubble is fixed to the bottom-right at z-index 2147483000 and is
    // 64px square. At 390px the prompt rendered exactly there, and the bubble
    // covered the label of "Everything in cart" — the more expensive of the two
    // options, which is the worst one to obscure. Out-z-indexing a third-party
    // widget at that value is not a fight worth having; moving the question away
    // from the corner it squats in costs nothing.
    //
    // And the prompt can open below the fold on a small screen, which would look
    // like the button had simply done nothing.
    choiceBox.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }
  el('pdpChoiceJustThis')?.focus();
});

el('pdpChoiceJustThis')?.addEventListener('click', async () => {
  const id = await resolveProductId();
  if (!id) return;
  // Same rule as addToCart above: the keychain is bought as a design, and the
  // server refuses the blank product, so this would open a checkout that fails.
  if (location.pathname.replace(/\/+$/, '') === '/p/custom-name-keychain') { location.href = '/keychain'; return; }
  if (choiceBox) choiceBox.hidden = true;
  // The cart is left exactly as it was. Deliberately does NOT call addToCart:
  // adding then charging only that line would leave the item sitting in the cart
  // after it had already been paid for.
  if (!handOffToCheckout([{ id, qty: readQty() }])) {
    if (buyBtn) buyBtn.textContent = 'Try again';
  }
});

el('pdpChoiceEverything')?.addEventListener('click', async () => {
  if (choiceBox) choiceBox.hidden = true;
  if (buyBtn) { buyBtn.disabled = true; buyBtn.textContent = 'Opening…'; }
  if (!(await addToCart(readQty()))) {
    closeChoice();
    if (buyBtn) buyBtn.textContent = 'Try again';
    return;
  }
  handOffToCheckout(null);
});

// Escape and a click outside dismiss the question without choosing, so it is not
// a trap. Merged into the zoom keydown handler below would couple two unrelated
// overlays; a separate listener is fine here because they are never both open.
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && choiceBox && !choiceBox.hidden) closeChoice();
});

/* ── asking for a quote ────────────────────────────────────────────
   Both quote links carry data-quote and an href to the homepage form. The href
   is the no-JS path and stays honest; when quote-modal.js is present the click
   is intercepted so the question is asked here, over the photo and the specs the
   person is actually looking at, rather than after a page load that throws all
   of that away.

   Delegated from the document because both links live in markup generated by
   src/pdp.js and only one of the two exists on any given page. */
document.addEventListener('click', (e) => {
  const link = e.target.closest('[data-quote]');
  if (!link) return;
  if (typeof window.openQuoteModal !== 'function') return;   // href takes over
  e.preventDefault();
  window.openQuoteModal({
    name: link.dataset.quoteName || '',
    image: link.dataset.quoteImage || '',
  });
});

// The badge reflects a cart this page did not necessarily fill — the visitor may
// have added things on the homepage and followed a link here. So it is synced on
// load, not only after an add.
syncCartBadge();

// And again when another tab changes the cart. Cheap, and it stops the badge
// disagreeing with the drawer after someone empties the cart in the tab they left
// open on the homepage.
window.addEventListener('storage', (e) => {
  if (e.key === CART_KEY) syncCartBadge();
});

// ── reviews ───────────────────────────────────────────────────────
// Posts to /api/reviews and shows the new review at the top of the list. The
// verified badge comes back from the server, never from the page.
(function reviewForm() {
  const form = document.getElementById('rvForm');
  if (!form) return;
  const msg = document.getElementById('rvMsg');
  const list = document.getElementById('rvList');
  const say = (t, cls) => { msg.textContent = t; msg.className = 'rv-msg' + (cls ? ' ' + cls : ''); };

  // Signed in: fill the name from the account and say how the review will be
  // shown. The masked email on the review is added by the server from the
  // session; this only previews it.
  const mask = (e) => {
    const s = String(e || '').trim().toLowerCase(); const at = s.lastIndexOf('@');
    if (at < 1 || at === s.length - 1) return '';
    const l = s.slice(0, at), d = s.slice(at + 1);
    if (l.length <= 2) return `${l[0]}*@${d}`;
    return `${l.slice(0, 2)}${'*'.repeat(Math.min(Math.max(l.length - 3, 1), 5))}${l.slice(-1)}@${d}`;
  };
  fetch('/api/me', { credentials: 'same-origin' }).then((r) => r.json()).then((me) => {
    if (!me || !me.signedIn) return;
    const nameIn = form.querySelector('input[name="name"]');
    if (nameIn && !nameIn.value && me.name) nameIn.value = me.name;
    const as = document.getElementById('rvAs');
    const m = mask(me.email);
    if (as && m) { as.textContent = `Posting as ${m} — shown on your review with the middle hidden.`; as.hidden = false; }
  }).catch(() => {});
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(form);
    const rating = Number(fd.get('rating'));
    if (!rating) { say('Choose a star rating.', 'err'); return; }
    const btn = form.querySelector('button[type="submit"]');
    btn.disabled = true; say('Posting…');
    try {
      const res = await fetch('/api/reviews', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ slug: form.dataset.slug, rating, name: fd.get('name'), body: fd.get('body'), website: fd.get('website') }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Could not post your review.');
      const r = data.review;
      if (r && list) {
        const li = document.createElement('li'); li.className = 'rv-item';
        const head = document.createElement('div'); head.className = 'rv-head';
        const stars = document.createElement('span'); stars.className = 'rv-stars'; stars.textContent = '★'.repeat(r.rating);
        const off = document.createElement('span'); off.className = 'rv-off'; off.textContent = '★'.repeat(5 - r.rating); stars.appendChild(off);
        const name = document.createElement('b'); name.className = 'rv-name'; name.textContent = r.name;
        head.append(stars, ' ', name);
        if (r.email_masked) { const em = document.createElement('span'); em.className = 'rv-email'; em.textContent = r.email_masked; head.append(' ', em); }
        if (r.verified) { const b = document.createElement('span'); b.className = 'rv-badge'; b.textContent = '✓ Verified buyer'; head.append(' ', b); }
        const body = document.createElement('p'); body.className = 'rv-body'; body.textContent = r.body;
        li.append(head, body); list.prepend(li);
      }
      // Keep the summary in step with the list: count, average, stars.
      const sum = document.getElementById('rvSummary');
      if (sum && r) {
        const count = Number(sum.dataset.count || 0) + 1;
        const total = Number(sum.dataset.sum || 0) + r.rating;
        sum.dataset.count = String(count); sum.dataset.sum = String(total);
        const avg = Math.round((total / count) * 10) / 10;
        const full = Math.round(avg);
        sum.classList.remove('rv-empty');
        sum.textContent = '';
        const st = document.createElement('span'); st.className = 'rv-stars'; st.textContent = '★'.repeat(full);
        const off = document.createElement('span'); off.className = 'rv-off'; off.textContent = '★'.repeat(5 - full); st.appendChild(off);
        const b = document.createElement('b'); b.textContent = avg.toFixed(1);
        sum.append(st, ' ', b, ` out of 5 · ${count} review${count === 1 ? '' : 's'}`);
      }
      form.reset(); say('Thanks — your review is posted.', 'ok');
    } catch (err) {
      say(err.message, 'err');
    } finally { btn.disabled = false; }
  });
})();

// A product page open is a view. Resolved through the same lookup as Add to cart.
resolveProductId().then((id) => { if (id) window.apTrack?.('view', { product_id: id }); }).catch(() => {});
