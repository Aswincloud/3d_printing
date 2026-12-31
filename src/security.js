// Response security headers and request rate limiting.
//
// Both were flagged as gaps in the pre-launch audit: the site had no CSP, no
// X-Frame-Options and no HSTS, and nothing but the OTP email throttle limited
// request rates (30 concurrent POSTs to /api/orders returned zero 429s).

import { json } from "./lib.js";

// ── Content-Security-Policy ───────────────────────────────────────
//
// The allowlist below is OBSERVED, not guessed. A CSP that blocks checkout is
// worse than no CSP, so the domains were collected by opening real Razorpay
// Standard Checkout in a browser and recording every origin it contacted:
//
//   checkout.razorpay.com              checkout.js, injected by main.js at checkout
//   api.razorpay.com                   the checkout iframe + its XHR
//   cdn.razorpay.com                   secondary bundles
//   checkout-static-next.razorpay.com  css, fonts, chunks
//   lumberjack.razorpay.com            their telemetry beacon (ping + xhr)
//   browser.sentry-cdn.com             Razorpay loads Sentry inside checkout
//
// The last two would never have been in a hand-written policy — omitting
// lumberjack breaks nothing visible, but omitting sentry-cdn logs console errors
// on every checkout, and both would show up as CSP violations in the customer's
// console. Re-run the discovery script if Razorpay changes their bundle.
const RAZORPAY = [
  "https://checkout.razorpay.com",
  "https://api.razorpay.com",
  "https://cdn.razorpay.com",
  "https://checkout-static-next.razorpay.com",
  "https://lumberjack.razorpay.com",
  "https://browser.sentry-cdn.com",
];

// Cloudflare injects its Web Analytics beacon into the HTML AFTER the Worker
// responds, so it appears in production but never in `wrangler dev` — the first
// deploy of this CSP blocked it, and local testing could not have caught that.
// Nothing customer-facing broke, but every visitor got a console violation and
// the analytics stopped reporting.
//
// Allowed rather than dropped, on the assumption the analytics are wanted. The
// alternative is turning Web Analytics off in the Cloudflare dashboard and
// removing this line — a smaller CSP is genuinely better, so that is the right
// move if the numbers are not being used.
const CF_ANALYTICS = "https://static.cloudflareinsights.com";

// Self-hosted Chatwoot, same instance the portfolio at aswincloud.com uses.
//
// Measured, not guessed — the same method the Razorpay list came from. Loading
// the SDK on a bare page with no CSP and recording every request showed it needs
// this origin for FIVE resource types (script, frame, stylesheet, xhr, image),
// plus a WebSocket that Playwright does not report as a request at all:
//
//   wss://support.aswincloud.com/cable   ← ActionCable, carries live messages
//
// connect-src governs WebSockets too, and `https://…` does NOT cover `wss://…`,
// so the socket origin is listed separately. Miss it and the widget opens,
// renders, and silently never delivers a message — the worst kind of broken,
// because it looks like it is working.
const CHATWOOT = "https://support.aswincloud.com";
const CHATWOOT_WS = "wss://support.aswincloud.com";

const CSP = [
  "default-src 'self'",

  // No 'unsafe-inline' here: there are zero inline <script> blocks in the
  // markup (verified), so script-src can stay strict. This is the directive
  // that actually stops an injected <script> from running, and weakening it
  // for convenience would forfeit most of the CSP's value.
  `script-src 'self' ${CF_ANALYTICS} ${CHATWOOT} ${RAZORPAY.join(" ")}`,

  // 'unsafe-inline' IS needed for styles: index.html carries 18 inline style=
  // attributes, and Razorpay's checkout injects its own. Inline style is a far
  // weaker vector than inline script — it cannot execute JS in any browser we
  // target — so this is an accepted trade rather than an oversight. Removing it
  // would mean rewriting those attributes into classes first.
  `style-src 'self' 'unsafe-inline' https://fonts.googleapis.com https://checkout-static-next.razorpay.com ${CHATWOOT}`,

  "font-src 'self' https://fonts.gstatic.com https://checkout-static-next.razorpay.com",

  // data: for the inline SVG/PNG data URIs in the markup; blob: for the image
  // previews the quote uploader generates client-side.
  `img-src 'self' data: blob: https://*.razorpay.com ${CHATWOOT}`,

  // cloudflareinsights also POSTs its collected metrics back, so allowing only
  // the script would still leave a violation on every page view.
  // Quote-form files go to our own /api/quote/upload ('self'); they used to go
  // to litterbox.catbox.moe from the browser.
  `connect-src 'self' ${CF_ANALYTICS} ${CHATWOOT} ${CHATWOOT_WS} ${RAZORPAY.join(" ")}`,

  // Razorpay Standard Checkout renders as an iframe from api.razorpay.com.
  `frame-src 'self' https://api.razorpay.com https://checkout.razorpay.com ${CHATWOOT}`,

  // Clickjacking: nobody may frame US. This is the header-equivalent of
  // X-Frame-Options: DENY, and is the directive modern browsers actually honour.
  "frame-ancestors 'none'",

  "base-uri 'self'",
  "object-src 'none'",

  // form-action is deliberately NOT locked to 'self'. Netbanking and some UPI
  // flows POST the customer to their own bank's domain, and that set is large,
  // regional, and changes without notice — enumerating it would eventually break
  // a payment method silently, for one customer, with no error we would see. The
  // risk this directive mitigates (an injected form exfiltrating to an attacker)
  // is already covered by script-src, since injecting that form needs script
  // execution first. Named here so the omission reads as a decision.
  //
  // "form-action 'self'",

  "upgrade-insecure-requests",
].join("; ");

