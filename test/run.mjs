// Offline unit tests for pure Worker logic. No network, no wrangler, no D1.
// Run with `npm test`.
//
// These cover the properties that are painful to verify by clicking:
// HTML escaping in emails, and money formatting.

import { esc, rupees, hmacHex, timingSafeEqualHex, isEmail, sendEmail, ownerCopy } from "../src/lib.js";
import {
  quoteOwnerEmail, quoteCustomerEmail, orderCustomerEmail, orderOwnerEmail,
} from "../src/emails.js";

let pass = 0, fail = 0;
const ok = (name, cond, detail = "") => {
  if (cond) { pass++; console.log(`  ok   ${name}`); }
  else { fail++; console.log(`  FAIL ${name}${detail ? " — " + detail : ""}`); }
};
const section = (s) => console.log(`\n${s}`);

const ENV = {
  APP_NAME: "AswinPrints",
  APP_BASE_URL: "https://3d-prints.aswincloud.com",
  RESEND_FROM_EMAIL: "noreply@aswincloud.com",
};

// ── escaping ──────────────────────────────────────────────────────
section("esc()");
ok("escapes <", esc("<b>") === "&lt;b&gt;");
ok("escapes &", esc("a&b") === "a&amp;b");
ok("escapes quotes", esc(`"'`) === "&quot;&#39;");
ok("null → empty", esc(null) === "");
ok("undefined → empty", esc(undefined) === "");
ok("number survives", esc(42) === "42");
ok("no double-escape of plain text", esc("plain text") === "plain text");

// ── email injection ───────────────────────────────────────────────
// The old send-quote.yml interpolated $NAME/$DESC into HTML via jq/shell with
// no escaping, so a description containing markup was injected verbatim into
// the mail Aswin opened. These assert the Worker port closed that.
section("email HTML injection");

const XSS = `<img src=x onerror="alert(1)">`;
const evil = {
  name: XSS,
  email: "attacker@example.com",
  phone: XSS,
  type: XSS,
  qty: 1,
  desc: `${XSS}</td></tr></table><h1>injected</h1>`,
  file_url: "",
  file_name: "",
};

