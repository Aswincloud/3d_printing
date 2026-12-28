// Catalogue reads and the money maths.
//
// The amount functions live here rather than in the order handler because
// they're the part that must be unit-testable in isolation: they are the only
// thing standing between a tampered cart and a wrong charge.

import { json, now } from "./lib.js";
import { applyCoupon, couponScope } from "./coupons.js";
import { isDesignId, parseDesign, designPrice, designSummary, KEYCHAIN_SLUG } from "./keychain.js";
// Shared with the dashboard's unlisted-photos panel, so a synthesised card and
// the admin form suggest the same name for the same file.
import { suggestName } from "./admin.js";
import { galleryImages, readExtraImages } from "./gallery.js";

// ── products ──────────────────────────────────────────────────────
// Public listing. Only visible rows, and deliberately no internal columns.
//
// Returns two kinds of card:
//
//   1. Product rows, as always. price_paise > 0 means buyable; 0 means the photo
//      is in the shop but not priced yet.
//   2. SYNTHESISED cards for photos in assets/images.json that no product row
//      points at — pushed but never listed.
//
// (2) is what makes "push a photo and it appears" work. Doing it at request time
// rather than in a migration is the point: a migration runs once, and the whole
// value here is that FUTURE photos appear without anyone doing anything.
// THE CATALOGUE ORDER. Four keys, each earning its place:
//
//   pinned DESC    what Aswin has chosen to lead with, from the shop itself.
//   created_at DESC  newest work first. This is a made-to-order shop and new
//                  pieces are added constantly; burying today's print under a
//                  batch from three weeks ago is the wrong default.
//   (sort = 0)     rows with a hand-set `sort` after rows without one, WITHIN a
//                  batch. The 49 curated products all carry one timestamp, so
//                  this keeps their chosen sequence intact rather than
//                  scrambling it alphabetically.
//   sort, name     the curated sequence itself, then a stable alphabetical
//                  tie-break so the order never depends on row insertion order.
//
// The same clause is in adminListProducts(), so the dashboard and the shop agree
// about what "first" means.
export async function listProducts(env) {
  const { results } = await env.DB.prepare(
    `SELECT id, slug, name, description, price_paise, image, images, category, sort,
            personalise_label, personalise_required, pinned, compare_at_paise
       FROM products WHERE visible = 1
      ORDER BY pinned DESC, created_at DESC, (sort = 0), sort ASC, name ASC`
  ).all();

  const rows = results || [];

  // The manifest carries a content hash per photo. Appending it as ?v= makes every
  // image URL change when its bytes change, which is what lets cacheImages() in
  // index.js hand out an immutable year-long cache with no risk of a stale photo —
  // see the note there. Read once here and passed down, rather than fetched twice.
  const manifest = await readImageManifest(env);
  const version = new Map(
    (manifest?.images || []).filter((i) => i.hash).map((i) => [i.file, i.hash]));

  const products = rows.map((r) => stampVersion(shape(r), version));

  // Ordering: pinned first, then buyable, then priced-at-zero, then synthesised.
  //
  // Someone browsing a shop should meet the things they can actually buy before
  // the things they have to ask about. Within each group the existing
  // sort/name order from the query is preserved.
  //
  // Pin is the OUTER key, above the buyable split. A pin has to mean the top of
  // the page or it isn't a pin — including for an unpriced piece Aswin wants
  // people to ask about, which is a legitimate thing to lead with.
  products.sort((a, b) =>
    Number(b.pinned) - Number(a.pinned) ||
    Number(a.quote_only) - Number(b.quote_only));

  return json({
    products: [...products, ...(await synthesised(env, rows, manifest, version))],
    shipping: shippingConfig(env),
    // Absent when there is nothing live to advertise, so the banner has nothing
    // to render rather than rendering something stale.
    promo: await featuredPromo(env),
    // Live and upcoming sales, for the "Offers" menu.
    sales: await salesCalendar(env),
  });
}

