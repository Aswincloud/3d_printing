// Cross-site writes to /api/ are refused.
//
// The session cookies are SameSite=Lax. That keeps another SITE from sending them
// on a POST, but every *.aswincloud.com host is the same site as this one, so the
// cookie cannot tell this site's own pages from a sibling subdomain's. The Origin
// check in src/security.js can, and these tests pin both halves of it: what is
// refused, and (just as important for a shop) what must never be.
import { readFileSync } from "node:fs";
import { crossSiteWrite } from "../src/security.js";

let pass = 0, fail = 0;
const ok = (name, cond, detail = "") => {
  if (cond) { pass++; console.log(`  ok   ${name}`); }
  else { fail++; console.log(`  FAIL ${name}${detail ? " — " + detail : ""}`); }
};
const section = (s) => console.log(`\n${s}`);

const SITE = "https://3d-prints.aswincloud.com";
const ENV = { APP_BASE_URL: SITE };
const quiet = async (fn) => {
  const warn = console.warn; console.warn = () => {};
  try { return await fn(); } finally { console.warn = warn; }
};
const check = (path, { method = "POST", headers = {}, base = SITE, env = ENV } = {}) => {
  const request = new Request(base + path, { method, headers });
  return quiet(() => crossSiteWrite(request, env, new URL(request.url)));
};
const refused = async (...a) => (await check(...a))?.status === 403;
const allowed = async (...a) => (await check(...a)) === null;

section("a write from another origin is refused");
for (const [label, origin] of [
  ["an unrelated site", "https://evil.example"],
  ["a sibling subdomain (same-site, so the Lax cookie is sent)", "https://support.aswincloud.com"],
  ["the parent domain", "https://aswincloud.com"],
  ["this host over http", "http://3d-prints.aswincloud.com"],
  ["this host on another port", "https://3d-prints.aswincloud.com:8443"],
  ["a look-alike that starts with this host", "https://3d-prints.aswincloud.com.evil.example"],
  ["a look-alike that ends with this host", "https://evil-3d-prints.aswincloud.com"],
  ["a sandboxed frame (Origin: null)", "null"],
  ["something that is not an origin at all", "javascript:alert(1)"],
]) {
  ok(label, await refused("/api/admin/orders/x/refund", { headers: { origin } }));
}
for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
  ok(`${method} is covered`, await refused("/api/me/cart", { method, headers: { origin: "https://evil.example" } }));
}
ok("no Origin, but the browser says cross-site", await refused("/api/me", { method: "PATCH", headers: { "sec-fetch-site": "cross-site" } }));
ok("no Origin, but the browser says same-site", await refused("/api/me", { method: "PATCH", headers: { "sec-fetch-site": "same-site" } }));
{
  const res = await check("/api/orders", { headers: { origin: "https://evil.example" } });
  ok("the refusal is JSON with an error the page can show", typeof (await res.json()).error === "string");
}

section("the site's own pages are not refused");
ok("same origin", await allowed("/api/orders", { headers: { origin: SITE } }));
ok("same origin, with Sec-Fetch-Site too", await allowed("/api/orders", { headers: { origin: SITE, "sec-fetch-site": "same-origin" } }));
ok("no Origin, browser says same-origin", await allowed("/api/orders", { headers: { "sec-fetch-site": "same-origin" } }));
ok("no Origin, typed/bookmarked (none)", await allowed("/api/orders", { headers: { "sec-fetch-site": "none" } }));
ok("wrangler dev: the page's origin is the request's own",
  await allowed("/api/orders", { base: "http://localhost:8787", headers: { origin: "http://localhost:8787" } }));
ok("a workers.dev preview: likewise, whatever APP_BASE_URL says",
  await allowed("/api/orders", { base: "https://preview.example.workers.dev", headers: { origin: "https://preview.example.workers.dev" } }));
ok("APP_BASE_URL's origin is accepted even when the request URL differs",
  await allowed("/api/orders", { base: "https://internal.example", headers: { origin: SITE } }));
ok("APP_BASE_URL with a trailing slash or path still matches",
  await allowed("/api/orders", { base: "https://internal.example", env: { APP_BASE_URL: SITE + "/shop/" }, headers: { origin: SITE } }));
ok("APP_BASE_URL unset: same origin still works", await allowed("/api/orders", { env: {}, headers: { origin: SITE } }));
ok("APP_BASE_URL unset: a foreign origin is still refused",
  await refused("/api/orders", { env: {}, headers: { origin: "https://evil.example" } }));

section("reads are never refused");
for (const method of ["GET", "HEAD", "OPTIONS"]) {
  ok(`${method} from anywhere`, await allowed("/api/products", { method, headers: { origin: "https://evil.example", "sec-fetch-site": "cross-site" } }));
}

section("clients that are not browsers are not refused");
ok("no Origin and no Sec-Fetch-Site (curl, the listing agent)", await allowed("/api/admin/products/batch"));
// These verify an HMAC over the body and never read a cookie. A 403 here would be
// a lost payment notification, so they are exempt whatever headers arrive.
for (const path of ["/api/webhook/razorpay", "/api/webhook/whatsapp", "/api/chat/coupon", "/api/chat/orders", "/api/sync/shipment"]) {
  ok(`${path} is exempt`, await allowed(path, { headers: { origin: "https://evil.example", "sec-fetch-site": "cross-site" } }));
}
ok("the exemption is a path prefix, not a substring",
  await refused("/api/admin/webhook/", { headers: { origin: "https://evil.example" } }));

section("wiring — the check runs for every /api/ request, before any handler");
{
  const { default: worker } = await import("../src/index.js");
  let touched = 0;
  const stmt = { bind() { return stmt; }, async run() { touched++; return { meta: { changes: 1 } }; },
                 async first() { touched++; return null; }, async all() { touched++; return { results: [] }; } };
  const env = { ...ENV, DB: { prepare: () => stmt } };
  const ctx = { waitUntil() {}, passThroughOnException() {} };
  const send = (origin) => quiet(() => worker.fetch(new Request(SITE + "/api/track", {
    method: "POST", headers: { "Content-Type": "application/json", ...(origin ? { origin } : {}) },
    body: JSON.stringify({ receipt: "AP-1a2b3c4d", contact: "priya@example.com" }),
  }), env, ctx));

  const res = await send("https://support.aswincloud.com");
  ok("a cross-origin POST is answered 403", res.status === 403, String(res.status));
  ok("…without the handler or the database being reached", touched === 0, String(touched));
  ok("…and still carries the security headers", res.headers.get("x-content-type-options") === "nosniff");
  ok("…and is not cacheable", !/public/.test(res.headers.get("cache-control") || ""));

  const own = await send(SITE);
  ok("the same POST from the site itself reaches the handler", own.status === 404 && touched > 0, `${own.status} ${touched}`);

  const idx = readFileSync(new URL("../src/index.js", import.meta.url), "utf8");
  const guard = idx.indexOf("crossSiteWrite(request, env, url)");
  ok("the guard sits before the rate limiter and the router",
    guard > 0 && guard < idx.indexOf("await rateLimit(request, env, url)") && guard < idx.indexOf("await api(request, env, url, ctx)"));
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
