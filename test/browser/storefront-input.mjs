// Four storefront defects that only a real page shows, each found by using it.
//
//   1. The "what to print" field took ONE character. Every keystroke redrew the
//      cart drawer (and the checkout summary), which replaced the input under the
//      cursor: "A" went in, focus fell to <body>, and "swin" was typed at nothing.
//      On a product where the value is required, that field gates Pay.
//   2. The "Other" filter chip counted the uncategorised products and then showed
//      none of them — the count treated '' as other, the filter did not.
//   3. The logo (href="#") threw inside the smooth-scroll handler and did nothing.
//   4. The closed cart drawer and the closed lightbox were only moved or faded
//      out of sight, so their buttons were still in the tab order.
//
// Runs the real index.html from the static server with /api/* stubbed.
//
//   node test/browser/storefront-input.mjs      (BASE_URL defaults to :4173)
import { chromium, webkit } from 'playwright';
import { offline } from './_offline.mjs';

const BASE = process.env.BASE_URL || 'http://localhost:4173';
let fail = 0;
const ok = (name, cond, detail = '') => {
  if (cond) console.log(`  ok   ${name}`);
  else { fail++; console.log(`  FAIL ${name}${detail ? ' — ' + detail : ''}`); }
};
const REQUIRE_ALL = process.env.CI === 'true';
async function launch(engine, name) {
  try { return await engine.launch(); }
  catch (e) {
    const msg = String(e.message).split('\n')[0];
    if (REQUIRE_ALL) { console.error(`\n  ${name} could not start, and CI requires it: ${msg}`); process.exit(1); }
    console.warn(`  !!   skipping ${name}: ${msg}`); return null;
  }
}

const base = { images: [], pinned: false, compare_at_paise: null, quote_only: false, image: 'assets/images/batman_figurine.jpg' };
const PRODUCTS = [
  { ...base, id: 'p-stand', slug: 'stand', name: 'Laptop Stand', description: 'A stand.', price_paise: 49900,
    category: 'functional', personalise_label: 'Colour', personalise_required: true },
  { ...base, id: 'p-fig', slug: 'figure', name: 'Figure', description: 'A figure.', price_paise: 29900,
    category: 'figurine', personalise_label: '', personalise_required: false },
  // No category at all — two of them, which is what the "Other" chip is for.
  { ...base, id: 'p-odd1', slug: 'odd-one', name: 'Odd One', description: 'Uncategorised.', price_paise: 19900,
    category: '', personalise_label: '', personalise_required: false },
  { ...base, id: 'p-odd2', slug: 'odd-two', name: 'Odd Two', description: 'Uncategorised.', price_paise: 19900,
    category: '', personalise_label: '', personalise_required: false },
];
const json = (body) => ({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });

async function stub(page, state) {
  await page.route('**/api/**', (r) => r.fulfill(json({})));                 // catch-all FIRST
  await page.route('**/api/products', (r) => r.fulfill(json({ products: PRODUCTS,
    shipping: { flat_paise: 0, free_threshold_paise: 0 }, promo: null })));
  await page.route('**/api/me', (r) => r.fulfill(json(state.signedIn
    ? { signedIn: true, email: 'buyer@example.com', name: 'Buyer', is_admin: false } : { signedIn: false })));
  await page.route('**/api/me/cart', (r) => {
    if (r.request().method() === 'PUT') {
      state.puts.push(r.request().postDataJSON().items || []);
      state.items = state.puts[state.puts.length - 1];
    }
    r.fulfill(json({ items: state.items }));
  });
}

const settle = (page) => page.waitForTimeout(600);
const active = (page) => page.evaluate(() => document.activeElement?.id || document.activeElement?.tagName);
const tabbable = (page, sel) => page.evaluate((s) =>
  [...document.querySelector(s).querySelectorAll('button, a[href], input')]
    .filter((e) => !e.closest('[inert]')).length, sel);

