// Shared helpers: JSON responses, ids, HMAC, HTML escaping, Resend email.
// Ported from ~/projects/invoicer/src/lib.js. Differences noted inline.

export const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });

export const bad = (msg, status = 400) => json({ error: msg }, status);

export const uid = () => crypto.randomUUID();

// short random hex token
export function randToken(bytes = 32) {
  const a = new Uint8Array(bytes);
  crypto.getRandomValues(a);
  return [...a].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export const now = () => Date.now();

// Rows for `… WHERE col IN (?, ?, …)` over a list of ANY length.
//
// D1 refuses a statement with more than 100 bound parameters, and the fakes the
// tests run on do not — so a list that could pass 100 (a bulk edit of every
// product, the dashboard asking for 200 orders) worked in every test and would
// answer 500 in production. The list is bound in slices well under the cap and
// the rows are returned together. `sqlFor(placeholders)` builds the statement;
// an ORDER BY inside it therefore sorts within a slice, not across them.
const IN_SLICE = 90;
export async function selectIn(env, sqlFor, ids) {
  const rows = [];
  for (let i = 0; i < ids.length; i += IN_SLICE) {
    const part = ids.slice(i, i + IN_SLICE);
    const { results } = await env.DB.prepare(sqlFor(part.map(() => "?").join(","))).bind(...part).all();
    for (const r of results || []) rows.push(r);
  }
  return rows;
}

// ── HMAC-SHA256 ───────────────────────────────────────────────────
async function hmacKey(secret) {
  return crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
}

// Invoicer's sign()/unsign() are base64url AND glue the payload onto the
// signature (`value.sig`). Razorpay sends a bare lowercase hex digest in a
// header, so it needs its own primitive rather than a reuse of those.
export async function hmacHex(message, secret) {
  const key = await hmacKey(secret);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// Constant-time compare of two hex digests. Length is compared first and
// non-secret (it's a fixed 64 chars for SHA-256), so an early return there
// leaks nothing.
export function timingSafeEqualHex(a, b) {
  const x = String(a || "");
  const y = String(b || "");
  if (x.length !== y.length) return false;
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x.charCodeAt(i) ^ y.charCodeAt(i);
  return diff === 0;
}

export async function sign(value, secret) {
  const key = await hmacKey(secret);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(value));
  const b64 = btoa(String.fromCharCode(...new Uint8Array(sig)))
    .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  return `${value}.${b64}`;
}

export async function unsign(signed, secret) {
  const i = String(signed || "").lastIndexOf(".");
  if (i < 0) return null;
  const value = signed.slice(0, i);
  const expected = await sign(value, secret);
  if (expected.length !== signed.length) return null;
  let diff = 0;
  for (let j = 0; j < expected.length; j++) diff |= expected.charCodeAt(j) ^ signed.charCodeAt(j);
  return diff === 0 ? value : null;
}

// decodeURIComponent throws a URIError on a stray "%" ("100%", "%E0%A4%A").
// Cookies and header values are written by whoever sent the request — including
// other sites on the parent domain, whose cookies arrive here too — so one
// malformed value must not turn every request that carries it into a 500. The
// raw text is returned instead: it will simply fail whatever check comes next.
export function safeDecode(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return String(value ?? "");
  }
}

// ── cookies ───────────────────────────────────────────────────────
export function parseCookies(req) {
  const out = {};
  const h = req.headers.get("cookie") || "";
  h.split(";").forEach((p) => {
    const i = p.indexOf("=");
    if (i > 0) out[p.slice(0, i).trim()] = safeDecode(p.slice(i + 1).trim());
  });
  return out;
}

export function cookie(name, value, { maxAge = 60 * 60 * 24 * 30, del = false } = {}) {
  return [
    `${name}=${del ? "" : encodeURIComponent(value)}`,
    "Path=/", "HttpOnly", "Secure", "SameSite=Lax",
    `Max-Age=${del ? 0 : maxAge}`,
  ].join("; ");
}

