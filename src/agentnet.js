// The listing agent's token works only from the shop's own network (2026-12-28).
//
// WHY A HOSTNAME AND NOT AN IP. The network is a home connection: the ISP changes
// its address, and an address written down here would lock the agent out on the
// day it changed. The router keeps a dynamic-DNS name pointing at itself, so the
// name is what is configured and the address is looked up when it is needed.
//
// WHERE THE NAME LIVES. In the Worker secret AGENT_ALLOWED_HOST, not in
// wrangler.toml and not in this file: the repo is public, and the name resolves
// to a home address.
//
// WHAT IT IS WORTH. It is a second lock, never the first. agentVerdict() checks
// the token before it calls this, so an address alone opens nothing, and nobody
// without the token can make the Worker do a DNS lookup.
//
// The caller's address comes from CF-Connecting-IP, which Cloudflare sets and a
// client cannot. X-Forwarded-For is never read: anyone can send that.
//
// IPv4 only, because the network has no public IPv6. If it gains one, a caller on
// IPv6 is refused (curl -4 fixes it) rather than let in on a guess.

// How long an answer is reused, and how old it must be before a caller that does
// not match it is worth a second look. The second number is what makes a changed
// address take effect quickly without letting mismatches hammer the resolver.
const REUSE_MS = 60_000;
const RECHECK_MS = 10_000;
// After both resolvers fail, how long before they are asked again.
const RETRY_MS = 5_000;

const HOST_RE = /^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;
const IPV4_RE = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;

// Two independent resolvers, tried in order: one being down must not lock the
// agent out.
const RESOLVERS = ["https://cloudflare-dns.com/dns-query", "https://dns.google/resolve"];

// Values only, never a pending promise: a promise belongs to the request that
// made it and must not be awaited by another.
const cache = new Map();    // host → { ips: [..], at, order }
const failedAt = new Map(); // host → when both resolvers last failed
let lookups = 0;            // the order lookups STARTED in
export const clearNetworkCache = () => { cache.clear(); failedAt.clear(); }; // for the tests

async function lookup(host) {
  for (const base of RESOLVERS) {
    try {
      const r = await fetch(`${base}?name=${encodeURIComponent(host)}&type=A`, {
        headers: { accept: "application/dns-json" },
        signal: AbortSignal.timeout(3000),
      });
      if (!r.ok) throw new Error(`status ${r.status}`);
      const d = await r.json();
      // type 1 is an A record. The answer also carries the CNAMEs followed to
      // reach it, whose data is a name and not an address.
      const ips = (Array.isArray(d?.Answer) ? d.Answer : [])
        .filter((a) => a?.type === 1 && IPV4_RE.test(String(a.data))).map((a) => String(a.data));
      if (d?.Status === 0 && ips.length) return ips;
      throw new Error(`no address (status ${d?.Status})`);
    } catch (e) {
      console.warn("agent network lookup failed:", new URL(base).hostname, e?.message || e);
    }
  }
  return null;
}

/**
 * Is this request from the shop's own network?
 *
 *   "inside"  — yes
 *   "outside" — no
 *   "unknown" — cannot be told: nothing configured, or both resolvers failed
 *
 * Only "inside" may proceed. Unset or unreadable configuration is "unknown", not
 * "inside": the same fail-closed rule AGENT_TOKEN and OWNER_EMAIL follow.
 */
export async function agentNetwork(request, env, clock = Date.now) {
  const host = String(env.AGENT_ALLOWED_HOST || "").trim();
  if (!HOST_RE.test(host)) {
    console.error("AGENT_ALLOWED_HOST is unset or not a hostname — refusing all agent access (fail closed)");
    return "unknown";
  }
  const ip = (request.headers.get("cf-connecting-ip") || "").trim();
  if (!ip) return "outside";

  let known = cache.get(host);
  const age = known ? clock() - known.at : Infinity;
  if (age >= REUSE_MS || (!known.ips.includes(ip) && age >= RECHECK_MS)) {
    // Kept apart from the answer's own age: a failure must never make an old
    // address look fresh.
    if (clock() - (failedAt.get(host) ?? -Infinity) < RETRY_MS) return "unknown";
    const order = ++lookups, at = clock();
    const ips = await lookup(host);
    if (!ips) { failedAt.set(host, clock()); return "unknown"; } // never fall back to an address that may be someone else's by now
    failedAt.delete(host);
    // Two requests can be looking it up at once and finish out of order. The one
    // that started later knows better, so an older answer never replaces it.
    known = cache.get(host);
    if (!known || known.order < order) { known = { ips, at, order }; cache.set(host, known); }
  }
  return known.ips.includes(ip) ? "inside" : "outside";
}