// Applied to every response, HTML and JSON alike. An attacker who can make the
// browser treat a JSON response as HTML gets XSS, so the JSON routes need
// nosniff just as much as the pages do.
const HEADERS = {
  "content-security-policy": CSP,

  // Belt-and-braces with frame-ancestors above: still honoured by older
  // browsers that ignore CSP Level 2.
  "x-frame-options": "DENY",

  "x-content-type-options": "nosniff",

  // Don't leak the full URL (which can carry a receipt id) to third parties.
  "referrer-policy": "strict-origin-when-cross-origin",

  // Two years, subdomains included. Safe here because the apex and every
  // subdomain in use are already HTTPS-only behind Cloudflare — but note this is
  // hard to walk back: browsers cache it for the full max-age, so any future
  // http-only subdomain would become unreachable until it expires.
  "strict-transport-security": "max-age=63072000; includeSubDomains",

  // Deny hardware the site never uses.
  "permissions-policy": "geolocation=(), microphone=(), camera=(), payment=()",

  // Legacy header, no effect in current Chrome/Firefox, and actively harmful in
  // old IE where its filter could be abused. Deliberately NOT set.
  // "x-xss-protection": "1; mode=block",
};

// Rebuilds the response because Response.headers is immutable for responses
// returned from the assets binding.
export function withSecurityHeaders(response) {
  const h = new Headers(response.headers);
  // A page carrying a private token in its URL (/thank-you, /track?t=, /o/, /back/)
  // sets referrer-policy: no-referrer. That is stricter than the site default, so
  // it is kept; nothing else may be weakened, and every other header is forced.
  const strict = h.get("referrer-policy") === "no-referrer";
  for (const [k, v] of Object.entries(HEADERS)) h.set(k, v);
  if (strict) h.set("referrer-policy", "no-referrer");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers: h,
  });
}

// ── Cross-site writes ─────────────────────────────────────────────
//
// The session cookies are SameSite=Lax, which stops another SITE from sending
// them on a POST. It does not stop another ORIGIN on the same site: to a browser,
// every *.aswincloud.com host is "same-site" with this one, so the cookie alone
// does not tell a request made by this site's own pages from one made by a page
// on a sibling subdomain. This check does.
//
// So a write to /api/ is refused when the browser says it came from somewhere
// else. Browsers attach Origin to every cross-origin request and to every
// same-origin POST/PUT/PATCH/DELETE, and a page cannot forge or remove it.
//
// A request with NO Origin is let through, on purpose: that is curl, the listing
// agent, Razorpay, the chat bot. None of them is a browser carrying somebody's
// cookies, and each is authenticated by a signature or bearer token instead.
// Sec-Fetch-Site covers the browser that omits Origin anyway.
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

// Server-to-server routes. Each verifies an HMAC over the body and ignores
// cookies entirely, so there is no ambient authority here for a forged request
// to borrow. Exempt so that no header a provider might one day send can turn a
// payment webhook into a 403.
const SIGNED_PREFIXES = ["/api/webhook/", "/api/chat/", "/api/sync/"];

function originOf(value) {
  try {
    return new URL(String(value)).origin;
  } catch {
    return "";
  }
}

export function crossSiteWrite(request, env, url) {
  if (SAFE_METHODS.has(request.method)) return null;
  const p = url.pathname;
  if (SIGNED_PREFIXES.some((prefix) => p.startsWith(prefix))) return null;

  const origin = request.headers.get("origin");
  let foreign;
  if (origin) {
    // Exact comparison of serialised origins: scheme, host and port all have to
    // match. Never a prefix or suffix test, which a look-alike hostname would
    // pass. "null" (a sandboxed frame) matches nothing.
    const own = new Set([url.origin, originOf(env.APP_BASE_URL)]);
    foreign = !own.has(origin);
  } else {
    const site = request.headers.get("sec-fetch-site");
    foreign = site === "cross-site" || site === "same-site";
  }
  if (!foreign) return null;

  console.warn("cross-site write refused:", request.method, p);
  return json({ error: "This request came from another site and was refused." }, 403);
}

// ── Rate limiting ─────────────────────────────────────────────────
//
// Uses Cloudflare's native Rate Limiting binding (configured in wrangler.toml),
// which counts at the edge rather than in D1. The existing OTP throttle stays as
// it is: it limits EMAILS SENT per address over an hour, which is a different
// control from requests-per-IP over a minute, and it must keep working even if
// an attacker rotates IPs.
//
// Keyed on the client IP from CF-Connecting-IP. That header is set by Cloudflare
// and cannot be spoofed by the client — an X-Forwarded-For here would be
// attacker-controlled and therefore useless as a rate-limit key.
function clientKey(request, scope) {
  const ip = request.headers.get("cf-connecting-ip")
    || request.headers.get("x-real-ip")
    || "unknown";
  return `${scope}:${ip}`;
}

