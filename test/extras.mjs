// Extra photos: spare views of something already on sale. Real SQLite with every
// migration applied, because the writes go through json_each and a fake would only
// agree with itself.
import { DatabaseSync } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { unlistedImages, setExtraImages } from "../src/admin.js";
import { listProducts } from "../src/shop.js";

let pass = 0, fail = 0;
const ok = (name, cond, detail = "") => {
  if (cond) { pass++; console.log(`  ok   ${name}`); }
  else { fail++; console.log(`  FAIL ${name}${detail ? " — " + detail : ""}`); }
};
const section = (s) => console.log(`\n${s}`);
function d1(db) {
  const wrap = (sql, args = []) => ({
    bind: (...a) => wrap(sql, a),
    async first() { return db.prepare(sql).get(...args) ?? null; },
    async all() { return { results: db.prepare(sql).all(...args) }; },
    async run() { const r = db.prepare(sql).run(...args); return { meta: { changes: Number(r.changes) } }; },
  });
  return { prepare: (sql) => wrap(sql), batch: async (stmts) => { const out = []; for (const st of stmts) out.push(await st.run()); return out; } };
}

const PHOTOS = ["stand.jpg", "stand_side.jpg", "stand_red_front.jpg", "stand_blue_front.jpg", "new_owl.jpg"];
function setup({ photos = PHOTOS, seeded = false } = {}) {
  const db = new DatabaseSync(":memory:");
  for (const f of readdirSync(new URL("../migrations/", import.meta.url)).filter((f) => f.endsWith(".sql")).sort()) {
    db.exec(readFileSync(new URL(`../migrations/${f}`, import.meta.url), "utf8"));
  }
  db.exec("DELETE FROM products");
  if (!seeded) db.exec("DELETE FROM extra_images");
  db.prepare(`INSERT INTO products (id, slug, name, description, price_paise, image, images, category, visible, sort, created_at, updated_at)
    VALUES ('p1','stand','Stand','',34900,'assets/images/stand.jpg','assets/images/stand_side.jpg','functional',1,0,1,1)`).run();
  const env = {
    DB: d1(db),
    ASSETS: { fetch: async () => new Response(JSON.stringify({
      images: photos.map((file) => ({ file, bytes: 1000, hash: "abcd1234" })) })) },
  };
  return { db, env };
}
const read = async (res) => [res.status, await res.json()];
const cards = async (env) => (await (await listProducts(env)).json()).products
  .filter((p) => p.id === null).map((p) => p.image.replace(/^.*\/|\?.*$/g, "")).sort().join();
const panel = async (env) => (await (await unlistedImages(env)).json());
const names = (list) => list.map((i) => i.file).sort().join();
const marked = (db) => db.prepare("SELECT file FROM extra_images ORDER BY file").all().map((r) => r.file).join();

section("marking photos as extras");
{
  const { db, env } = setup();
  const both = "new_owl.jpg,stand_blue_front.jpg,stand_red_front.jpg";
  ok("before: every unused photo is a card and a panel row",
     (await cards(env)) === both && names((await panel(env)).images) === both);
  const products = db.prepare("SELECT COUNT(*) AS n FROM products").get().n;

  const [status, out] = await read(await setExtraImages(env,
    { images: ["stand_red_front.jpg", "stand_blue_front.jpg"], extra: true }));
  ok("200 with the count", status === 200 && out.count === 2, JSON.stringify(out));
  ok("extras are out of the shop, the new photo stays", (await cards(env)) === "new_owl.jpg", await cards(env));
  const p = await panel(env);
  ok("and out of the panel", names(p.images) === "new_owl.jpg", names(p.images));
  ok("the panel response lists them, so they can be put back",
     names(p.extras) === "stand_blue_front.jpg,stand_red_front.jpg", names(p.extras));
  ok("no product row is written", db.prepare("SELECT COUNT(*) AS n FROM products").get().n === products);
  ok("marking twice is harmless",
     (await read(await setExtraImages(env, { images: ["stand_red_front.jpg"], extra: true })))[0] === 200);

  await setExtraImages(env, { images: ["stand_red_front.jpg"], extra: false });
  ok("undo brings back that photo only", (await cards(env)) === "new_owl.jpg,stand_red_front.jpg", await cards(env));
}
{
  // A real listing always wins over the mark.
  const { env } = setup();
  await setExtraImages(env, { images: ["stand.jpg"], extra: true });
  const all = (await (await listProducts(env)).json()).products;
  ok("a photo that a product uses still shows on that product",
     all.some((p) => p.id === "p1" && p.image.startsWith("assets/images/stand.jpg")));
}