// ── HTML escaping ─────────────────────────────────────────────────
// The old send-quote.yml workflow interpolated customer input straight into
// email HTML ($NAME, $DESC). Every value that reaches an email template here
// goes through this first.
export function esc(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

// ── money ─────────────────────────────────────────────────────────
// Money is INTEGER paise everywhere (invoicer uses REAL; Razorpay's API is
// integer-paise native and float rupees drift when summed).
export const rupees = (paise) =>
  "₹" + (Math.round(Number(paise) || 0) / 100).toLocaleString("en-IN", {
    minimumFractionDigits: 0,
    maximumFractionDigits: 2,
  });

// ── Resend email (NOTE: User-Agent header is REQUIRED or Resend 403s /1010) ──
function fromHeader(env, name) {
  const addr = env.RESEND_FROM_EMAIL || "noreply@aswincloud.com";
  const clean = String(name || "").replace(/[<>",;\r\n]/g, " ").trim().slice(0, 78);
  return clean ? `${clean} <${addr}>` : addr;
}

// `replyTo` added over invoicer's version: quote mails set it to the customer
// so Aswin can just hit reply.
export async function sendEmail(env, { to, subject, html, text, fromName, replyTo, bcc }) {
  const key = env.RESEND_API_KEY;
  if (!key) return { ok: false, error: "RESEND_API_KEY not set" };
  const payload = {
    from: fromHeader(env, fromName || env.APP_NAME),
    to: Array.isArray(to) ? to : [to],
    subject, html, text,
  };
  if (replyTo) payload.reply_to = replyTo;
  // A blind copy to an address already in `to` would deliver the mail twice.
  const lower = new Set(payload.to.map((a) => String(a).trim().toLowerCase()));
  const blind = (Array.isArray(bcc) ? bcc : [bcc])
    .map((a) => String(a || "").trim()).filter((a) => isEmail(a) && !lower.has(a.toLowerCase()));
  if (blind.length) payload.bcc = blind;
  const r = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/json",
      "User-Agent": "3d-prints/1.0 (+cloudflare-worker)",
    },
    body: JSON.stringify(payload),
  });
  if (r.ok) return { ok: true, id: (await r.json().catch(() => ({}))).id };
  return { ok: false, status: r.status, error: await r.text().catch(() => "") };
}

// The owner's own address for blind copies of customer mail: every message a
// customer receives also lands in the owner's inbox, so there is a record of
// exactly what was said. First entry of OWNER_EMAIL, the same fallback as the
// owner alerts. Sign-in codes are deliberately never copied.
export const ownerCopy = (env) =>
  String(env.OWNER_EMAIL || "aswin@aswincloud.com").split(",")[0].trim();

// Same rule as the old /^[^@\s]+@[^@\s]+\.[^@\s]+$/ — one @, no whitespace, a
// dot in the domain with text either side of it — checked without a regex.
// CodeQL flagged that pattern (js/polynomial-redos): `[^@\s]+\.[^@\s]+` can
// split a long run of "!." many ways before failing. This is one linear pass.
export function isEmail(s) {
  const v = String(s || "");
  if (v.length > 320 || /\s/.test(v)) return false;
  const at = v.indexOf("@");
  if (at < 1 || at !== v.lastIndexOf("@")) return false;
  // A dot in the domain with at least one character either side of it.
  return v.slice(at + 2, -1).includes(".");
}

// ── order stages ──────────────────────────────────────────────────
//
// ONE definition of the pipeline, imported by the state machine in admin.js, the
// customer's order list, the dashboard and the chat bot. It used to be that the
// only status a customer saw was the raw database value — the badge in My Orders
// literally rendered the word `shipped` — and every place that wanted to spell a
// status nicely would have needed its own copy of this map.
//
// ORDER MATTERS: this array IS the pipeline, and `stageTimeline()` below relies
// on the sequence to work out what a customer has already passed.
export const ORDER_STAGES = [
  { key: "pending",       label: "Placed",        at: "created_at" },
  { key: "paid",          label: "Confirmed",     at: "paid_at" },
  { key: "in_production", label: "In production", at: "production_at" },
  { key: "ready",         label: "Ready to ship", at: "ready_at" },
  { key: "shipped",       label: "Shipped",       at: "shipped_at" },
  { key: "delivered",     label: "Delivered",     at: "delivered_at" },
];

// Not stages — they end the pipeline rather than advancing it, so an order in one
// of these renders a single badge and no tracker. A half-drawn progress bar with
// a dead end in the middle tells a customer less than the plain word does.
export const TERMINAL_STATUSES = {
  cancelled: "Cancelled",
  refunded: "Refunded",
  failed: "Payment failed",
};

const STAGE_LABEL = Object.fromEntries(ORDER_STAGES.map((s) => [s.key, s.label]));

export const statusLabel = (status) =>
  STAGE_LABEL[status] || TERMINAL_STATUSES[status] || String(status || "");