// ── the featured promo, for the homepage banner ───────────────────
//
// READ FROM THE COUPON ROW, never hardcoded. A banner is a promise: if it says
// 10% off and checkout disagrees, the customer is the one who finds out. So the
// terms shown are computed from the same row priceCart() will apply, and the
// banner simply does not render if the code is not usable right now.
//
// PROMO_CODE names which coupon to feature — config, so featuring a different one
// is a wrangler.toml edit rather than a deploy of new logic. Unset means no
// banner, which is also how you turn it off without touching the coupon itself.
//
// Every reason a code could fail is checked here rather than trusted: paused,
// expired, or out of uses. Aswin pausing WELCOME10 in the dashboard takes the
// banner down on its own, with nothing else to remember.
const PROMO_COLUMNS = `id, code, kind, value, min_order_paise, max_discount_paise, expires_at,
  max_uses, uses, active, once_per_customer, starts_at, occasion, gift_min_paise, gift_text`;

// Usable right now, as a storewide percent/fixed code: the same conditions
// applyCoupon() enforces, so nothing is advertised that checkout would refuse.
async function promoUsable(env, row, t) {
  if (!row || !row.active) return false;
  if (row.starts_at && row.starts_at > t) return false;
  if (row.expires_at && row.expires_at <= t) return false;
  if (row.max_uses !== null && row.uses >= row.max_uses) return false;
  // Only percentage and fixed codes have terms worth putting on a banner; a
  // shipping code's value is already covered by the free-shipping note.
  if (row.kind !== "percent" && row.kind !== "fixed") return false;
  // A code limited to certain products is not a storewide promise, and the
  // banner has no room to say which products. It simply does not run for one.
  return !(await couponScope(env, row.id)).length;
}

const promoShape = (row, label) => ({
  code: row.code,
  kind: row.kind,
  value: row.value,
  max_discount_paise: row.max_discount_paise ?? null,
  min_order_paise: row.min_order_paise || 0,
  // A display hint, so the banner can say "one use per customer" rather than
  // the customer discovering it at checkout.
  once_per_customer: Boolean(row.once_per_customer),
  // The occasion ("🪔 Diwali deals"), shown before the terms and as the homepage
  // offer's kicker. A promo with one is a SALE and gets the full offer section.
  label,
  // "Ends 30 Nov". Null for a code that never expires: no deadline is shown.
  expires_at: row.expires_at || null,
  starts_at: row.starts_at || null,
  // The sale's free gift: { min_paise, text } or null. Applies to ANY order whose
  // amount paid reaches min_paise while the sale is live — the banner promises it
  // for "orders above ₹999", not for using the code. See saleGift().
  gift: row.gift_min_paise > 0 && String(row.gift_text || "").trim()
    ? { min_paise: row.gift_min_paise, text: String(row.gift_text).replace(/\s+/g, " ").trim().slice(0, 80) }
    : null,
});

// The gift an order of `totalPaise` (what the customer pays) earns right now,
// or null. The live sale's gift only — featuredPromo decides which sale is live.
export async function saleGift(env, totalPaise) {
  const promo = await featuredPromo(env);
  const g = promo?.label ? promo.gift : null;
  return g && Number(totalPaise) >= g.min_paise ? g.text : null;
}

// The promo to feature right now:
//   1. a live SALE — a coupon with an occasion whose dates cover now. Sales
//      follow the calendar on their own (DIWALI26 → NEWYEAR27 → PONGAL27); the
//      one ending soonest wins if two overlap;
//   2. otherwise PROMO_CODE (an always-on code like WELCOME10), labelled only by
//      PROMO_LABEL if that names it.
export async function featuredPromo(env) {
  const t = now();
  const { results } = await env.DB.prepare(
    `SELECT ${PROMO_COLUMNS} FROM coupons
      WHERE occasion IS NOT NULL AND occasion != '' AND active = 1
        AND (starts_at IS NULL OR starts_at <= ?) AND (expires_at IS NULL OR expires_at > ?)
      ORDER BY COALESCE(expires_at, 9e15), code`
  ).bind(t, t).all();
  for (const row of results || []) {
    if (await promoUsable(env, row, t)) return promoShape(row, cleanLabel(row.occasion));
  }

  const code = String(env.PROMO_CODE || "").trim();
  if (!code) return null;
  const row = await env.DB.prepare(`SELECT ${PROMO_COLUMNS} FROM coupons WHERE code = ?`).bind(code).first();
  if (!(await promoUsable(env, row, t))) return null;
  return promoShape(row, cleanLabel(row.occasion) || promoLabel(env, row.code));
}

