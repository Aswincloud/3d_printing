// The listing agent's token works only from the shop's own network.
//
// Written from the side of somebody holding a stolen token: everything they can
// try from another address must get nothing. The last section goes through the
// real Worker, because a gate that is right in isolation and not wired in is no
// gate at all.
//
//   node test/agentnet.mjs
import { agentNetwork, clearNetworkCache } from "../src/agentnet.js";
import { agentVerdict } from "../src/agent.js";
import worker from "../src/index.js";
import { readFileSync } from "node:fs";
import { execSync } from "node:child_process";

let pass = 0, fail = 0;
const ok = (name, cond, detail = "") => {
  if (cond) { pass++; console.log(`  ok   ${name}`); }
  else { fail++; console.log(`  FAIL ${name}${detail ? " — " + detail : ""}`); }
};
console.warn = () => {}; console.error = () => {};

const TOKEN = "t".repeat(48), HOST = "home.example.test";
const HOME = "203.0.113.7", MOVED = "203.0.113.99", THIEF = "198.51.100.20";
const env = { AGENT_TOKEN: TOKEN, AGENT_ALLOWED_HOST: HOST };
const req = (ip, headers = {}) => new Request("https://x/", { headers: { ...(ip ? { "cf-connecting-ip": ip } : {}), ...headers } });

// A stand-in resolver. `answers` maps a resolver's hostname to a Response maker.
let asked = [];
const A = (...ips) => () => Response.json({ Status: 0, Answer: [
  { type: 5, data: "router.example.test." }, ...ips.map((data) => ({ type: 1, data }))] });
function dns(cf, google = cf) {
  asked = []; clearNetworkCache();
  globalThis.fetch = async (u) => {
    const url = new URL(String(u)); asked.push(url);
    return (url.hostname === "cloudflare-dns.com" ? cf : google)();
  };
}
const down = () => { throw new Error("connection refused"); };

console.log("\nwho is inside");
dns(A(HOME));
ok("the shop's own address → inside", await agentNetwork(req(HOME), env) === "inside");
ok("…looked up by the configured name, as an A record",
   asked[0].searchParams.get("name") === HOST && asked[0].searchParams.get("type") === "A");
ok("any other address → outside", await agentNetwork(req(THIEF), env) === "outside");
ok("no address at all → outside", await agentNetwork(req(null), env) === "outside");
ok("a forged X-Forwarded-For changes nothing",
   await agentNetwork(req(THIEF, { "x-forwarded-for": HOME, "x-real-ip": HOME }), env) === "outside");
ok("an address that merely starts the same → outside", await agentNetwork(req(HOME + "0"), env) === "outside");
ok("the CNAME's name is not taken for an address", await agentNetwork(req("router.example.test."), env) === "outside");

console.log("\nfail closed");
dns(A(HOME));
for (const [label, v] of [["unset", undefined], ["empty", ""], ["an IP address", HOME], ["a URL", "https://home.example.test/"], ["not a name", "&&"]])
  ok(`AGENT_ALLOWED_HOST ${label} → unknown`, await agentNetwork(req(HOME), { ...env, AGENT_ALLOWED_HOST: v }) === "unknown");
ok("…without a lookup", asked.length === 0);
dns(down); ok("both resolvers down → unknown", await agentNetwork(req(HOME), env) === "unknown");
dns(() => Response.json({ Status: 3 })); ok("the name does not exist → unknown", await agentNetwork(req(HOME), env) === "unknown");
dns(() => new Response("<html>", { status: 200 })); ok("a reply that is not JSON → unknown", await agentNetwork(req(HOME), env) === "unknown");
dns(down, A(HOME)); ok("one resolver down → the other answers", await agentNetwork(req(HOME), env) === "inside" && asked.length === 2);

console.log("\nthe address changes");
{
  let t = 1_000_000; const clock = () => t;
  dns(A(HOME)); await agentNetwork(req(HOME), env, clock);
  await agentNetwork(req(HOME), env, clock);
  ok("an answer is reused, not asked for on every call", asked.length === 1);
  const before = asked.length;
  for (let i = 0; i < 20; i++) await agentNetwork(req(THIEF), env, clock);
  ok("a burst of mismatches does not hammer the resolver", asked.length === before);
  globalThis.fetch = async (u) => { asked.push(u); return A(MOVED)(); };
  t += 11_000;
  ok("a new address is picked up within seconds", await agentNetwork(req(MOVED), env, clock) === "inside");
  ok("…and the old one stops working", await agentNetwork(req(HOME), env, clock) === "outside");
  globalThis.fetch = down; t += 61_000;
  ok("a stale answer is never used once it has expired", await agentNetwork(req(MOVED), env, clock) === "unknown");
}