for (const [label, html] of [
  ["owner mail", quoteOwnerEmail(ENV, evil)],
  ["customer mail", quoteCustomerEmail(ENV, evil)],
]) {
  ok(`${label}: no raw <img`, !html.includes("<img"));
  // The literal text `onerror=` DOES survive — escaped, as inert page text.
  // What matters is that it can't sit inside a tag, so assert on the quote
  // character it would need rather than on the substring.
  ok(`${label}: no unescaped attribute quote after onerror`, !/onerror\s*=\s*"/.test(html));
  ok(`${label}: no injected <h1>injected`, !html.includes("<h1>injected"));
  ok(`${label}: no stray closing tags from payload`, !html.includes("</td></tr></table><h1>"));
  ok(`${label}: payload present but escaped`, html.includes("&lt;img src=x"));
}

// A javascript: file_url must never become an href. validateQuote() strips
// non-https urls, but the template is the last line of defence.
section("file_url handling");
const jsUrl = quoteOwnerEmail(ENV, { ...evil, file_url: "javascript:alert(1)", file_name: "x.stl" });
ok("javascript: not in an href", !/href="javascript:/.test(jsUrl));

// ── money ─────────────────────────────────────────────────────────
section("rupees()");
ok("34900 → ₹349", rupees(34900) === "₹349", rupees(34900));
ok("0 → ₹0", rupees(0) === "₹0", rupees(0));
ok("9900 → ₹99", rupees(9900) === "₹99", rupees(9900));
ok("129900 → ₹1,299 (en-IN grouping)", rupees(129900) === "₹1,299", rupees(129900));
ok("150000 → ₹1,500", rupees(150000) === "₹1,500", rupees(150000));
ok("34950 → ₹349.5", rupees(34950) === "₹349.5", rupees(34950));
ok("1000000 → ₹10,000", rupees(1000000) === "₹10,000", rupees(1000000));

// ── order emails render ───────────────────────────────────────────
section("order emails");
const order = {
  receipt: "AP-1a2b3c4d",
  subtotal_paise: 89800,
  shipping_paise: 9900,
  total_paise: 99700,
  delivery: "ship",
  cust_name: "Test Buyer",
  cust_email: "buyer@example.com",
  cust_phone: "+91 90000 00000",
  addr_line: "12 Main St",
  addr_city: "Pondicherry",
  addr_state: "PY",
  addr_pin: "605001",
  rzp_payment_id: "pay_TEST123",
  notes: "",
};
const items = [
  { name: "Temple design", price_paise: 44900, qty: 2 },
];
const cust = orderCustomerEmail(ENV, order, items);
const own = orderOwnerEmail(ENV, order, items);
ok("customer mail shows receipt", cust.includes("AP-1a2b3c4d"));
ok("customer mail shows line total ₹898", cust.includes("₹898"));
ok("customer mail shows grand total ₹997", cust.includes("₹997"));
ok("customer mail shows shipping ₹99", cust.includes("₹99"));
ok("owner mail shows payment id", own.includes("pay_TEST123"));
ok("owner mail shows phone", own.includes("+91 90000 00000"));
ok("owner mail links dashboard", own.includes("/shop"));

// free shipping renders the "(free)" label
const freeOrder = { ...order, shipping_paise: 0, subtotal_paise: 160000, total_paise: 160000 };
ok("free shipping labelled", orderCustomerEmail(ENV, freeOrder, items).includes("Shipping (free)"));

// Pickup was withdrawn: every order ships, so the confirmation always shows the
// delivery address and there is no collection variant. A legacy row that still
// carries delivery="pickup" must not lose its address from the email.
const legacyPickup = { ...order, delivery: "pickup" };
const legacyHtml = orderCustomerEmail(ENV, legacyPickup, items);
ok("address shown regardless of the stored delivery value", legacyHtml.includes("12 Main St"));
ok("no collection wording", !legacyHtml.includes("Local pickup"));
ok("always labelled Shipping To", legacyHtml.includes("Shipping To"));

// XSS through order fields too
const evilOrder = { ...order, cust_name: XSS, addr_line: XSS };
const evilItems = [{ name: XSS, price_paise: 100, qty: 1 }];
ok("order customer mail escapes", !orderCustomerEmail(ENV, evilOrder, evilItems).includes("<img"));
ok("order owner mail escapes", !orderOwnerEmail(ENV, evilOrder, evilItems).includes("<img"));

// ── HMAC ──────────────────────────────────────────────────────────
// Fixtures generated independently:
//   printf '%s' "<msg>" | openssl dgst -sha256 -hmac "<key>" -hex
section("hmacHex() — fixtures from openssl");
{
  const cases = [
    // [message, secret, expected]
    ["order_ABC123|pay_XYZ789", "testsecret",
     null], // filled below by comparing against openssl at test-authoring time
  ];
  // Self-consistency + known-answer test vector (RFC 4231 test case 2).
  const rfc = await hmacHex("what do ya want for nothing?", "Jefe");
  ok("RFC 4231 case 2 vector",
     rfc === "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843", rfc);

  const a = await hmacHex("order_ABC|pay_XYZ", "secretA");
  const b = await hmacHex("order_ABC|pay_XYZ", "secretA");
  const c = await hmacHex("order_ABC|pay_XYZ", "secretB");
  const d = await hmacHex("order_ABC|pay_XYY", "secretA");
  ok("deterministic", a === b);
  ok("different secret → different digest", a !== c);
  ok("one flipped char → different digest", a !== d);
  ok("64 hex chars", /^[0-9a-f]{64}$/.test(a), a);
}

section("timingSafeEqualHex()");
ok("equal", timingSafeEqualHex("abc123", "abc123"));
ok("differing", !timingSafeEqualHex("abc123", "abc124"));
ok("length mismatch", !timingSafeEqualHex("abc", "abcd"));
ok("empty vs empty is true", timingSafeEqualHex("", ""));
ok("null-safe", !timingSafeEqualHex(null, "abc"));
ok("undefined-safe", !timingSafeEqualHex(undefined, "abc"));

// A signature that differs only in case must NOT pass — Razorpay sends
// lowercase hex and a case-insensitive compare would widen the accepted set.
ok("case-sensitive", !timingSafeEqualHex("ABCDEF", "abcdef"));

// ── webhook raw-body invariant ─────────────────────────────────────
// Guards plan invariant 3: the HMAC must be over the exact received bytes.
// Re-serialising parsed JSON changes them, so verification must fail. If this
// test ever passes with the re-serialised body, the webhook handler is
// verifying something other than what Razorpay signed.
section("raw body vs re-serialised");
{
  const secret = "whsec_test";

  // Compact JSON happens to round-trip byte-identically, which is exactly why
  // a webhook bug here can hide in testing: it works until the sender emits
  // whitespace or a different key order. Real Razorpay payloads are large and
  // pretty-printed. Use a fixture with whitespace, like theirs.
  const raw = '{"event": "order.paid", "payload": {"amount": 99700}}';
  const reser = JSON.stringify(JSON.parse(raw));
  ok("fixture differs after round-trip (whitespace lost)", raw !== reser);

  const sigRaw = await hmacHex(raw, secret);
  const sigReser = await hmacHex(reser, secret);
  ok("re-serialised digest ≠ raw digest", sigRaw !== sigReser);
  ok("raw digest verifies against itself", timingSafeEqualHex(sigRaw, await hmacHex(raw, secret)));
  ok("re-serialised body fails against the raw signature",
     !timingSafeEqualHex(sigRaw, sigReser));

  // Key order is the other way this breaks.
  const reordered = '{"payload": {"amount": 99700}, "event": "order.paid"}';
  ok("reordered keys → different digest", await hmacHex(reordered, secret) !== sigRaw);
}

// ── isEmail ───────────────────────────────────────────────────────
section("isEmail()");
ok("plain", isEmail("a@b.com"));
ok("subdomain", isEmail("a@mail.b.co.in"));
ok("no @", !isEmail("ab.com"));
ok("no dot in domain", !isEmail("a@b"));
ok("space", !isEmail("a b@c.com"));
ok("empty", !isEmail(""));
ok("null", !isEmail(null));


// ── quote reference (gallery / product) ───────────────────────────
// A request about one of the 18 unnamed gallery photos is useless unless the
// owner email says WHICH photo, so the reference has to survive into the mail.
section("quote ref_item");
{
  const withRef = { ...evil, name: "Asker", desc: "Please quote this in blue",
    ref_item: "Gallery: This gallery piece (assets/images/IMG20260413120817.jpg)" };
  const owner = quoteOwnerEmail(ENV, withRef);
  ok("owner mail shows the reference", owner.includes("IMG20260413120817.jpg"));
  ok("owner mail labels it", owner.includes("About"));
  const cust = quoteCustomerEmail(ENV, withRef);
  ok("customer mail echoes it back", cust.includes("IMG20260413120817.jpg"));

  // Absent for an ordinary request — no empty row.
  const plain = quoteOwnerEmail(ENV, { ...evil, ref_item: "" });
  ok("no About row without a reference", !plain.includes(">About<"));

  // It's customer-controlled text, so it must be escaped like everything else.
  const nasty = quoteOwnerEmail(ENV, { ...evil, ref_item: '<img src=x onerror="alert(1)">' });
  ok("reference is escaped", !nasty.includes("<img src=x"));
  ok("no live attribute from the reference", !/onerror\s*=\s*"/.test(nasty));
}

section("sendEmail() bcc — the owner's copy of customer mail");
{
  const sent = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (_u, init) => { sent.push(JSON.parse(init.body)); return new Response('{"id":"m"}'); };
  const env = { RESEND_API_KEY: "k", OWNER_EMAIL: "Owner@Example.com, second@example.com" };
  try {
    ok("ownerCopy takes the first OWNER_EMAIL entry", ownerCopy(env) === "Owner@Example.com");
    ok("ownerCopy falls back to the shop address", ownerCopy({}) === "aswin@aswincloud.com");
    await sendEmail(env, { to: "buyer@example.com", subject: "s", text: "t", bcc: ownerCopy(env) });
    ok("bcc is sent as a list", JSON.stringify(sent[0].bcc) === '["Owner@Example.com"]', JSON.stringify(sent[0].bcc));
    await sendEmail(env, { to: "owner@example.com", subject: "s", text: "t", bcc: ownerCopy(env) });
    ok("no bcc when it is already the recipient (any case)", sent[1].bcc === undefined, JSON.stringify(sent[1].bcc));
    await sendEmail(env, { to: "buyer@example.com", subject: "s", text: "t", bcc: "not an email" });
    ok("a malformed bcc is dropped, the mail still goes", sent[2].bcc === undefined && sent.length === 3);
    await sendEmail(env, { to: "buyer@example.com", subject: "s", text: "t" });
    ok("no bcc unless asked", !("bcc" in sent[3]));
  } finally { globalThis.fetch = real; }
}

section("quote request — the customer's acknowledgement is copied to the owner");
{
  const { default: worker } = await import("../src/index.js");
  const sent = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (_u, init) => { sent.push(JSON.parse(init.body)); return new Response('{"id":"m"}'); };
  const stmt = { bind() { return stmt; }, async run() { return { meta: { changes: 1 } }; } };
  const env = { RESEND_API_KEY: "k", OWNER_EMAIL: "owner@example.com", DB: { prepare: () => stmt } };
  const jobs = [];
  try {
    const res = await worker.fetch(new Request("https://x/api/quote", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Priya", email: "priya@example.com", type: "Figurine", qty: 1,
                             desc: "A small figurine of my dog." }),
    }), env, { waitUntil: (p) => jobs.push(p), passThroughOnException() {} });
    await Promise.all(jobs);
    ok("quote accepted", res.status === 200, String(res.status));
    const ack = sent.find((m) => JSON.stringify(m.to) === '["priya@example.com"]');
    ok("the acknowledgement blind-copies the owner", ack && JSON.stringify(ack.bcc) === '["owner@example.com"]', JSON.stringify(ack?.bcc));
  } finally { globalThis.fetch = real; }
}