async function run(engine, engineName) {
  const b = await launch(engine, engineName);
  if (!b) return;
  console.log(`\n${engineName}`);
  const page = await b.newPage({ viewport: { width: 1280, height: 900 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e.message || e)));
  await offline(page);
  const state = { signedIn: false, puts: [], items: [] };
  await stub(page, state);

  await page.goto(BASE + '/index.html', { waitUntil: 'load' }); await settle(page);
  await page.evaluate(() => localStorage.setItem('ap_cart', JSON.stringify([{ id: 'p-stand', qty: 1, pz: '' }])));
  await page.reload({ waitUntil: 'load' }); await settle(page);

  // ── 4. nothing hidden is reachable by Tab ──
  ok('the closed cart drawer has nothing in the tab order', await tabbable(page, '#cartDrawer') === 0, String(await tabbable(page, '#cartDrawer')));
  ok('the closed lightbox has nothing in the tab order', await tabbable(page, '#lightbox') === 0, String(await tabbable(page, '#lightbox')));

  await page.focus('#cartBtn');
  await page.keyboard.press('Enter'); await page.waitForTimeout(400);
  ok('opening the cart moves focus into it', await active(page) === 'cartClose', String(await active(page)));
  ok('the open drawer is reachable', await tabbable(page, '#cartDrawer') > 0);

  // ── 1. the personalisation field, in the cart drawer ──
  const field = page.locator('#cartBody .pz-field input');
  ok('the required field is offered', await field.count() === 1);
  ok('Checkout is blocked while it is blank', await page.locator('#cartCheckout').isDisabled());
  await field.focus();
  await page.keyboard.type('Matte black', { delay: 15 });
  ok('every character typed lands in the field', await field.inputValue() === 'Matte black', JSON.stringify(await field.inputValue()));
  ok('focus stays in the field while typing', await page.evaluate(() => document.activeElement?.matches('.pz-field input')));
  ok('the value is in the cart', (await page.evaluate(() => JSON.parse(localStorage.getItem('ap_cart'))))[0].pz === 'Matte black');
  ok('Checkout unblocks as soon as it is filled', !(await page.locator('#cartCheckout').isDisabled()));

  // ── …and again in the checkout summary, the second host ──
  await page.click('#cartCheckout'); await page.waitForTimeout(400);
  const coField = page.locator('#checkoutModal .pz-field input');
  ok('checkout shows the same field, filled', await coField.inputValue() === 'Matte black', JSON.stringify(await coField.inputValue()));
  await coField.focus();
  await page.keyboard.press('End');
  await page.keyboard.type(' PLA', { delay: 15 });
  ok('typing in checkout keeps every character', await coField.inputValue() === 'Matte black PLA', JSON.stringify(await coField.inputValue()));
  ok('…and keeps focus', await page.evaluate(() => document.activeElement?.matches('.pz-field input')));
  await coField.fill('');
  ok('clearing a required value blocks Pay again', await page.locator('#coSubmit').isDisabled());
  await coField.fill('White');
  ok('refilling it unblocks Pay', !(await page.locator('#coSubmit').isDisabled()));
  await page.keyboard.press('Escape'); await page.waitForTimeout(300);
  ok('Escape closes checkout', await page.locator('#checkoutModal').isHidden());

  // ── 2. the "Other" chip ──
  const other = page.locator('#shopFilters [data-category="other"]');
  ok('there is an Other chip for uncategorised products', await other.count() === 1);
  await other.evaluate((el) => el.click()); await page.waitForTimeout(300);
  const names = await page.locator('#productGrid .product-card .product-name').allInnerTexts();
  ok('Other shows the uncategorised products', names.length === 2 && names.every((n) => n.startsWith('Odd')), JSON.stringify(names));

  // ── 3. the logo ──
  await page.evaluate(() => window.scrollTo(0, 1500)); await page.waitForTimeout(100);
  await page.locator('a.nav-logo').first().evaluate((el) => el.click());
  await page.waitForFunction(() => window.scrollY === 0, null, { timeout: 5000 }).catch(() => {});
  ok('the logo scrolls back to the top', await page.evaluate(() => window.scrollY) === 0, String(await page.evaluate(() => window.scrollY)));
  ok('no script errors along the way', errors.length === 0, errors.join(' | '));
  await page.close();

  // ── a signed-in customer: the account copy is sent once, on leaving the field ──
  const p2 = await b.newPage({ viewport: { width: 1280, height: 900 } });
  await offline(p2);
  const s2 = { signedIn: true, puts: [], items: [{ product_id: 'p-stand', qty: 1, personalisation: '' }] };
  await stub(p2, s2);
  await p2.goto(BASE + '/index.html', { waitUntil: 'load' }); await settle(p2);
  await p2.evaluate(() => document.getElementById('cartBtn').click()); await p2.waitForTimeout(400);
  const f2 = p2.locator('#cartBody .pz-field input');
  await f2.focus();
  s2.puts.length = 0;
  await p2.keyboard.type('Red', { delay: 15 });
  ok('typing does not PUT the cart on every keystroke', s2.puts.length === 0, String(s2.puts.length));
  ok('the unsent edit is flagged, so a reload pushes it up', await p2.evaluate(() => localStorage.getItem('ap_cart_dirty')) === '1');
  // blur() rather than Tab: where Tab lands differs by engine, leaving does not.
  await f2.evaluate((el) => el.blur()); await p2.waitForTimeout(400);
  ok('leaving the field sends it to the account once', s2.puts.length === 1 && s2.puts[0][0]?.personalisation === 'Red', JSON.stringify(s2.puts));
  await p2.close();

  await b.close();
}

await run(chromium, 'chromium');
await run(webkit, 'webkit');

if (fail) { console.error(`\n${fail} storefront-input check(s) failed`); process.exit(1); }
console.log('\nall storefront-input checks passed');