console.log("\nfailures and races");
{
  let t = 5_000_000; const clock = () => t;
  dns(down);
  for (let i = 0; i < 20; i++) await agentNetwork(req(HOME), env, clock);
  ok("while DNS is down, calls do not hammer the resolvers", asked.length === 2, String(asked.length));
  ok("…and stay refused", await agentNetwork(req(HOME), env, clock) === "unknown");
  globalThis.fetch = async () => A(HOME)(); t += 5_001;
  ok("it recovers by itself once DNS is back", await agentNetwork(req(HOME), env, clock) === "inside");

  // Two lookups at once: the first started is slow and carries the OLD address.
  clearNetworkCache();
  let release; const slow = new Promise((r) => { release = r; }); let n = 0;
  globalThis.fetch = async () => { if (n++ === 0) { await slow; return A(HOME)(); } return A(MOVED)(); };
  const first = agentNetwork(req(HOME), env, clock);
  const second = await agentNetwork(req(MOVED), env, clock);
  release();
  ok("the newer answer is used", second === "inside");
  ok("an older lookup finishing late does not let the old address in", await first === "outside");
  ok("…or replace the newer answer", await agentNetwork(req(MOVED), env, clock) === "inside" && await agentNetwork(req(HOME), env, clock) === "outside");
}

console.log("\nit is the second lock, not the first");
const bearer = (tok, ip) => req(ip, { authorization: `Bearer ${tok}` });
const LIST = ["GET", "/api/admin/products/unlisted"];
dns(A(HOME));
ok("right token, right network → agent", await agentVerdict(bearer(TOKEN, HOME), env, ...LIST) === "agent");
ok("right token, elsewhere → offsite", await agentVerdict(bearer(TOKEN, THIEF), env, ...LIST) === "offsite");
dns(A(HOME));
ok("wrong token, right network → anonymous", await agentVerdict(bearer("w".repeat(48), HOME), env, ...LIST) === "anonymous");
ok("no token, right network → anonymous", await agentVerdict(req(HOME), env, ...LIST) === "anonymous");
ok("right token and network, forbidden route → forbidden", await agentVerdict(bearer(TOKEN, HOME), env, "PATCH", "/api/admin/products") === "forbidden");
ok("none of those cost a DNS lookup", asked.length === 0);
dns(down);
ok("network unknown → unverified, never agent", await agentVerdict(bearer(TOKEN, HOME), env, ...LIST) === "unverified");

console.log("\nthrough the real Worker");
{
  const DB = { prepare: () => { const s = { bind: () => s, first: async () => null, all: async () => ({ results: [] }), run: async () => ({ meta: { changes: 0 } }) }; return s; }, batch: async () => { throw new Error("wrote"); } };
  const wenv = { ...env, DB, OWNER_EMAIL: "o@example.com", SESSION_SECRET: "s".repeat(40), APP_BASE_URL: "https://shop.example.test",
    ASSETS: { fetch: async () => new Response(JSON.stringify({ images: [] }), { headers: { "content-type": "application/json" } }) } };
  const call = async (ip, { method = "GET", path = LIST[1], tok = TOKEN, e = wenv } = {}) => {
    const r = await worker.fetch(new Request("https://shop.example.test" + path, { method,
      headers: { "cf-connecting-ip": ip, "content-type": "application/json", ...(tok ? { authorization: `Bearer ${tok}` } : {}) },
      ...(method === "GET" ? {} : { body: "{}" }) }), e, { waitUntil() {}, passThroughOnException() {} });
    return { status: r.status, text: await r.text() };
  };
  dns(A(HOME));
  const fine = await call(HOME);
  ok("from the shop's network the agent still gets through → 200", fine.status === 200, `${fine.status} ${fine.text.slice(0, 80)}`);
  for (const [method, path] of [["GET", "/api/admin/products/unlisted"], ["POST", "/api/admin/products/batch"], ["POST", "/api/admin/products/describe"],
    ["POST", "/api/admin/products/former-price"], ["POST", "/api/admin/products/add-photos"], ["POST", "/api/admin/gallery/upload"]]) {
    const r = await call(THIEF, { method, path });
    ok(`stolen token elsewhere: ${method} ${path} → 403`, r.status === 403 && /own network/.test(r.text), `${r.status} ${r.text.slice(0, 80)}`);
    ok("…and the reply gives away no name or address", !r.text.includes(HOST) && !r.text.includes(HOME));
  }
  dns(down); ok("network unknown → 503", (await call(HOME)).status === 503);
  ok("the setting missing → 503, not open", (await call(HOME, { e: { ...wenv, AGENT_ALLOWED_HOST: undefined } })).status === 503);
}

console.log("\nthe repo is public");
{
  // Any assignment of a dotted name: indented, quoted, TOML, JSON or shell.
  const SETS = /["']?AGENT_ALLOWED_HOST["']?\s*[:=]\s*["']?[a-z0-9-]+\.[a-z0-9.-]+/i;
  for (const line of ['AGENT_ALLOWED_HOST = "a.example.test"', "  AGENT_ALLOWED_HOST=a.example.test", '"AGENT_ALLOWED_HOST": "a.example.test"'])
    ok(`the scan would catch: ${line.trim()}`, SETS.test(line));
  const cwd = new URL("..", import.meta.url);
  const files = execSync("git grep -l AGENT_ALLOWED_HOST", { cwd }).toString().trim().split("\n");
  ok("the scan looks at the files that mention it", files.includes("src/agentnet.js"));
  const hits = files.filter((f) => f !== "test/agentnet.mjs" && SETS.test(readFileSync(new URL(f, cwd), "utf8")));
  ok("the hostname is not set in any tracked file", hits.length === 0, hits.join(" "));
}

console.log(`\n  agentnet: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