// `null`, a number, a string and an array are all valid JSON. Handlers read
// fields off the body, so the router hands them an object whatever arrived.
section("a JSON body that is not an object is a 400, not a 500");
{
  const { default: worker } = await import("../src/index.js");
  const stmt = { bind() { return stmt; }, async run() { return { meta: { changes: 1 } }; }, async first() { return null; } };
  const env = { RESEND_API_KEY: "k", OWNER_EMAIL: "owner@example.com", DB: { prepare: () => stmt } };
  for (const raw of ["null", "7", '"x"', "[1,2]", "not json"]) {
    const res = await worker.fetch(new Request("https://x/api/quote", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: raw,
    }), env, { waitUntil() {}, passThroughOnException() {} });
    ok(`POST /api/quote with body ${raw} → 400`, res.status === 400, String(res.status));
  }
}

// One level down from the block above. Handlers coerce fields with String(v),
// which throws on exactly one thing JSON can express: an object whose own
// "toString" or "valueOf" is not a function. The router strips those two keys as
// it parses, so no handler has to remember a typeof check.
section("a field that cannot be turned into a string never reaches the 500 handler");
{
  const { default: worker } = await import("../src/index.js");
  // One product exists, so the review route gets past its lookup; nothing else does.
  const prepare = (sql) => {
    const stmt = { bind() { return stmt; }, async run() { return { meta: { changes: 1 } }; },
                   async first() { return /FROM products/.test(sql) ? { id: "p1", slug: "bird", name: "Bird" } : null; },
                   async all() { return { results: [] }; } };
    return stmt;
  };
  const env = { RESEND_API_KEY: "k", OWNER_EMAIL: "owner@example.com", SESSION_SECRET: "s".repeat(32),
                RAZORPAY_KEY_ID: "rzp_test", RAZORPAY_KEY_SECRET: "x", DB: { prepare } };
  const bomb = { toString: 1 };
  const deep = { valueOf: null, toString: { toString: 1 } };
  const kc = (fields) => "kc~" + btoa(JSON.stringify(fields)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const errors = [];
  const realError = console.error, realWarn = console.warn, realFetch = globalThis.fetch;
  console.error = (...a) => errors.push(a.join(" "));
  console.warn = () => {};
  globalThis.fetch = async () => new Response('{"id":"m"}');
  try {
    for (const [path, body] of [
      ["/api/quote", { name: bomb, email: "a@example.com", type: "Figurine", qty: 1, desc: "A small figurine of my dog." }],
      ["/api/quote", { name: "Priya", email: "a@example.com", type: deep, qty: 1, desc: [bomb] }],
      ["/api/reviews", { slug: "bird", rating: 5, name: "Priya", body: bomb }],
      ["/api/reviews", { slug: bomb, rating: 5, name: bomb, body: bomb, website: bomb }],
      ["/api/orders/verify", { razorpay_order_id: bomb, razorpay_payment_id: 1, razorpay_signature: 2 }],
      ["/api/orders", { customer: { name: bomb, email: bomb, phone: deep, addr_line: bomb, addr_pin: bomb }, items: [{ product_id: bomb, qty: bomb }] }],
      ["/api/track", { receipt: bomb, contact: deep }],
      ["/api/auth/code", { email: bomb }],
      ["/api/auth/code/verify", { email: "a@example.com", code: bomb }],
      ["/api/coupon/check", { items: [{ product_id: bomb, qty: 1, personalisation: bomb }], code: bomb, email: bomb }],
      ["/api/coupon/check", { items: [{ product_id: kc(["A", "script", "red", bomb]), qty: 1 }] }],
    ]) {
      const res = await worker.fetch(new Request("https://x" + path, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
      }), env, { waitUntil() {}, passThroughOnException() {} });
      // Not "is a 400": a coerced value is just an odd string, and some of these
      // are accepted as one. The claim is narrower — the handler ran to completion.
      ok(`POST ${path} ${JSON.stringify(body).slice(0, 48)}… → ${res.status}`, res.status < 500, String(res.status));
    }
  } finally { console.error = realError; console.warn = realWarn; globalThis.fetch = realFetch; }
  ok("none of them reached the router's catch-all", !errors.some((e) => e.startsWith("api error")), errors.find((e) => e.startsWith("api error")) || "");
}

