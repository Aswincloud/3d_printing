// Owner-only endpoints. Every handler here assumes the caller has ALREADY been
// authenticated by the positional gate in index.js — these functions never
// check auth themselves, so the gate must stay above them in the router.

import { json, bad, uid, now, sendEmail, ownerCopy, selectIn, statusLabel, percentOff, trackingUrlFor } from "./lib.js";
import { refundPayment, paymentsConfigured } from "./razorpay.js";
import { orderShippedEmail, orderInProductionEmail, orderDeliveredEmail, ordersShippedTogetherEmail } from "./emails.js";
import { sendOrderShipment, sendPaymentReminder, sendCombinedShipment } from "./invoicing.js";
import { randToken, trimSlashes } from "./lib.js";
import { checkAgentEntries, checkDescribeEntries, checkFormerPriceEntries } from "./agent.js";
import { galleryImages, readExtraImages } from "./gallery.js";

const MAXLEN = { name: 120, slug: 80, desc: 2000, image: 300, images: 2000, category: 40, note: 500,
  courier: 60, tracking: 80, personalise: 80 };
const clip = (v, n) => String(v ?? "").trim().slice(0, n);

// Prices arrive from a form. Reject anything that isn't a whole number of
// paise: a float would round unpredictably at checkout, and a negative price
// would let a cart total go down as items are added.
function parsePaise(v) {
  if (v === undefined || v === null || v === "") return null;
  const n = typeof v === "number" ? v : Number(String(v).trim());
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < 0) return null;
  return n;
}

const slugify = (s) =>
  clip(s, MAXLEN.slug).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");

// ── products ──────────────────────────────────────────────────────
// Unlike the public /api/products, this returns hidden rows too — that's the
// point of the dashboard.
// Same ordering as the shop — see the note on listProducts() in src/shop.js for
// why each key is there. Kept identical so the dashboard shows what a customer
// sees rather than a second opinion about it.
export async function listProducts(env) {
  const { results } = await env.DB.prepare(
    `SELECT id, slug, name, description, price_paise, image, images, category,
            visible, sort, personalise_label, personalise_required, pinned,
            compare_at_paise, created_at, updated_at
       FROM products
        ORDER BY pinned DESC, created_at DESC, (sort = 0), sort ASC, name ASC`
  ).all();
  return json({ products: results || [] });
}

// ── the image manifest ────────────────────────────────────────────
//
// Every photo the site has, from both places it can live: the ones committed to
// public/assets/images/ and listed in the generated manifest, and the ones
// uploaded to R2 through POST /api/admin/gallery. galleryImages() merges them
// into one manifest-shaped object, so everything below — the unlisted list, the
// validation in planRowsFor() — treats the two identically.
//
// This used to read the committed manifest directly, and there was a second,
// slightly different copy of the same function in shop.js. Both now go through
// gallery.js.
const readManifest = (env) => galleryImages(env);