// Which limiter guards which routes. Ordered most-specific first.
//
// Writes that cost money or send email are limited hardest; reads are limited
// loosely so ordinary browsing never trips. GET /api/products is deliberately
// absent — it is cached by Cloudflare and cheap, and limiting it would throttle
// a legitimate visitor loading the catalogue.
const RULES = [
  // Each call creates a Razorpay order server-side, so this is the one that
  // costs something to abuse.
  { test: (p, m) => p === "/api/orders" && m === "POST", limiter: "RL_ORDER" },
  // Sends email.
  { test: (p, m) => p === "/api/quote" && m === "POST", limiter: "RL_QUOTE" },
  // Writes up to 100 MB into R2 per call. Same budget as the form it belongs to.
  { test: (p, m) => p === "/api/quote/upload" && m === "POST", limiter: "RL_QUOTE" },
  // A public form that publishes at once and emails the owner, like the quote
  // form — so it shares that budget. The five-an-hour cap in reviews.js is a
  // count read BEFORE the insert: a burst of simultaneous posts all read the
  // same count and all passed. This is counted at the edge, before any of them
  // reaches D1, so a burst is bounded by it.
  { test: (p, m) => p === "/api/reviews" && m === "POST", limiter: "RL_QUOTE" },
  // Unauthenticated and sends email. The per-email cap in customers.js already
  // bounds damage to one mailbox; this bounds how fast one IP can spray many.
  { test: (p) => p.startsWith("/api/auth/code"), limiter: "RL_AUTH" },
  // Guessing a 6-digit code. The per-code attempt cap (OTP_MAX_ATTEMPTS) is the
  // real defence; this stops an attacker cycling fresh codes quickly.
  { test: (p) => p === "/api/auth/code/verify", limiter: "RL_AUTH" },
  // Unauthenticated, and it answers "is this a real coupon?" — which makes it an
  // enumeration oracle. Cheap to call, so nothing else bounds it. The error
  // messages are already written so unknown and deactivated codes are
  // indistinguishable; this bounds how fast someone can guess regardless.
  { test: (p, m) => p === "/api/coupon/check" && m === "POST", limiter: "RL_COUPON" },
  // Mints a real discount code. Note what this limiter is and is not: every
  // legitimate call comes from the ONE bot container, so per-IP counting does not
  // separate visitors and is nearly useless as a business control. The real
  // per-visitor limit lives in issueChatCoupon() (one live code per Chatwoot
  // contact) with an hourly global cap behind it.
  //
  // This exists for the case where CHAT_BOT_SECRET leaks: it bounds how fast a
  // single attacker IP can drain the hourly cap. Set high enough that the bot's
  // own bursts never trip it.
  { test: (p, m) => p === "/api/chat/coupon" && m === "POST", limiter: "RL_CHATCOUPON" },
  // Reads customer order history and hits D1 on every call. Unauthenticated by
  // cookie — it carries a signature instead — so a stolen bot secret should be
  // bounded in how fast it can be used, not just in what it can reach.
  { test: (p, m) => p === "/api/chat/orders" && m === "POST", limiter: "RL_CHATCOUPON" },
  // Shopper activity: public and insert-only. Bounds how fast one client can
  // fill the table; a real visitor sends a few events a minute at most.
  { test: (p, m) => p === "/api/activity" && m === "POST", limiter: "RL_ACTIVITY" },
  // Order lookup needs a receipt AND the matching email or phone; this bounds how
  // fast one IP can guess either. 10/min is plenty for a person retyping.
  { test: (p, m) => p === "/api/track" && m === "POST", limiter: "RL_TRACK" },
  // Receipt page lookup. The receipt is only 8 hex characters, so cap how fast
  // one address can walk the space.
  { test: (p, m) => m === "GET" && p.startsWith("/api/orders/AP-"), limiter: "RL_RECEIPT" },
];

export async function rateLimit(request, env, url) {
  const p = url.pathname;
  const m = request.method;

  const rule = RULES.find((r) => r.test(p, m));
  if (!rule) return null;

  const limiter = env[rule.limiter];
  // Fail OPEN, deliberately. If the binding is missing — a local `wrangler dev`
  // without it, or a partial deploy — the choice is between refusing all orders
  // and accepting unlimited ones. For a shop, silently rejecting real customers
  // is the worse failure, and the other controls (price from D1, webhook
  // signature, auth gates) do not depend on this one. Logged so it is visible.
  if (!limiter?.limit) {
    console.warn("rate limit binding missing:", rule.limiter);
    return null;
  }

  const { success } = await limiter.limit({ key: clientKey(request, rule.limiter) });
  if (success) return null;

  return json(
    { error: "Too many requests. Please wait a moment and try again." },
    429,
    { "retry-after": "60" },
  );
}