// Nothing used to bound a JSON body: the platform takes 100 MB and the router
// held all of it in memory to parse it, on routes anyone can call.
section("an oversized request body is a 413, and is not read to the end");
{
  const { default: worker } = await import("../src/index.js");
  const binds = [];
  const stmt = { bind(...a) { binds.push(a); return stmt; }, async run() { return { meta: { changes: 1 } }; },
                 async first() { return null; }, async all() { return { results: [] }; } };
  const env = { RESEND_API_KEY: "k", OWNER_EMAIL: "owner@example.com", DB: { prepare: () => stmt } };
  const ctx = { waitUntil() {}, passThroughOnException() {} };
  const realFetch = globalThis.fetch, realWarn = console.warn, realError = console.error;
  globalThis.fetch = async () => new Response('{"id":"m"}');
  console.warn = () => {}; console.error = () => {};
  const KB = 1024, MB = 1024 * 1024;
  const post = (path, body, headers = {}) => worker.fetch(new Request("https://x" + path, {
    method: "POST", headers: { "Content-Type": "application/json", ...headers }, body, duplex: "half",
  }), env, ctx);
  const quote = (extra) => JSON.stringify({ name: "Priya", email: "priya@example.com", type: "Figurine", qty: 1,
                                            desc: "A small figurine of my dog.", ...extra });
  // A body with no Content-Length, delivered in pieces; counts what was pulled.
  const streamed = (bytes, chunk = 16 * KB) => {
    const state = { pulled: 0 };
    let at = 0;
    state.body = new ReadableStream({
      pull(c) {
        if (at >= bytes.byteLength) { c.close(); return; }
        const piece = bytes.subarray(at, at + chunk);
        at += piece.byteLength; state.pulled += piece.byteLength;
        c.enqueue(piece);
      },
    });
    return state;
  };
  const enc = (s) => new TextEncoder().encode(s);
  try {
    let res = await post("/api/quote", quote({ pad: "x".repeat(300 * KB) }));
    ok("a 300 KB public body is refused", res.status === 413, String(res.status));
    ok("…with a JSON error", typeof (await res.json()).error === "string");

    res = await post("/api/quote", quote({ pad: "x".repeat(200 * KB) }));
    ok("a 200 KB public body is still accepted", res.status === 200, String(res.status));

    // The declared length is checked first, but it is only a promise.
    const big = streamed(enc(quote({ pad: "x".repeat(8 * MB) })));
    res = await post("/api/quote", big.body);
    ok("a chunked body with no Content-Length is refused too", res.status === 413, String(res.status));
    ok("…after reading little more than the limit, not all 8 MB", big.pulled < 512 * KB, String(big.pulled));

    // A multi-byte character split across two chunks must survive the reassembly.
    binds.length = 0;
    res = await post("/api/quote", streamed(enc(quote({ name: "பிரியா ✨ Priya" })), 7).body);
    ok("a small streamed body is accepted", res.status === 200, String(res.status));
    ok("…and its text is intact across chunk boundaries", binds.some((a) => a.includes("பிரியா ✨ Priya")));

    res = await post("/api/quote", "");
    ok("an empty body is a 400, as before", res.status === 400, String(res.status));

    res = await post("/api/admin/products", JSON.stringify({ pad: "x".repeat(1 * MB) }));
    ok("the dashboard's routes take a larger body (1 MB reaches the auth gate)", res.status === 401, String(res.status));
    res = await post("/api/admin/products", JSON.stringify({ pad: "x".repeat(5 * MB) }));
    ok("…but not an unbounded one", res.status === 413, String(res.status));

    res = await post("/api/webhook/razorpay", "x".repeat(500 * KB), { "x-razorpay-signature": "0" });
    ok("a large webhook still reaches its handler", res.status === 503, String(res.status));
    res = await post("/api/webhook/razorpay", "x".repeat(2 * MB), { "x-razorpay-signature": "0" });
    ok("a 2 MB unsigned webhook is refused before it is hashed", res.status === 413, String(res.status));
    res = await post("/api/webhook/razorpay", "{}", { "x-razorpay-signature": "0", "content-length": String(50 * MB) });
    ok("…and on its declared length alone", res.status === 413, String(res.status));

    // The router reads a signed body itself to count it, then hands it on. The
    // handler must still see exactly the bytes that were signed — non-ASCII
    // included, and whether or not they arrived in one piece.
    const { hmacHex } = await import("../src/lib.js");
    const hook = { ...env, RAZORPAY_WEBHOOK_SECRET: "whsec_test" };
    const payload = JSON.stringify({ event: "payment.captured", note: "பிரியா ✨", pad: "y".repeat(40 * KB) });
    const sig = await hmacHex(payload, hook.RAZORPAY_WEBHOOK_SECRET);
    for (const [label, body] of [["in one piece", payload], ["streamed in 7-byte chunks", streamed(enc(payload), 7).body]]) {
      const r = await worker.fetch(new Request("https://x/api/webhook/razorpay", {
        method: "POST", headers: { "x-razorpay-signature": sig, "x-razorpay-event-id": "evt_" + label.length },
        body, duplex: "half",
      }), hook, ctx);
      ok(`a correctly signed webhook still verifies, ${label}`, r.status === 200 && (await r.json()).ok === true, String(r.status));
    }
    const forged = await post("/api/webhook/razorpay", payload + " ", { "x-razorpay-signature": sig });
    ok("…and one byte different still does not", (await worker.fetch(new Request("https://x/api/webhook/razorpay", {
      method: "POST", headers: { "x-razorpay-signature": sig }, body: payload + " ",
    }), hook, ctx)).status === 400 && forged.status === 503);

    res = await post("/api/quote/upload", "x".repeat(1 * MB), { "x-file-name": "part.stl" });
    ok("file uploads keep their own limit (1 MB is not a 413)", res.status === 503, String(res.status));
  } finally { globalThis.fetch = realFetch; console.warn = realWarn; console.error = realError; }
}

// ── summary ───────────────────────────────────────────────────────
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