// Every image path the catalogue already uses — the primary `image` and each
// entry of the comma-separated `images` column.
//
// Both matter: a photo used only as a secondary view of an existing product is
// NOT unlisted, and offering to list it again would create a duplicate product
// from a photo of one that already exists.
async function usedImagePaths(env) {
  const { results } = await env.DB.prepare(
    `SELECT image, images FROM products`
  ).all();

  const used = new Set();
  for (const row of results || []) {
    const add = (p) => {
      const f = String(p || "").trim();
      if (f) used.add(f.replace(/^.*\//, ""));   // compare by filename
    };
    add(row.image);
    for (const extra of String(row.images || "").split(",")) add(extra);
  }
  return used;
}

// GET /api/admin/products/unlisted
//
// Photos in the repo that no product row points at — i.e. the ones Aswin just
// pushed and has not priced yet.
export async function unlistedImages(env) {
  const manifest = await readManifest(env);
  if (!manifest) {
    return json({
      images: [], manifest_missing: true,
      error: "Could not read assets/images.json. Run `npm run images` and push it.",
    });
  }

  const used = await usedImagePaths(env);
  const extras = await readExtraImages(env);
  const unused = manifest.images.filter((i) => !used.has(i.file));
  const unlisted = unused
    .filter((i) => !extras.has(i.file))
    .map((i) => ({
      file: i.file,
      path: `assets/images/${i.file}`,
      bytes: i.bytes,
      // A name guessed from the filename, so listing is usually one field.
      // IMG20260725_kingfisher.jpg -> "Kingfisher". A camera-default name like
      // IMG20260403160453.jpg has nothing to work with and yields "", which the
      // dashboard shows as an empty field rather than an invented word.
      suggested_name: suggestName(i.file),
    }));

  return json({
    images: unlisted,
    // Marked as spare views. Sent so the dashboard can show them and undo it.
    extras: unused.filter((i) => extras.has(i.file))
      .map((i) => ({ file: i.file, path: `assets/images/${i.file}` })),
    total_images: manifest.images.length,
    listed: used.size,
    generated_at: manifest.generated_at || null,
  });
}

// "IMG20260725_kingfisher.jpg" -> "Kingfisher"
// "poster_wall_staircase_v1.jpg" -> "Poster Wall Staircase"
// "IMG20260403160453.jpg" -> "" (nothing but a camera timestamp)
export function suggestName(file) {
  const stem = String(file || "").replace(/\.[a-z0-9]+$/i, "");
  const words = stem
    .replace(/^IMG[-_]?\d+[-_]?/i, "")     // camera prefix + timestamp
    .replace(/[-_]v\d+$/i, "")             // version suffix
    .split(/[-_\s]+/)
    .filter((w) => w && !/^\d+$/.test(w)); // drop pure-number fragments
  if (!words.length) return "";
  return words
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())
    .join(" ");
}

export async function createProduct(env, body) {
  const name = clip(body?.name, MAXLEN.name);
  const price = parsePaise(body?.price_paise);
  const image = clip(body?.image, MAXLEN.image);

  if (name.length < 2) return bad("Name is required.");
  if (price === null) return bad("Price must be a whole number of paise (e.g. 34900 for ₹349).");
  if (!image) return bad("Image path is required.");

  // The image must be a file that actually exists in the repo.
  //
  // Without this the field is an arbitrary client-controlled string: a product
  // could point at an external URL (so the shop renders a stranger's image and
  // leaks referrer traffic), at a path traversal, or at a file that simply is
  // not there — producing a listing with a broken image that looks live.
  //
  // Same discipline as priceCart: the client NAMES a thing, the server decides
  // whether it is real. Checked against the manifest, which is the only list of
  // what exists.
  const manifest = await readManifest(env);
  if (!manifest) return bad("Image manifest unavailable — run `npm run images` and deploy.", 503);

  const known = new Set(manifest.images.map((i) => i.file));
  const named = image.replace(/^.*\//, "");
  if (!known.has(named) || /^https?:|^\/\/|\.\./i.test(image)) {
    return bad("That image is not in assets/images. Push the photo, run `npm run images`, and try again.");
  }
  // Store the canonical path regardless of what was sent, so a valid filename
  // with a strange prefix cannot end up in the database verbatim.
  const imagePath = `assets/images/${named}`;

  // Secondary views get the same treatment — they are rendered on the product
  // page exactly like the primary image.
  const extraRaw = clip(body?.images, MAXLEN.images);
  const extras = [];
  for (const part of extraRaw.split(",")) {
    const f = part.trim().replace(/^.*\//, "");
    if (!f) continue;
    if (!known.has(f)) return bad(`Extra image "${f}" is not in assets/images.`);
    extras.push(`assets/images/${f}`);
  }

  const slug = slugify(body?.slug || name);
  if (!slug) return bad("Could not derive a slug from that name.");

  const dup = await env.DB.prepare(`SELECT id FROM products WHERE slug = ?`).bind(slug).first();
  if (dup) return bad("A product with that slug already exists.", 409);

  const id = uid();
  const ts = now();
  await env.DB.prepare(
    `INSERT INTO products (id, slug, name, description, price_paise, image, images,
       category, visible, sort, created_at, updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`
  ).bind(
    id, slug, name, clip(body?.description, MAXLEN.desc), price, imagePath,
    extras.join(","), clip(body?.category, MAXLEN.category),
    // Default VISIBLE. A product listed from the dashboard is one Aswin has just
    // priced and wants to sell; creating it hidden means it silently does not
    // appear and the next step is wondering why.
    body?.visible === false ? 0 : 1,
    parsePaise(body?.sort) ?? 0, ts, ts,
  ).run();

  return json({ ok: true, id, slug, image: imagePath }, 201);
}

// ── batch operations on unlisted photos ───────────────────────────
//
// Both of these take a list of FILENAMES from the unlisted panel and write one
// product row each, in a single transaction.
//
// The transaction is the point. Looping over createProduct() from the browser
// would fail partway on the first bad filename or duplicate slug, leaving some
// photos listed and some not — and no obvious way to tell which. `env.DB.batch()`
// is one D1 transaction: it all lands or none of it does.

// Validate a list of ENTRIES against the manifest and plan a row for each.
//
// An entry is { file, price, category, visible, name?, description? }. Values are
// per-entry rather than shared across the batch: the unlisted panel has always had
// a Price box on every row, and it now submits them together, so ten photos can go
// live at ten different prices in one transaction.
//
// Shared with hide, which maps its filenames to entries at price 0 — the checks are
// identical and only the contents of the rows differ, which is the reason this is
// one function and not two.
async function planRowsFor(env, entries) {
  if (!Array.isArray(entries) || entries.length === 0) return { error: "No photos selected." };
  if (entries.length > 100) return { error: "Too many photos in one request (max 100)." };

  const manifest = await readManifest(env);
  if (!manifest) return { error: "Image manifest unavailable — run `npm run images` and deploy.", status: 503 };
  const known = new Set(manifest.images.map((i) => i.file));

  // Slugs must be unique across the WHOLE table, so existing rows are pulled in
  // before deciding. Cheap: this is an admin path and the catalogue is ~60 rows.
  const { results: existing } = await env.DB.prepare(`SELECT slug, image FROM products`).all();
  const takenSlugs = new Set((existing || []).map((r) => r.slug));
  const alreadyListed = new Set((existing || []).map((r) => String(r.image || "").replace(/^.*\//, "")));
  // A photo can also belong to a product WITHOUT being its main image: as one of
  // its extra views, or marked as a spare. unlistedImages() already keeps both
  // out of the list this is fed from, so the dashboard never offers them — but
  // this is the check that counts, and it looked only at the main image. A
  // request naming one directly got a second, live product made from another
  // product's photo.
  const extraViews = await usedImagePaths(env);
  const spares = await readExtraImages(env);

  const seen = new Set();
  const rows = [];

  for (const entry of entries) {
    const raw = entry?.file;
    const file = String(raw || "").trim().replace(/^.*\//, "");
    if (!file) return { error: "An entry in the selection is empty." };

    // Same guard as createProduct, for the same reason: these are
    // client-supplied strings, so an external URL or a traversal must not become
    // a product's image. See the note there.
    if (!known.has(file) || /^https?:|^\/\/|\.\./i.test(String(raw))) {
      return { error: `"${file}" is not in assets/images. Push the photo, run \`npm run images\`, and try again.` };
    }
    if (seen.has(file)) return { error: `"${file}" is selected twice.` };
    seen.add(file);
    if (alreadyListed.has(file)) return { error: `"${file}" is already a product.` };
    if (extraViews.has(file)) return { error: `"${file}" is already one of a product's photos.` };
    if (spares.has(file)) return { error: `"${file}" is marked as an extra photo. Unmark it first.` };

    // The row's own name if it has one. A camera-default filename yields nothing to
    // name a product after, and blocking the whole batch for that would be worse
    // than a placeholder Aswin can edit.
    const name = clip(entry?.name, MAXLEN.name) || suggestName(file) || "Custom piece";

    // De-duplicate the slug against existing rows AND against earlier entries in
    // this same batch.
    //
    // This is not hypothetical: poster_wall_staircase.jpg and
    // poster_wall_staircase_v2.jpg both slugify to "poster-wall-staircase", so
    // selecting both — which the "select all" button makes easy — would collide.
    let slug = slugify(name) || "item";
    if (takenSlugs.has(slug)) {
      let n = 2;
      while (takenSlugs.has(`${slug}-${n}`)) n++;
      slug = `${slug}-${n}`;
    }
    takenSlugs.add(slug);

    rows.push({
      id: uid(),
      slug,
      name,
      image: `assets/images/${file}`,
      price: entry.price,
      category: clip(entry?.category, MAXLEN.category),
      visible: entry.visible,
      description: clip(entry?.description, MAXLEN.desc),
    });
  }

  return { rows };
}

// POST /api/admin/products/batch — list several photos, each at its own price.
//
// Takes `items: [{ file, price_paise, name?, category?, description? }]`, mirroring
// bulkUpdateProducts() above: validate and plan everything first, write once. Any bad
// row rejects the whole batch, which is the same promise the transaction makes —
// listing nine of ten photos and leaving no clear record of which failed is worse
// than listing none.
export async function batchCreateProducts(env, body, actor = "owner", ctx = null) {
  const items = body?.items;

  // A dashboard tab loaded before this shipped posts the old shape: a list of
  // filenames plus one shared price. Say so, rather than falling through to "No
  // photos selected." and leaving Aswin wondering why the button stopped working.
  if (!Array.isArray(items) && Array.isArray(body?.images)) {
    return bad("This dashboard page is out of date — reload it and try again.", 409);
  }
  if (!Array.isArray(items) || items.length === 0) return bad("No photos selected.");

  const entries = [];
  for (const it of items) {
    const file = String(it?.file || "").trim().replace(/^.*\//, "") || "a photo";
    const price = parsePaise(it?.price_paise);
    // Naming the file matters: in a batch of twenty, "enter a price" without saying
    // which row is a hunt.
    if (price === null || price < 1) {
      return bad(`Enter a price in rupees for "${file}".`);
    }
    entries.push({
      file: it?.file,
      price,
      category: it?.category,
      name: it?.name,
      description: it?.description,
      visible: it?.visible === false ? 0 : 1,
    });
  }

  // Agent-authored batches get extra rails, checked BEFORE planRowsFor so a
  // rejected batch writes nothing. planRowsFor already guarantees new-items-only
  // for every caller; this is the separate question of what values a token that
  // publishes straight to the live shop may set.
  if (actor === "agent") {
    const problem = checkAgentEntries(entries);
    if (problem) return bad(problem, 400);
  }

  const planned = await planRowsFor(env, entries);
  if (planned.error) return bad(planned.error, planned.status || 400);

  await writeProductRows(env, planned.rows);

  // Tell Aswin what just went live. This is the only compensating control for
  // "live immediately" — the agent's price reaches customers with no review, so the
  // least this can do is make sure he finds out the same minute rather than the next
  // time he happens to open the dashboard.
  //
  // waitUntil, not await: the write is already committed and the agent's response
  // should not wait on Resend. Guarded because ctx is absent in the unit tests and
  // on the owner path, where it is not wanted anyway.
  if (actor === "agent" && ctx?.waitUntil) {
    ctx.waitUntil(notifyAgentListings(env, planned.rows).catch((e) =>
      console.error("agent listing notification failed", e?.message || e)));
  }
  console.log(`${actor} listed ${planned.rows.length} product(s): ` +
    planned.rows.map((r) => `${r.slug}@${r.price}`).join(" "));

  return json({
    ok: true,
    created: planned.rows.length,
    products: planned.rows.map((r) => ({ id: r.id, slug: r.slug, name: r.name, image: r.image })),
  }, 201);
}

// Plain and scannable on a phone: what went live, at what price, and the link to
// change it. No HTML cleverness — this is an alert, and the only thing that matters
// is that a wrong number is obvious at a glance.
// Built as a pure function and EXPORTED so it can be tested, which is the whole
// point of it not being inline any more.
//
// It shipped reading r.price_paise. planRowsFor() names that field `price` — the
// paise suffix appears on the database column and on the API payload, not on the
// planned row — so the arithmetic was undefined/100 and Aswin's notification for a
// real ₹1,999 listing said "Marvel Wall Art — ₹NaN". The product itself was written
// correctly; only the mail that told him about it was wrong, which is the worst shape
// for a bug like this because the thing reporting the state is the broken part.
//
// The price is read once, here, and asserted on in test/admin.mjs.
export function agentListingEmail(rows, site) {
  const rupees = (r) => {
    // Explicit, because this is exactly where the bug lived. A row that somehow has
    // no numeric price must say so rather than render as NaN and look like a
    // formatting quirk.
    const paise = r.price;
    return Number.isFinite(paise) ? `₹${(paise / 100).toFixed(0)}` : "price missing";
  };
  const n = rows.length;
  return {
    subject: `${n} new product${n === 1 ? "" : "s"} listed by the agent`,
    text: `These are LIVE in the shop now.\n\n` +
      rows.map((r) => `${r.name} — ${rupees(r)}  ${site}/p/${r.slug}`).join("\n") +
      `\n\nIf a price is wrong, change it at ${site}/shop.html — the listing agent ` +
      `cannot edit an existing product, so it will not overwrite your correction.`,
    html: `<p>These are <strong>live in the shop now</strong>.</p><ul>` +
      rows.map((r) => `<li><a href="${site}/p/${r.slug}">${escapeHtml(r.name)}</a> — ` +
        `<strong>${rupees(r)}</strong></li>`).join("") +
      `</ul><p>If a price is wrong, change it in the dashboard. The listing agent ` +
      `cannot edit an existing product, so it will not overwrite your correction.</p>`,
  };
}

async function notifyAgentListings(env, rows) {
  const to = String(env.OWNER_EMAIL || "").split(",")[0].trim();
  if (!to) return;
  const site = env.SITE_URL || "https://3d-prints.aswincloud.com";
  await sendEmail(env, { to, ...agentListingEmail(rows, site) });
}

const escapeHtml = (s) => String(s).replace(/[&<>"]/g,
  (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

// POST /api/admin/products/describe — fill in a description that is MISSING.
//
// The only route the listing agent has that writes to a row it did not create, which
// makes it the one worth being suspicious of. Two things keep it honest, and the order
// matters:
//
//   1. The UPDATE carries `AND (description IS NULL OR TRIM(description) = '')`.
//      This is the actual guarantee. Overwriting an existing description is not
//      something this statement is able to do, whatever reaches it — a bug in the
//      validation below, a caller that skips it, a future refactor that reorders it.
//      The same reasoning as writeProductRows() being INSERT-only: put the limit in
//      the SQL, not in the JavaScript that hopes to run first.
//
//   2. A validate-then-write pass so a request that WOULD have been a no-op gets a
//      readable 409 naming the slug, instead of a silent "ok, 0 changed" that an
//      agent would have no way to interpret.
//
// price_paise, name, slug and visible are absent from the statement entirely. Money
// and shelf presence are not editable through this route at any privilege level.
export async function describeProducts(env, body, actor = "owner", ctx = null) {
  const items = body?.items;
  if (!Array.isArray(items) || items.length === 0) return bad("No products given.");

  const entries = [];
  for (const it of items) {
    const slug = clip(it?.slug, MAXLEN.slug);
    if (!slug) return bad("An entry has no slug.");
    entries.push({
      slug,
      description: clip(it?.description, MAXLEN.desc),
      // null means "leave the category alone", which is different from "" — the
      // COALESCE below depends on the distinction.
      category: it?.category == null || it.category === ""
        ? null : clip(it.category, MAXLEN.category),
    });
  }

  if (actor === "agent") {
    const problem = checkDescribeEntries(entries);
    if (problem) return bad(problem, 400);
  }

  // Pass one: read, decide, write nothing.
  const { results } = await env.DB.prepare(
    `SELECT slug, description FROM products`).all();
  const bySlug = new Map((results || []).map((r) => [r.slug, r]));
  const seen = new Set();
  for (const e of entries) {
    if (seen.has(e.slug)) return bad(`"${e.slug}" appears twice in this request.`);
    seen.add(e.slug);
    const row = bySlug.get(e.slug);
    if (!row) return bad(`"${e.slug}" is not a product.`, 404);
    if (String(row.description || "").trim()) {
      return bad(
        `"${e.slug}" already has a description. This route only fills in empty ones — ` +
        `edit it from the dashboard instead.`, 409);
    }
  }

  // Pass two: one transaction.
  const stmt = env.DB.prepare(
    `UPDATE products
        SET description = ?, category = COALESCE(?, category), updated_at = ?
      WHERE slug = ?
        AND (description IS NULL OR TRIM(description) = '')`);
  const ts = now();
  const res = await env.DB.batch(
    entries.map((e) => stmt.bind(e.description, e.category, ts, e.slug)));

  // Report what the DATABASE did, not what was asked for. If the WHERE clause
  // rejected a row — someone described it between the two passes — that has to show
  // up here rather than being reported as success.
  const changed = res.reduce((n, r) => n + (r?.meta?.changes || 0), 0);
  console.log(`${actor} described ${changed}/${entries.length}: ` +
    entries.map((e) => e.slug).join(" "));

  if (actor === "agent" && ctx?.waitUntil && changed) {
    ctx.waitUntil(notifyAgentDescriptions(env, entries.slice(0, changed))
      .catch((e) => console.error("describe notification failed", e?.message || e)));
  }

  return json({
    ok: true,
    described: changed,
    requested: entries.length,
    slugs: entries.map((e) => e.slug),
    ...(changed < entries.length
      ? { note: "Some rows were not changed — they gained a description between the check and the write." }
      : {}),
  });
}

async function notifyAgentDescriptions(env, entries) {
  const to = String(env.OWNER_EMAIL || "").split(",")[0].trim();
  if (!to) return;
  const site = env.SITE_URL || "https://3d-prints.aswincloud.com";
  await sendEmail(env, {
    to,
    subject: `${entries.length} product description${entries.length === 1 ? "" : "s"} written by the agent`,
    text: `These products had no description and now do. Prices are unchanged — this ` +
          `route cannot touch them.\n\n` +
          entries.map((e) => `${e.slug}\n${site}/p/${e.slug}\n${e.description}\n`).join("\n"),
    html: `<p>These products had no description and now do. Prices are unchanged — ` +
          `this route cannot touch them.</p>` +
          entries.map((e) =>
            `<p><a href="${site}/p/${e.slug}">${escapeHtml(e.slug)}</a><br>` +
            `<span style="color:#555">${escapeHtml(e.description)}</span></p>`).join(""),
  });
}

// POST /api/admin/products/former-price — record a former price that is MISSING.
//
// The second route the listing agent has that writes to a row it did not create,
// built on the describe route's pattern and kept honest the same way, in the same
// order:
//
//   1. The UPDATE carries
//        AND compare_at_paise IS NULL AND price_paise > 0 AND price_paise < ?
//      That is the guarantee. Once a former price is recorded this statement cannot
//      change it; it cannot write onto an unpriced row; and it cannot record a
//      "former" price at or below the selling price, which the shop would otherwise
//      have to print as a discount that is not one. The selling price is absent from
//      the SET entirely — money is not editable through this route at any level.
//
//   2. A validate-then-write pass so the caller gets a readable 409 or 400 naming
//      the slug, not a silent "ok, 0 changed".
//
// What neither layer can check is whether the product ever sold at the figure. The
// value is printed as "Was ₹X" beside the selling price, which is a statement to the
// customer about the product's history, and the database has no record to test it
// against (the 22 recorded on 2026-09-25 came from the launch prices in
// migrations/0002). Whoever calls this is asserting that the product actually sold
// at that price. Aswin is emailed every figure the agent records, so a wrong one is
// seen the same day rather than found on a card months later.
export async function setFormerPrices(env, body, actor = "owner", ctx = null) {
  const items = body?.items;
  if (!Array.isArray(items) || items.length === 0) return bad("No products given.");

  const entries = [];
  for (const it of items) {
    const slug = clip(it?.slug, MAXLEN.slug);
    if (!slug) return bad("An entry has no slug.");
    const v = parsePaise(it?.compare_at_paise);
    // No off switch here, unlike updateProduct(): a route that only fills blanks has
    // nothing to clear, and a 0 arriving by mistake must not read as success.
    if (v === null || v <= 0) {
      return bad(`"${slug}": the former price must be a whole number of paise above zero.`);
    }
    entries.push({ slug, compare_at_paise: v });
  }

  if (actor === "agent") {
    const problem = checkFormerPriceEntries(entries);
    if (problem) return bad(problem, 400);
  }

  // Pass one: read, decide, write nothing.
  const { results } = await env.DB.prepare(
    `SELECT slug, price_paise, compare_at_paise FROM products`).all();
  const bySlug = new Map((results || []).map((r) => [r.slug, r]));
  const seen = new Set();
  for (const e of entries) {
    if (seen.has(e.slug)) return bad(`"${e.slug}" appears twice in this request.`);
    seen.add(e.slug);
    const row = bySlug.get(e.slug);
    if (!row) return bad(`"${e.slug}" is not a product.`, 404);
    if (row.compare_at_paise != null) {
      return bad(
        `"${e.slug}" already has a former price. This route only fills in blank ones — ` +
        `change it from the dashboard instead.`, 409);
    }
    if (!(row.price_paise > 0)) {
      return bad(`"${e.slug}" has no selling price. Set one before a former price.`);
    }
    if (e.compare_at_paise <= row.price_paise) {
      return bad(
        `"${e.slug}": the former price (₹${e.compare_at_paise / 100}) must be higher than ` +
        `the selling price (₹${row.price_paise / 100}).`);
    }
    e.price_paise = row.price_paise;
  }

  // Pass two: one transaction. The figure is bound a second time as the floor, so
  // "strictly above the selling price" holds against the row AS IT IS AT WRITE TIME,
  // not as pass one saw it.
  const stmt = env.DB.prepare(
    `UPDATE products
        SET compare_at_paise = ?, updated_at = ?
      WHERE slug = ?
        AND compare_at_paise IS NULL
        AND price_paise > 0
        AND price_paise < ?`);
  const ts = now();
  const res = await env.DB.batch(
    entries.map((e) => stmt.bind(e.compare_at_paise, ts, e.slug, e.compare_at_paise)));

  // Report what the DATABASE did, not what was asked for.
  const written = entries.filter((_, i) => (res[i]?.meta?.changes || 0) > 0);
  const changed = written.length;
  console.log(`${actor} recorded former prices ${changed}/${entries.length}: ` +
    entries.map((e) => `${e.slug}=${e.compare_at_paise}`).join(" "));

  if (actor === "agent" && ctx?.waitUntil && changed) {
    const site = env.SITE_URL || "https://3d-prints.aswincloud.com";
    const to = String(env.OWNER_EMAIL || "").split(",")[0].trim();
    if (to) {
      ctx.waitUntil(sendEmail(env, { to, ...agentFormerPriceEmail(written, site) })
        .catch((e) => console.error("former-price notification failed", e?.message || e)));
    }
  }

  return json({
    ok: true,
    set: changed,
    requested: entries.length,
    slugs: entries.map((e) => e.slug),
    ...(changed < entries.length
      ? { note: "Some rows were not changed — they gained a former price, lost their selling price, or were repriced between the check and the write." }
      : {}),
  });
}

// Pure, like agentListingEmail(), so the arithmetic in the mail is testable. Rows are
// the entries setFormerPrices() built: slug, compare_at_paise, price_paise.
export function agentFormerPriceEmail(rows, site) {
  const n = rows.length;
  const line = (r) => {
    const was = r.compare_at_paise, sells = r.price_paise;
    if (!Number.isFinite(was) || !Number.isFinite(sells)) return `${r.slug} — price missing`;
    return `${r.slug} — was ₹${was / 100}, sells at ₹${sells / 100} (${percentOff(was, sells)}% off)`;
  };
  const intro = `The agent recorded a former price on ${n} product${n === 1 ? "" : "s"}. ` +
    `Each now shows "Was ₹…" struck through beside its selling price. Selling prices are ` +
    `unchanged — this route cannot touch them. If any of these is NOT a price the ` +
    `product actually sold at, clear it from the dashboard's "Was ₹" box.`;
  return {
    subject: `${n} former price${n === 1 ? "" : "s"} recorded by the agent`,
    text: `${intro}\n\n` + rows.map((r) => `${line(r)}\n${site}/p/${r.slug}\n`).join("\n"),
    html: `<p>${escapeHtml(intro)}</p><ul>` +
      rows.map((r) => `<li><a href="${site}/p/${r.slug}">${escapeHtml(line(r))}</a></li>`).join("") +
      `</ul>`,
  };
}

// POST /api/admin/products/add-photos — append extra views to a product's gallery.
//
// {items:[{slug, files:["a.jpg", ...]}]}. The agent's companion to gallery/upload:
// that route puts a photo in the bucket, this one hangs it off a product so the
// product page shows it as a thumbnail. Before this, every extra view Aswin sent
// had nowhere to go — the column existed and only the dashboard's PATCH could
// write it, which the agent is deliberately not allowed to call.
//
// Append-only, on the same terms as describe and former-price: the UPDATE binds the
// value it read in pass one into its WHERE clause, so it can only ever extend the
// list it saw. It cannot remove a photo, reorder one, or touch the primary image —
// those stay dashboard actions. Every file must already exist (manifest or R2).
export const MAX_EXTRA_IMAGES = 8;

export async function addProductPhotos(env, body, actor = "owner") {
  const items = body?.items;
  if (!Array.isArray(items) || items.length === 0) return bad("No products given.");
  if (items.length > 20) return bad("At most 20 products per request.");

  const manifest = await readManifest(env);
  if (!manifest) return bad("Image manifest unavailable — run `npm run images` and deploy.", 503);
  const known = new Set(manifest.images.map((i) => i.file));

  const { results } = await env.DB.prepare(`SELECT slug, image, images FROM products`).all();
  const bySlug = new Map((results || []).map((r) => [r.slug, r]));

  const plans = [];
  const seen = new Set();
  for (const it of items) {
    const slug = clip(it?.slug, MAXLEN.slug);
    if (!slug) return bad("An entry has no slug.");
    if (seen.has(slug)) return bad(`"${slug}" appears twice in this request.`);
    seen.add(slug);
    const row = bySlug.get(slug);
    if (!row) return bad(`"${slug}" is not a product.`, 404);
    const files = Array.isArray(it?.files) ? it.files : [];
    if (!files.length) return bad(`"${slug}": no files given.`);

    const before = String(row.images || "");
    const list = before.split(",").map((s) => s.trim()).filter(Boolean);
    for (const raw of files) {
      const f = String(raw || "").trim().replace(/^.*\//, "");
      if (!known.has(f)) return bad(`"${f}" is not in the photo library. Upload it first.`);
      const path = `assets/images/${f}`;
      // Already shown is not an error — a retry after a timeout should succeed.
      if (path === row.image || list.includes(path)) continue;
      list.push(path);
    }
    if (list.length > MAX_EXTRA_IMAGES) {
      return bad(`"${slug}" would have ${list.length} extra photos; the limit is ${MAX_EXTRA_IMAGES}.`);
    }
    const after = list.join(",");
    if (after.length > MAXLEN.images) return bad(`"${slug}": too many photos.`);
    if (after !== before) plans.push({ slug, before, after });
  }

  if (!plans.length) return json({ ok: true, updated: 0, note: "Every photo was already on its product." });

  const stmt = env.DB.prepare(
    `UPDATE products SET images = ?, updated_at = ? WHERE slug = ? AND images = ?`);
  const ts = now();
  const res = await env.DB.batch(plans.map((p) => stmt.bind(p.after, ts, p.slug, p.before)));
  const changed = res.reduce((n, r) => n + (r?.meta?.changes || 0), 0);
  console.log(`${actor} added photos ${changed}/${plans.length}: ` + plans.map((p) => p.slug).join(" "));

  return json({
    ok: true,
    updated: changed,
    products: plans.map((p) => ({ slug: p.slug, images: p.after.split(",") })),
    ...(changed < plans.length
      ? { note: "Some rows changed between the check and the write — re-read and retry." }
      : {}),
  });
}

// POST /api/admin/products/hide — take photos out of the shop without deleting
// the files.
//
// The posters are Instagram creatives: they belong in the repo (they are used on
// Instagram) but not in the storefront, where they read as products that tell
// customers to DM instead of buying.
//
// Implemented as a HIDDEN PRODUCT ROW rather than a separate ignore-list table.
// listProducts() already excludes images belonging to hidden products from the
// auto-listing (see the note in src/shop.js), so this reuses a path that exists
// and is tested — and the result is visible and reversible in the products list
// rather than buried in a second place where "why is this not showing?" can be
// answered.
//
// Note it does NOT go through createProduct(), which requires a price: hiding a
// poster would otherwise mean inventing a price for something never meant to be
// sold.
export async function hideImages(env, body) {
  const images = body?.images;
  if (!Array.isArray(images) || images.length === 0) return bad("No photos selected.");

  // Hide still takes a plain list of filenames — there is nothing per-row to say
  // about a photo that will never be sold. Mapped to entries so it keeps sharing
  // planRowsFor's checks rather than growing a parallel copy of them.
  const planned = await planRowsFor(env, images.map((file) => ({
    file,
    price: 0,        // never sellable; priceCart refuses price_paise = 0 anyway
    category: "",
    visible: 0,
    description: "",
  })));
  if (planned.error) return bad(planned.error, planned.status || 400);

  await writeProductRows(env, planned.rows);
  return json({
    ok: true,
    hidden: planned.rows.length,
    images: planned.rows.map((r) => r.image),
  }, 201);
}

// POST /api/admin/products/extras — { images: [file, …], extra: true | false }
//
// Marks photos as spare views, or undoes it. Unlike hide, this writes no product
// row: hiding 160 leftover angles would add 160 unpriced products to the catalogue.
export async function setExtraImages(env, body) {
  const images = body?.images;
  if (!Array.isArray(images) || images.length === 0) return bad("No photos selected.");
  if (images.length > 1000) return bad("Too many photos in one request (max 1000).");
  if (typeof body.extra !== "boolean") return bad("Say whether these photos are extras.");

  const files = [...new Set(images.map((f) => String(f ?? "").trim()))];
  if (body.extra) {
    const manifest = await readManifest(env);
    if (!manifest) return bad("Image manifest unavailable — run `npm run images` and deploy.", 503);
    const known = new Set(manifest.images.map((i) => i.file));
    const missing = files.find((f) => !known.has(f));
    if (missing !== undefined) return bad(`"${missing}" is not in assets/images.`);
  }

  // One statement however many photos there are: D1 caps both the bound values in a
  // statement and the statements in a request, and json_each stays inside both.
  const list = JSON.stringify(files);
  const stmt = body.extra
    ? env.DB.prepare(
        `INSERT OR IGNORE INTO extra_images (file, created_at) SELECT value, ? FROM json_each(?)`
      ).bind(now(), list)
    : env.DB.prepare(
        `DELETE FROM extra_images WHERE file IN (SELECT value FROM json_each(?))`
      ).bind(list);
  try {
    await stmt.run();
  } catch (e) {
    console.error("extra_images write failed", e?.message || e);
    return bad("Couldn't save that. If this is a new deploy, apply migration 0034 first.", 503);
  }
  return json({ ok: true, count: files.length, extra: body.extra });
}

// One transaction for the whole set.
function writeProductRows(env, rows) {
  const ts = now();
  const stmt = env.DB.prepare(
    `INSERT INTO products (id, slug, name, description, price_paise, image, images,
       category, visible, sort, created_at, updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`
  );
  // r.description, not "". The single-photo path carries a description through
  // createProduct() and this one used to drop it on the floor — invisible while the
  // batch form had no description box, and silent data loss the moment it submits the
  // one each row has always had.
  return env.DB.batch(rows.map((r) => stmt.bind(
    r.id, r.slug, r.name, r.description || "", r.price, r.image, "", r.category,
    r.visible, 0, ts, ts,
  )));
}

// PATCH semantics: only the fields present in the body are touched, so the
// dashboard can send just a price or just a visibility toggle.
// The former-price rule, shared by the single-row and bulk editors so they can
// never disagree. Returns { error } to refuse, or { write, value } — `write` false
// means the column is untouched.
//
//   supplied blank/null/0        → clear
//   supplied, not whole paise    → refuse
//   supplied on an unpriced row  → refuse: nothing to be a former price OF
//   supplied ≤ resulting price   → refuse: not a discount
//   not supplied, existing ≤ new price → clear (self-heal on a price rise)
function resolveCompareAt(body, existing, resultingPrice) {
  const has = body && "compare_at_paise" in body;
  const current = existing.compare_at_paise ?? null;

  if (!has) {
    if (current !== null && current <= resultingPrice) return { write: true, value: null };
    return { write: false };
  }

  const raw = body.compare_at_paise;
  if (raw === null || raw === undefined || raw === "" || raw === 0 || raw === "0") {
    return { write: true, value: null };
  }
  const v = parsePaise(raw);
  if (v === null) return { error: "The former price must be a whole number of paise." };
  if (!(resultingPrice > 0)) return { error: "Set a selling price before a former price." };
  if (v <= resultingPrice) return { error: "The former price must be higher than the selling price." };
  return { write: true, value: v };
}

export async function updateProduct(env, id, body) {
  // price_paise and compare_at_paise as well as id: the former-price rule below
  // has to be checked against the price the row will END UP with, which may be
  // the one in this body or the one already stored.
  const existing = await env.DB.prepare(
    `SELECT id, price_paise, compare_at_paise FROM products WHERE id = ?`
  ).bind(id).first();
  if (!existing) return bad("Product not found.", 404);

  const sets = [];
  const args = [];
  const put = (col, val) => { sets.push(`${col} = ?`); args.push(val); };

  if ("name" in body) {
    const name = clip(body.name, MAXLEN.name);
    if (name.length < 2) return bad("Name is too short.");
    put("name", name);
  }
  let newPrice = existing.price_paise;
  if ("price_paise" in body) {
    const price = parsePaise(body.price_paise);
    if (price === null) return bad("Price must be a whole number of paise.");
    put("price_paise", price);
    newPrice = price;
  }

  // ── the former price ──
  //
  // A real price the owner sold at, shown struck through beside today's. It is a
  // COLUMN he types into and never a computation — the struck "MRP" this replaces
  // was price × 1.15, which nothing had ever sold at (see migration 0022).
  //
  // Two rules, both enforced here and again in shape() on the way out:
  //   · a former price must be HIGHER than the resulting selling price, or it is
  //     not a discount and showing it would be the false claim the other way;
  //   · raising the price to meet or pass an existing former price CLEARS it,
  //     rather than leaving "was ₹399" beside "₹449" on the shop.
  // Blank, null or 0 means "no former price", and must be settable — it is the
  // off switch.
  const outcome = resolveCompareAt(body, existing, newPrice);
  if (outcome.error) return bad(outcome.error);
  if (outcome.write) put("compare_at_paise", outcome.value);
  if ("description" in body) put("description", clip(body.description, MAXLEN.desc));
  // An empty label means "this product does not ask" — that is the off switch,
  // so it must be settable back to empty, not just to a new string.
  if ("personalise_label" in body) {
    put("personalise_label", clip(body.personalise_label, MAXLEN.personalise));
  }
  if ("personalise_required" in body) {
    put("personalise_required", body.personalise_required ? 1 : 0);
  }
  // Same check as createProduct: the client names a file, the manifest decides
  // whether it exists. This path used to accept any string — an external URL,
  // a traversal, a typo — and the shop would render whatever it was told.
  if ("image" in body || "images" in body) {
    const manifest = await readManifest(env);
    if (!manifest) return bad("Image manifest unavailable — run `npm run images` and deploy.", 503);
    const known = new Set(manifest.images.map((i) => i.file));

    if ("image" in body) {
      const image = clip(body.image, MAXLEN.image);
      if (!image) return bad("Image path cannot be empty.");
      const named = image.replace(/^.*\//, "");
      if (!known.has(named) || /^https?:|^\/\/|\.\./i.test(image)) {
        return bad("That image is not in assets/images. Push the photo, run `npm run images`, and try again.");
      }
      put("image", `assets/images/${named}`);
    }
    if ("images" in body) {
      const extras = [];
      for (const part of clip(body.images, MAXLEN.images).split(",")) {
        const f = part.trim().replace(/^.*\//, "");
        if (!f) continue;
        if (!known.has(f)) return bad(`Extra image "${f}" is not in assets/images.`);
        extras.push(`assets/images/${f}`);
      }
      put("images", extras.join(","));
    }
  }
  if ("category" in body) put("category", clip(body.category, MAXLEN.category));
  if ("visible" in body) put("visible", body.visible ? 1 : 0);
  // Leads the catalogue. A toggle, so coerced rather than validated — there is
  // no value a caller could send that means anything other than on or off.
  if ("pinned" in body) put("pinned", body.pinned ? 1 : 0);
  if ("sort" in body) {
    const sort = parsePaise(body.sort);
    if (sort === null) return bad("Sort must be a non-negative integer.");
    put("sort", sort);
  }
  if ("slug" in body) {
    const slug = slugify(body.slug);
    if (!slug) return bad("Slug cannot be empty.");
    const dup = await env.DB.prepare(
      `SELECT id FROM products WHERE slug = ? AND id != ?`
    ).bind(slug, id).first();
    if (dup) return bad("Another product already uses that slug.", 409);
    put("slug", slug);
  }

  if (!sets.length) return bad("Nothing to update.");

  put("updated_at", now());
  args.push(id);
  await env.DB.prepare(`UPDATE products SET ${sets.join(", ")} WHERE id = ?`).bind(...args).run();

  const row = await env.DB.prepare(
    `SELECT id, slug, name, description, price_paise, image, images, category,
            visible, sort, compare_at_paise, updated_at FROM products WHERE id = ?`
  ).bind(id).first();
  return json({ ok: true, product: row });
}

// ── bulk update ───────────────────────────────────────────────────
// PATCH /api/admin/products with
// { items: [{id, price_paise?, visible?, description?, personalise_label?,
//            personalise_required?, pinned?, compare_at_paise?}] }.
//
// Exists because correcting the seeded placeholder prices meant 26 separate
// round trips through the single-row endpoint. Same validation as
// updateProduct().
//
// Price, visibility and description are settable in bulk — the three things a
// catalogue pass actually changes. Description was added last: it was already
// settable one row at a time through updateProduct(), so the dashboard could
// offer it per-row and not in "Save all changes", which would have meant an edit
// silently sitting outside the batch the bulk bar claims to be counting.
//
// This does NOT widen the listing agent. AGENT_ROUTES in agent.js is an
// exact-match allowlist that omits `PATCH /api/admin/products` precisely because
// it reaches every existing row; a field added here is a field the agent still
// cannot reach through THIS route. (The agent's own describe and former-price
// routes each fill ONE blank column and nothing else — see their WHERE clauses.)
// test/admin.mjs asserts that rather than trusting this comment.
//
// ALL-OR-NOTHING on purpose: every row is validated before anything is written.
// A partial write is the worst outcome here — you'd have no idea which of 26
// prices took, and re-submitting would double-apply nothing but would still
// leave you guessing. One bad row rejects the batch and names it.
export async function bulkUpdateProducts(env, body) {
  const items = body?.items;
  if (!Array.isArray(items) || items.length === 0) {
    return bad("Nothing to update.");
  }
  if (items.length > 200) return bad("Too many products in one request.");

  // Pass 1: validate and resolve. Nothing is written in this pass.
  const seen = new Set();
  const planned = [];
  for (const it of items) {
    const id = clip(it?.id, 40);
    if (!id) return bad("An item is missing its id.");
    if (seen.has(id)) return bad("The same product appears twice in one request.");
    seen.add(id);

    const sets = [];
    const args = [];

    let price = null;
    if ("price_paise" in (it || {})) {
      price = parsePaise(it.price_paise);
      if (price === null) {
        return bad(`Price for one item isn't a whole number of paise (got ${JSON.stringify(it.price_paise)}).`);
      }
      sets.push("price_paise = ?");
      args.push(price);
    }
    if ("visible" in (it || {})) {
      sets.push("visible = ?");
      args.push(it.visible ? 1 : 0);
    }
    // Clipped, not rejected — same as updateProduct(). A description is prose
    // typed into a textarea; failing the whole batch because someone ran 40
    // characters over the limit would lose every other edit in it, and the
    // textarea already shows a counter.
    if ("description" in (it || {})) {
      sets.push("description = ?");
      args.push(clip(it.description, MAXLEN.desc));
    }
    if ("personalise_label" in (it || {})) {
      sets.push("personalise_label = ?");
      args.push(clip(it.personalise_label, MAXLEN.personalise));
    }
    if ("personalise_required" in (it || {})) {
      sets.push("personalise_required = ?");
      args.push(it.personalise_required ? 1 : 0);
    }
    if ("pinned" in (it || {})) {
      sets.push("pinned = ?");
      args.push(it.pinned ? 1 : 0);
    }
    // The former price cannot be validated yet: its rule needs the row's stored
    // price, which pass 2 fetches. Carried through and applied there.
    const hasCompare = "compare_at_paise" in (it || {});
    if (!sets.length && !hasCompare) return bad("An item has nothing to update.");

    planned.push({ id, sets, args, price, body: it });
  }

  // Confirm every id exists before touching anything — otherwise a typo'd id
  // would silently update nothing while reporting success.
  const ids = planned.map((p) => p.id);
  // selectIn, not one IN list: this route accepts 200 ids and D1 binds 100.
  const results = await selectIn(env, (ph) =>
    `SELECT id, price_paise, compare_at_paise FROM products WHERE id IN (${ph})`, ids);
  const byId = new Map(results.map((r) => [r.id, r]));
  const missing = ids.filter((i) => !byId.has(i));
  if (missing.length) {
    return bad(`${missing.length} product(s) in this request no longer exist. Reload and try again.`, 409);
  }

  // The former-price rule, per item, against the price each row will end up
  // with. Same function as the single-row editor — see resolveCompareAt().
  for (const p of planned) {
    const row = byId.get(p.id);
    const outcome = resolveCompareAt(p.body, row, p.price ?? row.price_paise);
    if (outcome.error) return bad(`${outcome.error} (${row.id.slice(0, 8)}…)`);
    if (outcome.write) { p.sets.push("compare_at_paise = ?"); p.args.push(outcome.value); }
    if (!p.sets.length) return bad("An item has nothing to update.");
  }

  // Pass 2: write. batch() is a single D1 transaction, so a failure mid-way
  // rolls the whole thing back rather than leaving half the prices changed.
  const ts = now();
  const stmts = planned.map((p) => env.DB.prepare(
    `UPDATE products SET ${p.sets.join(", ")}, updated_at = ? WHERE id = ?`
  ).bind(...p.args, ts, p.id));

  await env.DB.batch(stmts);

  const rows = await selectIn(env, (ph) =>
    `SELECT id, slug, name, price_paise, visible FROM products WHERE id IN (${ph})`, ids);

  return json({ ok: true, updated: planned.length, products: rows });
}

// Deleting a product must never alter order history: order_items snapshots the
// name and price, and its product_id is nullable precisely so this can happen.
// It is NOT a cascade — the FK is on order_id, not product_id.
export async function deleteProduct(env, id) {
  const row = await env.DB.prepare(`SELECT id, name FROM products WHERE id = ?`).bind(id).first();
  if (!row) return bad("Product not found.", 404);

  const sold = await env.DB.prepare(
    `SELECT COUNT(*) AS n FROM order_items WHERE product_id = ?`
  ).bind(id).first();

  // Hiding is almost always what's wanted for something already sold: it keeps
  // the row available for reporting while removing it from the shop.
  if ((sold?.n || 0) > 0) {
    await env.DB.prepare(`UPDATE products SET visible = 0, updated_at = ? WHERE id = ?`)
      .bind(now(), id).run();
    return json({
      ok: true, hidden: true, orders: sold.n,
      message: `"${row.name}" appears in ${sold.n} order line(s), so it was hidden rather than deleted. Order history is preserved.`,
    });
  }

  await env.DB.prepare(`DELETE FROM products WHERE id = ?`).bind(id).run();
  return json({ ok: true, deleted: true });
}

// ── orders ────────────────────────────────────────────────────────
// The pipeline, plus the three outcomes that end it. Kept in this order so the
// dashboard's status filter reads like the journey.
const ORDER_STATUSES = [
  "pending", "paid", "in_production", "ready", "shipped", "delivered",
  "failed", "cancelled", "refunded",
];

// Where a refund is still possible. Widened with the production stages
// DELIBERATELY: money has changed hands from `paid` onwards, and a customer who
// asks for their money back while the print is on the bed must not be told
// `Cannot refund an order with status "in_production"`.
const REFUNDABLE = ["paid", "in_production", "ready", "shipped", "delivered"];

export async function listOrders(env, url) {
  const status = clip(url.searchParams.get("status"), 20);
  const limit = Math.min(200, Math.max(1, parseInt(url.searchParams.get("limit"), 10) || 100));

  const where = ORDER_STATUSES.includes(status) ? `WHERE status = ?` : "";
  const bindArgs = where ? [status, limit] : [limit];

  const { results: orders } = await env.DB.prepare(
    `SELECT id, receipt, rzp_order_id, rzp_payment_id, status, subtotal_paise,
            discount_paise, coupon_code, shipping_paise, total_paise, delivery,
            cust_name, cust_email, cust_phone, addr_line, addr_city, addr_state,
            addr_pin, notes, created_at, paid_at, production_at, ready_at,
            shipped_at, delivered_at, courier, tracking_id, pay_reminder_at, gift
       FROM orders ${where} ORDER BY created_at DESC LIMIT ?`
  ).bind(...bindArgs).all();

  const list = orders || [];

  // One query for all line items rather than N+1.
  let items = [];
  if (list.length) {
    // ?limit= goes to 200 and D1 binds 100, hence selectIn. Each order's lines
    // come back in one slice, so ORDER BY pos still orders them within an order.
    items = await selectIn(env, (ph) =>
      `SELECT order_id, name, price_paise, qty, personalisation, pos, design_id <> '' AS has_print FROM order_items
        WHERE order_id IN (${ph}) ORDER BY pos`, list.map((o) => o.id));
  }

  const byOrder = new Map();
  for (const it of items) {
    if (!byOrder.has(it.order_id)) byOrder.set(it.order_id, []);
    byOrder.get(it.order_id).push(it);
  }

  const { results: counts } = await env.DB.prepare(
    `SELECT status, COUNT(*) AS n, SUM(total_paise) AS total FROM orders GROUP BY status`
  ).all();

  // For "Ship together": every order still to ship, grouped by customer (email,
  // or phone by its last 10 digits — the same rule shipTogether enforces). Read
  // from ALL orders, not the filtered page, so the button is right under any filter.
  const { results: open } = await env.DB.prepare(
    `SELECT id, receipt, status, cust_email, cust_phone, addr_line, addr_pin, total_paise, created_at
       FROM orders WHERE status IN ('paid','in_production','ready') ORDER BY created_at`
  ).all();
  // One identifier for the whole group, as shipTogether requires: everyone with
  // this order's email, or (if that is just this order) everyone with its phone.
  const together = (o) => {
    if (!SHIPPABLE.has(o.status)) return [];
    const e = emailKey(o.cust_email), ph = phoneTail(o.cust_phone);
    const byEmail = e ? (open || []).filter((x) => emailKey(x.cust_email) === e) : [];
    const byPhone = ph.length === 10 ? (open || []).filter((x) => phoneTail(x.cust_phone) === ph) : [];
    const group = byEmail.length >= byPhone.length ? byEmail : byPhone;
    if (group.length < 2) return [];
    // The street line is a hint for choosing ship_to; the full address is already
    // on each card.
    return group.map((x) => ({ id: x.id, receipt: x.receipt, status: x.status, total_paise: x.total_paise,
      addr_line: x.addr_line || "", addr_pin: x.addr_pin || "" }));
  };

  return json({
    orders: list.map((o) => ({
      ...o,
      items: byOrder.get(o.id) || [],
      // Told to the dashboard rather than mirrored there. The transition table
      // and the refund rule live here and are re-checked here; a second copy in
      // the browser would be one more thing to keep in step, and drift would show
      // up as a button that 409s.
      status_label: statusLabel(o.status),
      next_stages: ALLOWED_TRANSITIONS[o.status] || [],
      can_refund: REFUNDABLE.includes(o.status) && Boolean(o.rzp_payment_id),
      ship_together: together(o),
    })),
    counts: counts || [],
  });
}

// Status transitions are restricted. 'paid' is deliberately NOT settable here:
// it's written by the webhook from Razorpay's confirmation, and letting the
// dashboard set it by hand would mean an unpaid order could be marked paid.
// Orders that can still go into a parcel, and the phone comparison used to tell
// whether two orders are the same customer's (see shipTogether).
const SHIPPABLE = new Set(["paid", "in_production", "ready"]);
const phoneTail = (s) => String(s || "").replace(/\D/g, "").slice(-10);
const emailKey = (s) => String(s || "").trim().toLowerCase();
// True when EVERY order shares one email, or EVERY order shares one valid phone.
// Not "each matches the first": A~B by email and C~B by phone would pass that
// while A and C share nothing, and C's items would be mailed to A's address.
function oneCustomer(orders) {
  const e = emailKey(orders[0]?.cust_email);
  const ph = phoneTail(orders[0]?.cust_phone);
  return (e !== "" && orders.every((o) => emailKey(o.cust_email) === e))
      || (ph.length === 10 && orders.every((o) => phoneTail(o.cust_phone) === ph));
}

const ALLOWED_TRANSITIONS = {
  pending: ["cancelled"],
  // Skipping forward stays legal. Something already on the shelf still ships in
  // ONE click, exactly as before these stages existed — adding stages must not
  // turn a one-click job into four.
  paid: ["in_production", "ready", "shipped", "cancelled"],
  in_production: ["ready", "shipped", "cancelled"],
  ready: ["shipped", "cancelled"],
  shipped: ["delivered", "cancelled"],
  // Terminal. A refund is still possible, but only through the refund action,
  // which is what actually moves the money.
  delivered: [],
  failed: ["cancelled"],
};

// The timestamp each stage stamps on arrival. Mirrors paid_at / shipped_at,
// which already worked this way.
const STAGE_STAMP = {
  in_production: "production_at",
  ready: "ready_at",
  shipped: "shipped_at",
  delivered: "delivered_at",
};

// Which stages email the customer, and what they say.
//
// `ready` is deliberately ABSENT: it advances the tracker and the dashboard and
// sends nothing. It is usually only hours before shipping, and two mails that
// close together read as padding rather than progress. Its absence from this
// table is the entire implementation of that decision.
const STAGE_EMAIL = {
  in_production: {
    subject: (o) => `We've started printing your order — ${o.receipt}`,
    html: (env, o) => orderInProductionEmail(env, o),
    text: (o) => `Good news — your order ${o.receipt} is on the printer now.\n`
      + `\nI'll email you again when it ships.\n\n— Aswin\nhttps://3d-prints.aswincloud.com\n`,
  },
  shipped: {
    subject: (o) => `Your order has shipped — ${o.receipt}`,
    html: (env, o) => orderShippedEmail(env, o, {
      courier: o.courier,
      tracking: o.tracking_id,
      trackingUrl: trackingUrlFor(o.courier, o.tracking_id),
    }),
    text: (o) => `Your order ${o.receipt} has shipped.\n`
      + (o.courier ? `Courier: ${o.courier}\n` : "")
      + (o.tracking_id ? `Tracking: ${o.tracking_id}\n` : "")
      + `\n— Aswin\nhttps://3d-prints.aswincloud.com\n`,
  },
  delivered: {
    subject: (o) => `Delivered — ${o.receipt}`,
    html: (env, o) => orderDeliveredEmail(env, o),
    text: (o) => `Your order ${o.receipt} has been delivered.\n`
      + `\nIf anything is not right, just reply to this email.\n\n— Aswin\n`
      + `https://3d-prints.aswincloud.com\n`,
  },
};

// The invoicer's half of the shipment sync (see src/shipsync.js). Moves one
// order to "shipped" or "delivered" along the same ALLOWED_TRANSITIONS the
// dashboard uses, records courier/tracking, and sends the shop's own email for
// the stage — but NEVER calls the invoicer back: the invoicer sent the WhatsApp,
// which is why it is calling. Idempotent: an order already at or past the
// stage answers "already" and changes nothing, so a retried call is harmless.
//
// `email: false` updates silently. Used once, by hand, to reconcile an order
// whose customer was already told (AP-f814ee35).
export async function applyStageFromInvoicer(env, { receipt, kind, courier, tracking, email = true }, ctx = null) {
  const found = await env.DB.prepare(`SELECT * FROM orders WHERE receipt = ?`).bind(receipt).first();
  if (!found) return bad("Order not found.", 404);
  // A copy: the row below is compared against what was read, and the update
  // must not be able to change it underneath.
  const order = { ...found };

  const rank = { paid: 1, in_production: 2, ready: 3, shipped: 4, delivered: 5 };
  if (order.status === kind || (rank[order.status] || 0) > rank[kind]) {
    return json({ ok: true, already: true, status: order.status });
  }
  // Delivered without a recorded shipment goes through "shipped" first, so the
  // shipped_at stamp is not left empty on a delivered order.
  const steps = kind === "delivered" && order.status !== "shipped" ? ["shipped", "delivered"] : [kind];
  let status = order.status;
  for (const step of steps) {
    if (!(ALLOWED_TRANSITIONS[status] || []).includes(step)) {
      return bad(`Cannot go from "${status}" to "${step}".`, 409);
    }
    status = step;
  }

  const sets = ["status = ?"]; const args = [kind];
  for (const step of steps) { sets.push(`${STAGE_STAMP[step]} = COALESCE(${STAGE_STAMP[step]}, ?)`); args.push(now()); }
  if (courier) { sets.push("courier = ?"); args.push(clip(courier, MAXLEN.courier)); }
  if (tracking) { sets.push("tracking_id = ?"); args.push(clip(tracking, MAXLEN.tracking)); }
  args.push(order.id, order.status);
  // Guarded on the status read above, so two racing calls cannot both send.
  const res = await env.DB.prepare(
    `UPDATE orders SET ${sets.join(", ")} WHERE id = ? AND status = ?`).bind(...args).run();
  if (!res.meta?.changes) {
    // The order moved between the read and the write. Say what it is now:
    // "already" only if it reached the stage (another call got there first);
    // otherwise it was cancelled or refunded meanwhile, and that is a refusal.
    const now_ = await env.DB.prepare(`SELECT status FROM orders WHERE id = ?`).bind(order.id).first();
    const st = now_?.status || "";
    if ((rank[st] || 0) >= rank[kind]) return json({ ok: true, already: true, status: st });
    return bad(`Order is now "${st || "missing"}"; not moved.`, 409);
  }

  const merged = { ...order, status: kind, courier: courier || order.courier, tracking_id: tracking || order.tracking_id };
  const mail = STAGE_EMAIL[kind];
  let emailed = false;
  if (email && mail && env.RESEND_API_KEY && merged.cust_email) {
    emailed = true;
    const send = sendEmail(env, {
      to: merged.cust_email,
      bcc: ownerCopy(env),
      replyTo: ownerCopy(env),
      subject: mail.subject(merged), html: mail.html(env, merged), text: mail.text(merged),
    }).then((r) => { if (!r.ok) console.error(`${kind} email (from invoicer) failed`, receipt, r.status, r.error); });
    if (ctx?.waitUntil) ctx.waitUntil(send); else await send;
  }
  console.log("shipment sync from invoicer", receipt, order.status, "->", kind, emailed ? "emailed" : "silent");
  return json({ ok: true, status: kind, emailed });
}

// ── POST /api/admin/orders/ship-together ──────────────────────────
// Several orders from one customer, packed in one parcel: marked shipped together
// with one courier and tracking number, and the customer gets ONE email and ONE
// WhatsApp listing them all, instead of one of each per order.
//
// Body: { ids: [order id…], ship_to: <one of ids>, courier, tracking_id }
//   - 2 to 10 orders, every one paid / in production / ready;
//   - all from the same customer — same email, or same phone by its last 10
//     digits — so two strangers' orders can never be sent each other's details;
//   - ship_to picks whose address the parcel went to, because a repeat
//     customer's orders can carry differently typed addresses;
//   - a tracking number is required: it is the point of the message.
// Each order moves with an UPDATE guarded on the status read, and only the ones
// that actually moved are notified — a double click cannot send twice.

export async function shipTogether(env, body, ctx = null) {
  const ids = [...new Set((Array.isArray(body?.ids) ? body.ids : []).map((x) => clip(x, 64)).filter(Boolean))];
  if (ids.length < 2) return bad("Pick at least two orders to ship together.");
  if (ids.length > 10) return bad("At most ten orders in one parcel.");
  const shipTo = clip(body?.ship_to, 64);
  if (!ids.includes(shipTo)) return bad("Choose which order's address the parcel went to.");
  const courier = clip(body?.courier, MAXLEN.courier);
  const tracking = clip(body?.tracking_id, MAXLEN.tracking);
  if (!tracking) return bad("A tracking number is needed to ship orders together.");

  const ph = ids.map(() => "?").join(",");
  // Oldest first, so the email and WhatsApp list them in the order they were placed.
  const { results } = await env.DB.prepare(`SELECT * FROM orders WHERE id IN (${ph}) ORDER BY created_at`).bind(...ids).all();
  const orders = results || [];
  if (orders.length !== ids.length) return bad("One of those orders no longer exists.", 404);
  const notShippable = orders.filter((o) => !SHIPPABLE.has(o.status));
  if (notShippable.length) {
    return bad(`${notShippable.map((o) => o.receipt).join(", ")} can't be shipped from "${notShippable[0].status}".`, 409);
  }
  if (!oneCustomer(orders)) return bad("Those orders are from different customers — they can't share a parcel.", 409);

  const t = now();
  const moved = [];
  for (const o of orders) {
    const r = await env.DB.prepare(
      `UPDATE orders SET status = 'shipped', shipped_at = COALESCE(shipped_at, ?), courier = ?, tracking_id = ?
        WHERE id = ? AND status = ?`
    ).bind(t, courier || null, tracking, o.id, o.status).run();
    if (r.meta?.changes) moved.push({ ...o, status: "shipped", shipped_at: o.shipped_at || t, courier: courier || null, tracking_id: tracking });
  }
  if (!moved.length) return json({ ok: true, shipped: [], emailed: false, whatsapp: "off", note: "Already shipped." });

  // The parcel's destination is the order the owner chose, as loaded — even if
  // that order itself did not move (shipped elsewhere in a race): the address is
  // where the box went. The list of orders is only those that actually moved.
  const ship = orders.find((o) => o.id === shipTo);
  const ordered = [...moved.filter((o) => o.id === shipTo), ...moved.filter((o) => o.id !== shipTo)];

  const iph = ordered.map(() => "?").join(",");
  // `ship` may not be in `ordered` (see above); it only lends its name and address.
  const { results: items } = await env.DB.prepare(
    `SELECT order_id, name, qty FROM order_items WHERE order_id IN (${iph}) ORDER BY pos`).bind(...ordered.map((o) => o.id)).all();
  for (const o of ordered) o.items = (items || []).filter((i) => i.order_id === o.id);

  let emailed = false;
  if (env.RESEND_API_KEY && ship.cust_email) {
    emailed = true;
    const receipts = ordered.map((o) => o.receipt).join(", ");
    const send = sendEmail(env, {
      to: ship.cust_email,
      bcc: ownerCopy(env),
      replyTo: ownerCopy(env),
      subject: `Your ${ordered.length} orders have shipped — ${receipts}`,
      html: ordersShippedTogetherEmail(env, ship, ordered, { courier, tracking, trackingUrl: trackingUrlFor(courier, tracking) }),
      text: `Your orders ${receipts} have shipped together in one parcel.\n`
        + (courier ? `Courier: ${courier}\n` : "") + `Tracking: ${tracking}\n`,
    }).then((r) => { if (!r.ok) console.error("combined shipped email failed", receipts, r.status, r.error); });
    if (ctx?.waitUntil) ctx.waitUntil(send); else await send;
  }

  let whatsapp = "off";
  if (String(env.INVOICE_ENABLED ?? "").toLowerCase() === "true") {
    whatsapp = "queued";
    const notify = sendCombinedShipment(env, ordered, { courier, tracking });
    if (ctx?.waitUntil) ctx.waitUntil(notify); else await notify;
  }
  return json({ ok: true, shipped: ordered.map((o) => o.receipt), emailed, whatsapp });
}

export async function updateOrder(env, id, body, ctx = null) {
  // SELECT * because the shipped email needs the customer's name, email and
  // address, and listing them here would mean editing this query every time the
  // template wants another field.
  const order = await env.DB.prepare(
    `SELECT * FROM orders WHERE id = ?`
  ).bind(id).first();
  if (!order) return bad("Order not found.", 404);

  const sets = [];
  const args = [];
  // The stage just ENTERED, or null. Null when the status did not change, which
  // is what stops a re-save from re-notifying.
  let entered = null;

  if ("status" in body) {
    const next = clip(body.status, 20);
    if (!ORDER_STATUSES.includes(next)) return bad("Unknown status.");
    if (next === "paid") {
      return bad("An order is marked paid by Razorpay's webhook, not by hand.", 409);
    }
    if (next === "refunded") {
      return bad("Use the refund action so the money actually moves.", 409);
    }
    const allowed = ALLOWED_TRANSITIONS[order.status] || [];
    if (next !== order.status && !allowed.includes(next)) {
      return bad(`Cannot go from "${order.status}" to "${next}".`, 409);
    }
    sets.push("status = ?"); args.push(next);

    // Only on the TRANSITION. Re-saving an order that is already shipped — to
    // correct a typo'd tracking number, say — must not stamp a new time over the
    // real one, and must not send a second "your order has shipped" email.
    if (next !== order.status) {
      entered = next;
      const stamp = STAGE_STAMP[next];
      if (stamp) { sets.push(`${stamp} = ?`); args.push(now()); }
    }
  }

  if ("notes" in body) { sets.push("notes = ?"); args.push(clip(body.notes, MAXLEN.note)); }

  // Both optional, and both stored rather than only emailed: the tracking number
  // is what a customer asks about a week later, and it has to be findable then.
  if ("courier" in body) { sets.push("courier = ?"); args.push(clip(body.courier, MAXLEN.courier) || null); }
  if ("tracking_id" in body) { sets.push("tracking_id = ?"); args.push(clip(body.tracking_id, MAXLEN.tracking) || null); }

  if (!sets.length) return bad("Nothing to update.");

  args.push(id);
  // A status CHANGE is conditional on the status that was read above. Without
  // it, the webhook marking this order paid between the read and this write was
  // overwritten: the customer got "Order confirmed" and the row said cancelled.
  // Same guard shipTogether and the invoicer sync already carry.
  //
  // Guarded whenever a status is WRITTEN, not only when it changes. A re-save
  // of the current status (with a note, say) still puts `status = ?` in the SET
  // list, so unguarded it wrote the stale status back over a payment that
  // landed in between — the same overwrite by another door.
  const writesStatus = "status" in body;
  let where = "WHERE id = ?";
  if (writesStatus) { where += " AND status = ?"; args.push(order.status); }
  const upd = await env.DB.prepare(`UPDATE orders SET ${sets.join(", ")} ${where}`).bind(...args).run();
  if (writesStatus && upd.meta?.changes === 0) {
    return bad("This order changed while you were looking at it. Refresh and try again.", 409);
  }

  const row = await env.DB.prepare(
    `SELECT id, receipt, status, notes, paid_at, production_at, ready_at,
            shipped_at, delivered_at, courier, tracking_id FROM orders WHERE id = ?`
  ).bind(id).first();

  // Tell the customer. The confirmation email promises "I'll email you again when
  // it ships" — until now nothing kept that promise.
  //
  // Sent through waitUntil so a slow or failing Resend call does not hold up the
  // dashboard, and a failure is logged rather than surfaced: the order IS shipped
  // either way, and an error toast would suggest the status change did not stick.
  const mail = entered ? STAGE_EMAIL[entered] : null;
  if (mail && env.RESEND_API_KEY) {
    const merged = { ...order, ...row };
    const send = sendEmail(env, {
      to: merged.cust_email,
      bcc: ownerCopy(env),
      replyTo: ownerCopy(env),
      subject: mail.subject(merged),
      html: mail.html(env, merged),
      text: mail.text(merged),
    }).then((r) => {
      if (!r.ok) console.error(`${entered} email failed`, merged.receipt, r.status, r.error);
    });
    if (ctx?.waitUntil) ctx.waitUntil(send); else await send;
  }

  // The customer's WhatsApp, for shipped and delivered. Sent BY THE INVOICER —
  // it holds the templates, the number and the invoice — so this only tells it
  // the order moved. Transition-only, like the email above: a re-save to correct
  // a tracking number must not re-notify, and the invoicer refuses a repeat too.
  //
  // Fire-and-forget through waitUntil. sendOrderShipment never throws, and the
  // dashboard must not wait on a second Worker to confirm a status change that
  // has already been written.
  let whatsapp = "off";
  if ((entered === "shipped" || entered === "delivered")
      && String(env.INVOICE_ENABLED ?? "").toLowerCase() === "true") {
    whatsapp = "queued";
    const notify = sendOrderShipment(env, { ...order, ...row }, entered);
    if (ctx?.waitUntil) ctx.waitUntil(notify); else await notify;
  }

  // `emailed` drives the dashboard's toast, so it must reflect whether a mail
  // actually went — entering `ready` changes the order and sends nothing.
  return json({ ok: true, order: row, emailed: Boolean(mail && env.RESEND_API_KEY), whatsapp });
}

// A direct tracking link where the courier is one we can recognise, otherwise
// nothing — the email falls back to the receipt button.
//

// ── refunds ───────────────────────────────────────────────────────
// Real money. Guarded accordingly: only a paid/shipped order, only up to what
// was actually collected, and the local row is only updated after Razorpay
// confirms — so a failed refund never shows as refunded.
// POST /api/admin/orders/:id/remind — send the customer the "payment pending"
// WhatsApp with their Complete-payment link. Owner-pressed, never automatic.
// Pending orders only; mints a pay link for orders created before links
// existed; records when it was sent so the dashboard can show it.
export async function remindPayment(env, id) {
  const o = await env.DB.prepare(
    `SELECT id, receipt, status, total_paise, cust_name, cust_phone, pay_token FROM orders WHERE id = ?`).bind(id).first();
  if (!o) return bad("Order not found.", 404);
  if (o.status !== "pending") return bad("Only unpaid (pending) orders can get a payment reminder.", 409);
  if (!o.cust_phone) return bad("This order has no phone number.", 400);
  if (!o.pay_token) {
    o.pay_token = randToken(16);
    await env.DB.prepare(`UPDATE orders SET pay_token = ? WHERE id = ? AND pay_token IS NULL`).bind(o.pay_token, o.id).run();
    const back = await env.DB.prepare(`SELECT pay_token FROM orders WHERE id = ?`).bind(o.id).first();
    o.pay_token = back?.pay_token || o.pay_token;
  }
  const r = await sendPaymentReminder(env, o);
  if (!r.ok) return bad(`WhatsApp not sent: ${r.error || r.whatsapp || "unknown error"}`, 502);
  await env.DB.prepare(`UPDATE orders SET pay_reminder_at = ? WHERE id = ?`).bind(now(), o.id).run();
  const site = trimSlashes(env.APP_BASE_URL || "https://3d-prints.aswincloud.com");
  return json({ ok: true, link: `${site}/o/${o.pay_token}` });
}

export async function refundOrder(env, id, body) {
  if (!paymentsConfigured(env)) return bad("Razorpay isn't configured.", 503);

  const order = await env.DB.prepare(
    `SELECT id, receipt, status, total_paise, rzp_payment_id FROM orders WHERE id = ?`
  ).bind(id).first();
  if (!order) return bad("Order not found.", 404);

  if (!order.rzp_payment_id) {
    return bad("This order has no payment to refund.", 409);
  }
  if (!REFUNDABLE.includes(order.status)) {
    return bad(`Cannot refund an order with status "${order.status}".`, 409);
  }

  // Omit the amount for a full refund; otherwise partial.
  const requested = parsePaise(body?.amount_paise);
  if (body?.amount_paise !== undefined && requested === null) {
    return bad("Refund amount must be a whole number of paise.");
  }
  if (requested !== null && requested < 100) {
    return bad("Refund must be at least ₹1.");
  }
  if (requested !== null && requested > order.total_paise) {
    return bad(`Cannot refund more than the ₹${(order.total_paise / 100).toFixed(2)} collected.`);
  }

  const partial = requested !== null && requested < order.total_paise;

  const r = await refundPayment(env, order.rzp_payment_id, partial ? requested : undefined);
  if (!r.ok) {
    console.error("refund failed", order.receipt, r.status, JSON.stringify(r.body || {}));
    const desc = r.body?.error?.description;
    return bad(desc ? `Razorpay refused the refund: ${desc}` : "The refund could not be processed.", 502);
  }

  // Only a FULL refund changes the order's status; a partial one is recorded in
  // the notes so the order stays fulfilable.
  if (partial) {
    const note = `Partial refund of ₹${(requested / 100).toFixed(2)} (${r.refund?.id || "no id"}).`;
    await env.DB.prepare(
      `UPDATE orders SET notes = TRIM(COALESCE(notes,'') || ' ' || ?) WHERE id = ?`
    ).bind(note, id).run();
  } else {
    await env.DB.prepare(`UPDATE orders SET status = 'refunded' WHERE id = ?`).bind(id).run();
  }

  return json({
    ok: true,
    partial,
    refund_id: r.refund?.id || null,
    amount_paise: partial ? requested : order.total_paise,
  });
}

// ── dashboard summary ─────────────────────────────────────────────
export async function stats(env) {
  // Every stage from paid onwards is money that has arrived. This counted only
  // 'paid' and 'shipped', so the moment an order was marked "in production" it
  // fell out of the revenue figure and came back when it shipped — the number on
  // the dashboard went DOWN as work progressed.
  const paid = await env.DB.prepare(
    `SELECT COUNT(*) AS orders, COALESCE(SUM(total_paise),0) AS revenue
       FROM orders WHERE status IN ('paid','in_production','ready','shipped','delivered')`
  ).first();
  const pending = await env.DB.prepare(
    `SELECT COUNT(*) AS n FROM orders WHERE status = 'pending'`
  ).first();
  const products = await env.DB.prepare(
    `SELECT COUNT(*) AS total, COALESCE(SUM(visible),0) AS visible FROM products`
  ).first();
  return json({
    paid_orders: paid?.orders || 0,
    revenue_paise: paid?.revenue || 0,
    pending_orders: pending?.n || 0,
    products_total: products?.total || 0,
    products_visible: products?.visible || 0,
  });
}