// Every sale that is live or still to come, soonest first, for the "Offers"
// menu. Only coupons the owner gave an occasion — announced on purpose, codes
// and all. Ended, paused or product-scoped ones are left out.
export async function salesCalendar(env) {
  const t = now();
  const { results } = await env.DB.prepare(
    `SELECT ${PROMO_COLUMNS} FROM coupons
      WHERE occasion IS NOT NULL AND occasion != '' AND active = 1
        AND (expires_at IS NULL OR expires_at > ?)
      ORDER BY COALESCE(starts_at, 0), code LIMIT 12`
  ).bind(t).all();
  const out = [];
  for (const row of results || []) {
    // Usable at its own start (or now): same rules, judged when it begins.
    if (!(await promoUsable(env, row, Math.max(t, row.starts_at || 0)))) continue;
    out.push({ ...promoShape(row, cleanLabel(row.occasion)), live: !row.starts_at || row.starts_at <= t });
  }
  return out;
}

const cleanLabel = (s) => String(s || "").replace(/\s+/g, " ").trim().slice(0, 40);

// PROMO_LABEL is "CODE:label" — the label names the coupon it was written for,
// and shows only while THAT coupon is featured. Re-featuring another code later
// (WELCOME10 after Diwali) can never carry "Diwali deals" with it. Cleaned to one
// short plain-text line (it is set with textContent / setInnerContent).
export function promoLabel(env, code) {
  const raw = String(env.PROMO_LABEL || "");
  const i = raw.indexOf(":");
  if (i < 1) return "";
  if (raw.slice(0, i).trim().toUpperCase() !== String(code || "").trim().toUpperCase()) return "";
  return raw.slice(i + 1).replace(/\s+/g, " ").trim().slice(0, 40);
}

