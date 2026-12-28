// The dashboard's "Mark as extra" button and the "Extra photos" list that undoes it,
// driven for real against the static site with a stubbed API that remembers the marks.
import { chromium, webkit } from 'playwright';
import { offline } from './_offline.mjs';

const BASE = process.env.BASE_URL || 'http://localhost:4173';
const REQUIRE_ALL = process.env.CI === 'true';
let fail = 0;
const ok = (name, cond, detail = '') => {
  if (cond) console.log(`  ok   ${name}`);
  else { fail++; console.log(`  FAIL ${name}${detail ? ' — ' + detail : ''}`); }
};

for (const [engine, name] of [[chromium, 'chromium'], [webkit, 'webkit']]) {
  let b;
  try { b = await engine.launch(process.env.CHROMIUM_PATH && name === 'chromium' ? { executablePath: process.env.CHROMIUM_PATH } : {}); } catch (e) {
    if (REQUIRE_ALL) { console.error(`${name} could not start, and CI requires it`); process.exit(1); }
    console.warn(`  !! ${name} did not run`); continue;
  }
  console.log(`\n${name}`);
  const p = await (await b.newContext({ viewport: { width: 390, height: 844 } })).newPage();
  await offline(p);
  const photos = ['a_red.jpg', 'a_blue.jpg', 'owl.jpg'];
  const extras = new Set();
  const posts = [];
  const entry = (file) => ({ file, path: `assets/images/${file}`, bytes: 2048, suggested_name: file });
  await p.route('**/api/**', (r) => {
    const u = r.request().url();
    const j = (o) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(o) });
    if (u.includes('/api/auth/me')) return j({ signedIn: true, email: 'owner@example.com', is_admin: true, features: {} });
    if (u.includes('/api/admin/products/extras')) {
      const body = r.request().postDataJSON(); posts.push(body);
      for (const f of body.images) body.extra ? extras.add(f) : extras.delete(f);
      return j({ ok: true, count: body.images.length, extra: body.extra });
    }
    if (u.includes('/api/admin/products/unlisted')) {
      return j({ images: photos.filter((f) => !extras.has(f)).map(entry), extras: photos.filter((f) => extras.has(f)).map(entry) });
    }
    if (u.includes('/api/admin/stats')) return j({ orders: 0, revenue_paise: 0, products: 0, quotes: {} });
    return j({ ok: true, products: [], orders: [], quotes: [], coupons: [], counts: {}, images: [], reviews: [], events: [] });
  });
  await p.goto(BASE + '/shop.html', { waitUntil: 'load' });
  await p.click('[data-panel="productsPanel"]');
  await p.waitForSelector('.unlisted-row');
  const rows = () => p.$$eval('.unlisted-row', (rs) => rs.map((r) => r.dataset.file).join());

  ok(`[${name}] no "Extra photos" line while there are none`, await p.isHidden('#extrasPanel'));
  await p.check('[aria-label="Select a_red.jpg"]');
  await p.check('[aria-label="Select a_blue.jpg"]');
  ok(`[${name}] the button counts the selection`, (await p.textContent('#ulBulkExtra')) === 'Mark 2 as extras');
  if (process.env.SHOT) await p.screenshot({ path: `${process.env.SHOT}-panel.png` });
  await p.click('#ulBulkExtra');
  await p.waitForFunction(() => document.querySelectorAll('.unlisted-row').length === 1);
  ok(`[${name}] both leave the panel, the new photo stays`, (await rows()) === 'owl.jpg', await rows());
  ok(`[${name}] exactly those files were sent`, JSON.stringify(posts) === '[{"images":["a_red.jpg","a_blue.jpg"],"extra":true}]', JSON.stringify(posts));
  ok(`[${name}] the extras are counted`, (await p.textContent('#extrasHead')) === 'Extra photos (2)');
  ok(`[${name}] no thumbnails load while the list is shut`, (await p.$$('.extras-row')).length === 0);

  await p.click('#extrasHead');
  await p.waitForSelector('.extras-row');
  if (process.env.SHOT) await p.screenshot({ path: `${process.env.SHOT}-extras.png` });
  ok(`[${name}] nothing overflows a phone screen`, await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await p.click('[aria-label="a_red.jpg is not an extra"]');
  await p.waitForFunction(() => document.querySelectorAll('.unlisted-row').length === 2);
  ok(`[${name}] undo puts that photo back`, (await rows()) === 'a_red.jpg,owl.jpg', await rows());
  ok(`[${name}] and leaves the other marked`, (await p.textContent('#extrasHead')) === 'Extra photos (1)');

  // Two undos before the first reload answers: the overlapping reloads must not each
  // add their own copy of the rows.
  await p.check('[aria-label="Select a_red.jpg"]');
  await p.click('#ulBulkExtra');
  await p.waitForFunction(() => document.querySelectorAll('.extras-row').length === 2);
  await p.evaluate(() => document.querySelectorAll('.extras-row button').forEach((x) => x.click()));
  await p.waitForFunction(() => document.querySelectorAll('.unlisted-row').length >= 3);
  await p.waitForTimeout(500);
  ok(`[${name}] two quick undos show each photo once`, (await rows()) === 'a_red.jpg,a_blue.jpg,owl.jpg', await rows());
  await b.close();
}
console.log(fail ? `\n${fail} failed` : '\nall dashboard-extras checks passed');
process.exit(fail ? 1 : 0);