// What the customer's progress tracker draws.
//
// THE STATUS IS THE AUTHORITY on how far an order has got; the timestamps only
// say WHEN. A stage counts as done when it is at or before the current status,
// or its own timestamp is set, or a later stage has one. Three clauses because
// there are three ways the data arrives incomplete, and all of them are real:
//
//   1. An order that skipped ahead — paid -> shipped in one click, which stays
//      legal so something already on the shelf does not need four clicks.
//   2. Rows that predate these columns: shipped before this feature existed, so
//      they carry a shipped_at and nulls everywhere behind it.
//   3. Rows with a status and NO timestamp at all. Not hypothetical: a seeded row
//      in the dev database (status 'shipped', shipped_at null) drew as "x---*-"
//      — one step done, under a badge reading Shipped. Production has no such row
//      today, but nothing in the schema prevents one, and clause 3 costs nothing.
//
// Returns null for a terminal status, which is the caller's signal to render the
// badge instead.
export function stageTimeline(order) {
  if (order.status in TERMINAL_STATUSES) return null;

  const at = ORDER_STAGES.map((s) => {
    const v = order[s.at];
    return v === null || v === undefined ? null : Number(v);
  });

  const currentIndex = ORDER_STAGES.findIndex((s) => s.key === order.status);

  // Scanned from the end so "some later stage happened" is carried backwards in
  // one pass rather than re-searched per stage.
  let laterHappened = false;
  const done = new Array(ORDER_STAGES.length);
  for (let i = ORDER_STAGES.length - 1; i >= 0; i--) {
    done[i] = (currentIndex >= 0 && i <= currentIndex) || at[i] !== null || laterHappened;
    if (done[i]) laterHappened = true;
  }

  return ORDER_STAGES.map((s, i) => ({
    key: s.key,
    label: s.label,
    // Null where the stage was skipped or predates the column. The client shows
    // the step as reached, without inventing a time it cannot know.
    at: at[i],
    done: done[i],
    current: i === currentIndex,
  }));
}

// ── former price ──────────────────────────────────────────────────
//
// The percentage shown beside a struck-through former price. Both inputs are
// REAL numbers the customer can see — a former price the owner set and today's
// selling price — so this is arithmetic on displayed figures, not a claim.
//
// FLOORS, never rounds: 1499 → 1299 is 13.34%, shown as 13, never 14. A shop
// must not overstate its own discount by a rounding rule.
//
// 0 for anything that is not a genuine reduction — equal, inverted, unpriced,
// missing — and the callers render nothing for 0. main.js is a classic script and
// cannot import this, so it carries a three-line copy; test/pricing-display.mjs
// asserts both use Math.floor.
export const percentOff = (wasPaise, nowPaise) => {
  const was = Number(wasPaise), now = Number(nowPaise);
  if (!Number.isFinite(was) || !Number.isFinite(now) || now <= 0 || was <= now) return 0;
  return Math.floor(((was - now) / was) * 100);
};

// Strip trailing slashes with a loop, not /\/+$/. CodeQL flags that regex as
// polynomial on a string of many slashes (js/polynomial-redos); the inputs here
// are a config URL and a request path, so a loop is a handful of steps.
export function trimSlashes(value) {
  let out = String(value ?? "");
  while (out.endsWith("/")) out = out.slice(0, -1);
  return out;
}

// The courier's own tracking page for an order, or "" when there isn't a
// reliable one. Shared by the shipped email, My Orders and /track.
// Deliberately a small allowlist rather than a guess at a url pattern: a wrong
// link is worse than none, because the customer clicks it, gets an error page,
// and concludes the parcel is lost. Matched loosely so "Blue Dart", "bluedart"
// and "BLUEDART courier" all resolve.
export function trackingUrlFor(courier, tracking) {
  if (!courier || !tracking) return "";
  const key = String(courier).toLowerCase().replace(/[^a-z]/g, "");
  const id = encodeURIComponent(String(tracking).trim());
  if (key.includes("bluedart")) return `https://www.bluedart.com/tracking?trackingNo=${id}`;
  if (key.includes("delhivery")) return `https://www.delhivery.com/track/package/${id}`;
  // dtdc.in/tracking.asp now just redirects to DTDC's homepage, dropping the
  // number. The current page reads the AWB from ?awb=.
  if (key.includes("dtdc")) return `https://www.dtdc.com/track-your-shipment/?awb=${id}`;
  if (key.includes("indiapost") || key.includes("speedpost")) {
    return `https://www.indiapost.gov.in/_layouts/15/DOP.Portal.Tracking/TrackConsignment.aspx`;
  }
  if (key.includes("xpressbees")) return `https://www.xpressbees.com/shipment/tracking?awb=${id}`;
  if (key.includes("ecom")) return `https://ecomexpress.in/tracking/?awb_field=${id}`;
  // The carriers ShipTrack tracks that have no clean public tracking URL of their
  // own. Sent to ShipTrack so the shipped EMAIL's button opens live tracking, the
  // same page the WhatsApp's Track button opens — the two channels should agree.
  if (key.includes("shiprocket")) return `https://shiptrack.aswincloud.com/track/shiprocket/${id}`;
  if (key.includes("stcourier")) return `https://shiptrack.aswincloud.com/track/stcourier/${id}`;
  if (key === "tpc" || key.includes("professional")) return `https://shiptrack.aswincloud.com/track/tpc/${id}`;
  return "";
}