// Photos with no product row, as quote-only cards.
//
// `id: null` is deliberate and load-bearing. These have no database row, so
// there is nothing to add to a cart even if the frontend tried: the cart keys on
// product id, priceCart looks the id up in `products`, and null resolves to
// nothing. The card is a picture and a quote button, not a half-built product.
async function synthesised(env, rows, manifest, version) {
  if (!manifest) return [];

  // Every path the catalogue already uses — primary image AND each entry of the
  // comma-separated `images` column. Without the second, a photo used only as a
  // secondary view of an existing product would be synthesised as a separate
  // card: the same object appearing twice, once buyable and once not.
  const used = new Set();
  for (const r of rows) {
    const add = (p) => { const f = String(p || "").trim(); if (f) used.add(f.replace(/^.*\//, "")); };
    add(r.image);
    for (const extra of String(r.images || "").split(",")) add(extra);
  }

  // Hidden products count as used too, or hiding one would resurrect it as a
  // synthesised card on the very next request — the opposite of what hiding
  // means. This query is separate from the visible one above precisely because
  // that one filters them out.
  const { results: hidden } = await env.DB.prepare(
    `SELECT image, images FROM products WHERE visible = 0`
  ).all();
  for (const r of hidden || []) {
    const add = (p) => { const f = String(p || "").trim(); if (f) used.add(f.replace(/^.*\//, "")); };
    add(r.image);
    for (const extra of String(r.images || "").split(",")) add(extra);
  }

  // Spare views of things already on sale. A card each would show the same object
  // again as a separate "Price on request" piece.
  const extras = await readExtraImages(env);

  return manifest.images
    .filter((i) => !used.has(i.file) && !extras.has(i.file))
    .map((i) => ({
      // No row, no id, no slug — so no product page and no cart entry.
      id: null,
      slug: null,
      name: suggestName(i.file) || "Custom piece",
      description: "",
      price_paise: 0,
      quote_only: true,
      // No row means nothing to pin. Stated rather than left undefined so every
      // card the API returns has the same shape.
      pinned: false,
      compare_at_paise: null,
      // Versioned like the real products, off the same manifest entry — a
      // synthesised card shows a real photo and should earn the same immutable
      // cache. No hash means no ?v=, which falls back to the short cache.
      image: i.hash ? `assets/images/${i.file}?v=${i.hash}` : `assets/images/${i.file}`,
      images: [],
      category: "",
    }));
}

// Every photo that exists, committed or uploaded — see gallery.js. This was a
// near-duplicate of the reader in admin.js; both now share one implementation,
// so an R2 photo appears as a synthesised card and gets its ?v= hash without
// either file needing to know R2 is involved.
//
// Any failure yields no synthesised cards, which degrades to today's behaviour
// rather than breaking the shop.
const readImageManifest = (env) => galleryImages(env);

// `images` is stored comma-separated; the API hands back an array so the
// frontend never has to know that.
// Appends the content hash to an image path, so the URL identifies its contents.
//
// Leaves the path alone when the photo has no hash — a file in the database but
// missing from the manifest. That combination then gets the SHORT cache in index.js
// rather than an immutable one, which is the safe way round.
function stampVersion(p, version) {
  const file = String(p.image || "").replace(/^.*\//, "");
  const h = version.get(file);
  if (h) p.image = `${p.image}?v=${h}`;
  return p;
}

function shape(r) {
  return {
    id: r.id,
    slug: r.slug,
    name: r.name,
    description: r.description || "",
    price_paise: r.price_paise,
    // 0 means "not priced yet", not "free". Surfaced as a flag so the frontend
    // reads intent rather than inferring meaning from a magic number — and so
    // that a future real change to the sentinel touches one line.
    //
    // Enforced server-side in priceCart(): a quote_only product cannot be
    // bought, whatever the UI does.
    quote_only: !(r.price_paise > 0),
    image: r.image,
    images: r.images ? r.images.split(",").filter(Boolean) : [],
    category: r.category || "",
    // What this product asks the buyer for, and whether an answer is needed.
    // An empty label means it asks nothing, which is how the cart and checkout
    // decide whether to render a field at all. Sent as a flag rather than
    // inferred from the description text, for the same reason quote_only is.
    //
    // Advisory: priceCart() re-reads both from the row and refuses the order
    // itself, so a client that ignores these gets a 400 rather than a free pass.
    personalise_label: r.personalise_label || "",
    personalise_required: Boolean(r.personalise_required),
    // Drives the "Featured" badge, and the pin toggle an admin sees in its place.
    // Not sensitive: it is already readable from the order of the grid.
    pinned: Boolean(r.pinned),
    // A real former price, set by the owner — never computed. See migration 0022
    // for why: the multiplier this replaces was a fabricated reference price.
    //
    // Exposed ONLY when it is a genuine reduction. Both clauses matter:
    //   price_paise > 0      an unpriced piece shows "Price on request", and a
    //                        stray former price must not strike through that;
    //   compare_at > price   a former price at or below today's is not a
    //                        discount, and showing it would be the false claim
    //                        the other way round.
    // Belt and braces with the write-side check in admin.js: this is what makes
    // the storefront correct even if the data is not.
    compare_at_paise:
      r.price_paise > 0 && r.compare_at_paise > r.price_paise ? r.compare_at_paise : null,
  };
}

// ── shipping ──────────────────────────────────────────────────────
// Both amounts are wrangler.toml vars, so they're editable without a code
// change. They arrive as strings; coerce once, here.
// The fallbacks must track wrangler.toml. They are what applies if a var is
// missing or unparseable, so a stale fallback would silently give away shipping
// at the old, lower threshold on any deploy where the var did not come through.
export function shippingConfig(env) {
  return {
    flat_paise: intVar(env.FLAT_SHIP_PAISE, 0),   // free shipping since 2026-10-23
    free_threshold_paise: intVar(env.FREE_SHIP_THRESHOLD_PAISE, 200000),
  };
}

// The one sentence every page uses for delivery, so the PDP, the FAQ and the
// shop note cannot disagree. FLAT_SHIP_PAISE = 0 means every order ships free
// (since 2026-10-23, when prices went up by ₹100 to absorb it).
export function shippingLine(env) {
  const { flat_paise, free_threshold_paise } = shippingConfig(env);
  const r = (p) => "₹" + (p / 100).toLocaleString("en-IN");
  if (flat_paise === 0) return "Free shipping across India";
  return `India-wide · flat ${r(flat_paise)}, free over ${r(free_threshold_paise)}`;
}

function intVar(v, fallback) {
  const n = parseInt(v, 10);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

// Free over the threshold, flat rate otherwise.
// `>=` is intentional: an order exactly at the threshold ships free.
//
// The `delivery` parameter is kept in the signature but no longer branches on:
// pickup was withdrawn (everything ships now), and the old `if (delivery ===
// "pickup") return 0` was a free-shipping path reachable by anyone who could set
// that field. createOrderHandler now hardcodes "ship", so this is belt-and-braces
// — a second place the value would have to be honoured for the bug to return.
export function shippingFor(subtotalPaise, delivery, env) {
  const { flat_paise, free_threshold_paise } = shippingConfig(env);
  return subtotalPaise >= free_threshold_paise ? 0 : flat_paise;
}

// ── cart pricing ──────────────────────────────────────────────────
// THE security-critical function. Takes only {product_id, qty} pairs and
// returns amounts derived entirely from D1. Any `price` field on the input is
// ignored — it is never read, so a tampered cart cannot change the charge.
//
// `couponCode` extends that rule rather than breaking it: the client sends a
// CODE and nothing else. The percentage, the amount, the minimum and the expiry
// are all read from the coupons table here. A `discount_paise` in the request is
// ignored exactly as `price_paise` is.
//
// Returns { items, subtotal_paise, discount_paise, coupon_code, shipping_paise,
// total_paise } or { error }.
export const MAX_QTY = 100;
// Long enough for a company name and two contact lines on a business card,
// short enough that it cannot be used as free storage. Clipped, never rejected:
// losing an order over a long line of text would be the worse failure.
export const MAX_PERSONALISATION = 120;

export async function priceCart(env, rawItems, delivery, couponCode = null, email = null) {
  if (!Array.isArray(rawItems) || rawItems.length === 0) {
    return { error: "Your cart is empty." };
  }
  if (rawItems.length > 50) {
    return { error: "Too many different items in one order." };
  }

  // Collapse duplicate product_ids so the same item twice can't bypass the
  // per-line qty cap.
  const wanted = new Map();
  // What to print, per product. One value per product per order, which is why it
  // can live in the same collapse as the quantity: two lines of the same product
  // are one line, so they are one personalisation. First non-empty wins — a
  // client that sends the id twice with a value and a blank meant the value.
  const personalise = new Map();
  for (const it of rawItems) {
    const id = String(it?.product_id ?? "").trim();
    const qty = parseInt(it?.qty, 10);
    if (!id) return { error: "Invalid item in cart." };
    if (!Number.isFinite(qty) || qty < 1) return { error: "Invalid quantity." };
    wanted.set(id, (wanted.get(id) || 0) + qty);
    const pz = String(it?.personalisation ?? "").trim().slice(0, MAX_PERSONALISATION);
    if (pz && !personalise.get(id)) personalise.set(id, pz);
  }

  for (const qty of wanted.values()) {
    if (qty > MAX_QTY) return { error: `Maximum ${MAX_QTY} of any one item per order.` };
  }

  const ids = [...wanted.keys()];
  // Custom keychain designs ride in the cart as their own ids (src/keychain.js).
  // Each must parse to a valid design, and all of them price against the ONE
  // keychain product row — so look that row up instead of the design ids.
  const designs = new Map();
  for (const id of ids) {
    if (!isDesignId(id)) continue;
    const d = parseDesign(id);
    if (!d) return { error: "A custom keychain in your cart isn't valid. Please design it again." };
    designs.set(id, d);
  }
  let keychainRow = null;
  if (designs.size) {
    keychainRow = await env.DB.prepare(
      `SELECT id, name, price_paise, personalise_label, personalise_required FROM products
        WHERE slug = ? AND visible = 1 AND price_paise > 0`).bind(KEYCHAIN_SLUG).first();
    if (!keychainRow) return { error: "Custom keychains aren't available right now." };
  }
  const realIds = ids.filter((id) => !designs.has(id));
  const placeholders = (realIds.length ? realIds : ["__none__"]).map(() => "?").join(",");
  // `price_paise > 0` is a SECURITY control, not a display rule.
  //
  // A price of 0 means "not priced yet": the shop auto-lists every pushed photo
  // as a quote-only card, and those carry 0 until a real price is set. Without
  // this clause such a row is visible = 1 and therefore priceable — addable to a
  // cart and checkoutable for ₹0, or for the shipping alone, producing a real
  // Razorpay order for a real product at no charge.
  //
  // Hiding the Add-to-cart button does NOT close that. There is a live precedent
  // in this file: `delivery: "pickup"` used to reach shippingFor() and return 0
  // shipping, and removing the radio from the form would not have fixed it —
  // hardcoding the value server-side did. Same shape of risk, same shape of fix.
  //
  // An unpriced id then falls into the `missing` branch below and the whole cart
  // is refused, which is the right answer: better than silently dropping an item
  // the customer believed they were buying.
  const { results } = await env.DB.prepare(
    `SELECT id, slug, name, price_paise, personalise_label, personalise_required
       FROM products
      WHERE visible = 1 AND price_paise > 0 AND id IN (${placeholders})`
  ).bind(...(realIds.length ? realIds : ["__none__"])).all();

  const found = new Map((results || []).map((r) => [r.id, r]));

  // A missing id means either a bogus product or one that's been hidden since
  // the cart was filled. Either way, refuse rather than silently dropping it —
  // a customer must never be charged for a different basket than they saw.
  const missing = realIds.filter((id) => !found.has(id));
  if (missing.length) {
    return { error: "An item in your cart is no longer available. Please refresh and try again." };
  }

  // Preserve the order the client sent, for display.
  const items = [];
  let subtotal = 0;
  let pos = 0;
  for (const id of ids) {
    const qty = wanted.get(id);
    const design = designs.get(id);
    if (design) {
      // The price is the RULE (one colour or two), not anything in the id; the
      // order line records the real keychain product and the design to print.
      const price = designPrice(design);
      subtotal += price * qty;
      items.push({
        product_id: keychainRow.id,
        name: keychainRow.name,
        price_paise: price,
        qty,
        personalisation: designSummary(design),
        design_id: id,
        pos: pos++,
      });
      continue;
    }
    const row = found.get(id);
    // The keychain product itself is bought only as a design (above). Bought
    // directly it would be a blank keychain with no text or colours to print.
    if (row.slug === KEYCHAIN_SLUG) {
      return { error: "Custom keychains are designed first — please use the keychain designer." };
    }
    subtotal += row.price_paise * qty;
    // A product that does not ask gets nothing stored, whatever was sent. The
    // client decides what to SHOW; the row decides what is real — the same split
    // as the price two lines up.
    const label = String(row.personalise_label || "").trim();
    const pz = label ? (personalise.get(id) || "") : "";

    // The whole point of the feature. Refused here rather than in the browser
    // because the browser is where it was already possible to skip it: Buy-now
    // hands off straight to checkout, and the API takes a cart from anywhere.
    if (label && row.personalise_required && !pz) {
      return { error: `${row.name}: please fill in "${label}" before checking out.` };
    }

    items.push({
      product_id: row.id,
      name: row.name,          // snapshot
      price_paise: row.price_paise, // snapshot
      qty,
      personalisation: pz,     // snapshot, for the same reason
      pos: pos++,
    });
  }

  // Discount BEFORE shipping is decided. A ₹2,100 cart with 10% off becomes
  // ₹1,890, which is under the ₹2,000 free-shipping threshold, so ₹99 shipping
  // applies. Deciding shipping on the pre-discount subtotal instead would let a
  // coupon give away shipping as well as the discount — a deliberate choice, and
  // the one asserted in test/coupons.mjs so a refactor can't silently flip it.
  let discount = 0;
  let couponRow = null;
  let freeShipping = false;
  let appliesTo = null;

  if (couponCode) {
    // The priced lines go along so a code limited to certain products is
    // computed on those lines only — see the scope block in applyCoupon().
    const r = await applyCoupon(env, couponCode, subtotal, email, items);
    // Refuse the order rather than dropping an invalid code silently: the
    // customer was shown a discounted total, and charging them the full amount
    // instead is the same class of bug as charging for a different basket.
    if (r.error) return { error: r.error };
    discount = r.discount_paise;
    couponRow = r.coupon;
    freeShipping = r.free_shipping;
    appliesTo = r.applies_to || null;
  }

  const discounted = subtotal - discount;
  const shipping = freeShipping ? 0 : shippingFor(discounted, delivery, env);

  // A code worth the whole cart leaves nothing to charge, and Razorpay refuses
  // an order under ₹1. The preview used to show a ₹0 total and checkout then
  // failed with "couldn't start the payment — try again", which trying again
  // never fixed. Say what is actually wrong, at the preview.
  if (couponRow && discounted + shipping < 100) {
    return { error: "This code covers the whole order, so there is nothing to pay online. Please contact us to use it." };
  }

  return {
    items,
    subtotal_paise: subtotal,
    discount_paise: discount,
    coupon_code: couponRow?.code ?? null,
    // Product names when the code is limited to some, so the checkout can say
    // what the discount was on. null for a whole-cart code.
    applies_to: appliesTo,
    shipping_paise: shipping,
    total_paise: discounted + shipping,
  };
}