section("what is refused");
for (const [label, body] of [
  ["nothing selected", { images: [], extra: true }],
  ["no images list", { extra: true }],
  ["no extra flag", { images: ["new_owl.jpg"] }],
  ["a photo that does not exist", { images: ["new_owl.jpg", "nope.jpg"], extra: true }],
  ["an external URL", { images: ["https://evil.example/new_owl.jpg"], extra: true }],
  ["more than 1000", { images: Array(1001).fill("new_owl.jpg"), extra: true }],
]) {
  const { db, env } = setup();
  const [status] = await read(await setExtraImages(env, body));
  ok(`${label} → 400, nothing written`, status === 400 && marked(db) === "", `${status} ${marked(db)}`);
}

section("before the migration is applied");
{
  const { db, env } = setup();
  db.exec("DROP TABLE extra_images");
  const err = console.error; console.error = () => {};
  const shop = await cards(env), p = await panel(env);
  const [status, out] = await read(await setExtraImages(env, { images: ["new_owl.jpg"], extra: true }));
  console.error = err;
  ok("the shop and the panel behave as they did", shop.split(",").length === 3 && p.images.length === 3 && p.extras.length === 0);
  ok("marking says which migration is missing", status === 503 && /0034/.test(out.error), JSON.stringify(out));
}

section("the photos migration 0034 marks");
{
  const sql = readFileSync(new URL("../migrations/0034_extra_images.sql", import.meta.url), "utf8");
  const files = [...sql.matchAll(/^ {2}\('([^']+)', \d+\)/gm)].map((m) => m[1]);
  ok("160 different files", files.length === 160 && new Set(files).size === 160, String(files.length));
  const { env } = setup({ photos: [...files, ...PHOTOS], seeded: true });
  ok("all are out of the shop and nothing else is",
     (await cards(env)) === "new_owl.jpg,stand_blue_front.jpg,stand_red_front.jpg", await cards(env));
  ok("all can be put back from the dashboard", (await panel(env)).extras.length === 160);
}

section("a photo that already belongs to a product cannot be listed again");
{
  // The dashboard never offers these (unlistedImages hides them), so only a
  // request that names one directly — the listing agent's, say — reaches this.
  const { batchCreateProducts, hideImages } = await import("../src/admin.js");
  const { db, env } = setup();
  await setExtraImages(env, { images: ["stand_red_front.jpg"], extra: true });
  const count = () => db.prepare("SELECT COUNT(*) AS n FROM products").get().n;

  const [s1, o1] = await read(await batchCreateProducts(env, { items: [{ file: "stand_side.jpg", price_paise: 9900 }] }));
  ok("another product's extra view → refused", s1 === 400 && /already one of a product/.test(o1.error || ""), JSON.stringify(o1));
  const [s2, o2] = await read(await batchCreateProducts(env, { items: [{ file: "stand_red_front.jpg", price_paise: 9900 }] }));
  ok("a photo marked as an extra → refused", s2 === 400 && /extra/.test(o2.error || ""), JSON.stringify(o2));
  const [s3] = await read(await hideImages(env, { images: ["stand_side.jpg"] }));
  ok("…and it cannot be turned into a hidden row either", s3 === 400, String(s3));
  const [s4] = await read(await batchCreateProducts(env,
    { items: [{ file: "new_owl.jpg", price_paise: 9900 }, { file: "stand_side.jpg", price_paise: 9900 }] }));
  ok("one such photo refuses the whole batch", s4 === 400, String(s4));
  ok("no product was created by any of it", count() === 1, String(count()));
  const [s5] = await read(await batchCreateProducts(env, { items: [{ file: "new_owl.jpg", price_paise: 9900 }] }));
  ok("a genuinely unused photo still lists", s5 === 201 && count() === 2, String(s5));
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
