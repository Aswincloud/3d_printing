// Order creation, callback verification, receipt reads, and the Razorpay
// webhook — the whole paid path.
//
// The split of responsibility between the two inbound paths matters:
//
//   /api/orders/verify  — the BROWSER's word. Proves to us that the person
//                         looking at the screen completed checkout, so we can
//                         show them a receipt. Never writes `paid`.
//   /api/webhook/...    — RAZORPAY's word. The source of truth for fulfilment
//                         and for sending email. Fires even if the customer
//                         closes the tab mid-payment.
//
// If the browser could mark an order paid, anyone could POST a fabricated
// callback. And if only the browser could, a closed tab would lose the order.

import { json, bad, uid, now, randToken, isEmail, sendEmail, ownerCopy } from "./lib.js";
import { priceCart, saleGift } from "./shop.js";
import { recordRedemption } from "./coupons.js";
import { scheduleUnpaidReminder } from "./reminders.js";
import {
  createOrder, paymentsConfigured, publicKeyId,
  verifyCallbackSignature, verifyWebhookSignature,
} from "./razorpay.js";
import { orderCustomerEmail, orderOwnerEmail, unmatchedPaymentEmail, pendingCheckoutOwnerEmail } from "./emails.js";
import { sendOrderInvoice } from "./invoicing.js";

const MAX = { name: 100, email: 160, phone: 30, line: 200, city: 80, state: 80, pin: 10, notes: 500 };
const clip = (v, n) => String(v ?? "").trim().slice(0, n);

// ── customer details ──────────────────────────────────────────────
// Mirrors the client-side checks in main.js. The client's are for UX; these
// are the ones that count.
function validateCustomer(c, delivery) {
  const errors = [];
  const out = {
    cust_name: clip(c?.name, MAX.name),
    cust_email: clip(c?.email, MAX.email),
    cust_phone: clip(c?.phone, MAX.phone),
    addr_line: clip(c?.addr_line, MAX.line),
    addr_city: clip(c?.addr_city, MAX.city),
    addr_state: clip(c?.addr_state, MAX.state),
    addr_pin: clip(c?.addr_pin, MAX.pin),
    notes: clip(c?.notes, MAX.notes),
  };

  if (out.cust_name.length < 2) errors.push("Please enter your name.");
  if (!isEmail(out.cust_email)) errors.push("Please enter a valid email address.");
  // Phone is required for a physical order — it's how delivery gets arranged.
  if (out.cust_phone.replace(/\D/g, "").length < 10) {
    errors.push("Please enter a valid phone number.");
  }

  // Every order ships — local pickup was withdrawn, so there is no branch here
  // any more and an address is always required.
  if (out.addr_line.length < 5) errors.push("Please enter your street address.");
  if (!out.addr_city) errors.push("Please enter your city.");
  if (!out.addr_state) errors.push("Please enter your state.");
  if (!/^\d{6}$/.test(out.addr_pin)) errors.push("Please enter a valid 6-digit PIN code.");

  return { customer: out, errors };
}

// Stored as the order's gift when the lookup itself failed. Reads naturally in
// the owner's "Include … in this parcel" box and the dashboard's Free gift row.
export const GIFT_CHECK_FAILED = "the sale gift if this order qualifies (the gift check failed — confirm the total is ₹999+)";

// 'AP-' + 8 hex. Unguessable enough to act as the receipt-page key, and well
// under Razorpay's 40-char receipt cap.
const makeReceipt = () => "AP-" + randToken(4);

// ── POST /api/orders ──────────────────────────────────────────────
// Body: { items: [{product_id, qty}], customer: {...} }
//
// Note what is NOT in that list: any amount. The client cannot send a price,
// and if it does, priceCart() ignores it. `delivery` is also no longer read from
// the body — see below.
// `sessionUserId` is resolved by the router from the customer session cookie, or
// null for a guest. It is NOT read from the body: a request must not be able to
// attach its order to an arbitrary account.
export async function createOrderHandler(request, env, body, sessionUserId = null, ctx = null) {
  if (!paymentsConfigured(env)) {
    console.error("checkout attempted but Razorpay keys are unset");
    return bad("Online payment isn't set up yet. Please use the quote form.", 503);
  }

  // Hardcoded, NOT read from the body. Pickup used to be a checkout option and
  // shippingFor() returns 0 for it, so while the field was still honoured a
  // client could POST {delivery:"pickup"} and pay nothing for shipping while
  // supplying a full address — the same class of bug as sending your own price.
  // Removing the radio from the form would not have closed that; this does.
  const delivery = "ship";

  const { customer, errors } = validateCustomer(body?.customer, delivery);
  if (errors.length) return json({ error: errors[0], errors }, 400);

  // Prices come from D1. This is the whole security model.
  //
  // Only the coupon CODE is taken from the body — a string. Everything the code
  // is worth is read from the coupons table inside priceCart. The customer's
  // email comes from the already-validated `customer`, not raw from the body, so
  // a once-per-customer check can't be dodged by sending a different one here.
  const priced = await priceCart(
    env, body?.items, delivery, body?.coupon_code ?? null, customer.cust_email,
  );
  if (priced.error) return bad(priced.error, 400);

  const waOffers = body?.customer?.wa_offers === true ? 1 : 0;
  // Resolved before the payment order exists, so it is part of the snapshot. A
  // failed lookup must neither block the sale nor silently drop a gift the
  // customer was promised: the order goes through, flagged for the owner to
  // check by hand (it shows in the paid-order email and on the dashboard).
  const gift = await saleGift(env, priced.total_paise).catch((e) => {
    console.error("gift lookup failed — order flagged", e?.message || e);
    return GIFT_CHECK_FAILED;
  });

  const receipt = makeReceipt();
  const orderId = uid();
  // The customer's own link back to this order, should they leave without paying.
  const payToken = randToken(16);

  const rzp = await createOrder(env, {
    amountPaise: priced.total_paise,
    receipt,
    notes: { order_id: orderId, receipt },
  });

  if (!rzp.ok) {
    // 401 is a config problem (bad keys), not the customer's fault. Log the
    // distinction; show them the same neutral message either way.
    //
    // Razorpay's own `description` is logged verbatim, because the 401 reasons are
    // materially different and the fix differs with them:
    //   "Authentication failed"                  → wrong id/secret, or mismatched pair
    //   "The api key provided by you has expired" → key must be regenerated
    // The previous version logged only "check RAZORPAY_KEY_ID/SECRET", which sent
    // me hunting for a wrong value when the keys were correct but expired. Safe to
    // log: it is Razorpay's message about the key, never the key itself.
    if (rzp.status === 401) {
      console.error("razorpay auth rejected (401):", rzp.error || "no description",
        "— key id ends", String(env.RAZORPAY_KEY_ID || "").slice(-4) || "unset");
      // A 401 cannot be fixed by retrying, so do not tell the customer to try
      // again in a moment — that wastes their time and loses the sale silently.
      // Point them at the quote form instead, which still reaches the owner by
      // email. Same treatment as unset keys above (503, not 502): the service is
      // unavailable by configuration, not failing intermittently upstream.
      return bad(
        "Online payment is temporarily unavailable. Please send a quote request "
        + "and I'll get back to you with payment details.",
        503,
      );
    }
    console.error("razorpay order create failed", rzp.status, rzp.error);
    return bad("We couldn't start the payment. Please try again in a moment.", 502);
  }

  const ts = now();
  const batch = [
    env.DB.prepare(
      `INSERT INTO orders (id, receipt, rzp_order_id, status, subtotal_paise,
         shipping_paise, total_paise, currency, delivery, cust_name, cust_email,
         cust_phone, addr_line, addr_city, addr_state, addr_pin, notes, created_at,
         user_id, coupon_code, discount_paise, pay_token, wa_offers, gift)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
    ).bind(
      orderId, receipt, rzp.order.id, "pending",
      priced.subtotal_paise, priced.shipping_paise, priced.total_paise, "INR", delivery,
      customer.cust_name, customer.cust_email, customer.cust_phone,
      customer.addr_line, customer.addr_city, customer.addr_state, customer.addr_pin,
      customer.notes, ts,
      // Null for a guest. Comes from the verified session, never from the body —
      // a request can't claim to belong to someone else's account.
      sessionUserId ?? null,
      // Snapshot, so a receipt reprinted after the coupon is edited or deleted
      // still shows what was actually charged.
      priced.coupon_code ?? null, priced.discount_paise ?? 0,
      payToken,
      // Only a literal true counts as consent to WhatsApp offers — the box is
      // unticked by default and nothing else in the body can switch it on.
      waOffers,
      // The sale's free gift, if this order's amount paid earns it — decided here
      // from the server's own total, never from anything the browser sent.
      gift,
    ),
  ];

  for (const it of priced.items) {
    batch.push(env.DB.prepare(
      `INSERT INTO order_items
         (id, order_id, product_id, name, price_paise, qty, personalisation, design_id, pos)
       VALUES (?,?,?,?,?,?,?,?,?)`
    ).bind(uid(), orderId, it.product_id, it.name, it.price_paise, it.qty,
           it.personalisation || "", it.design_id || "", it.pos));
  }

  await env.DB.batch(batch);

  // Remember the delivery details on the account, so the next order prefills.
  //
  // Done here rather than only in the settings form because almost nobody visits
  // a settings page — they just check out. Doing it at the moment the address is
  // known means the second order is prefilled without the customer having taken
  // any action at all.
  //
  // Deliberately NOT awaited into the response path and wrapped in its own catch:
  // a failure to remember an address must never fail an order that Razorpay has
  // already accepted.
  if (sessionUserId) {
    try {
      await env.DB.prepare(
        `UPDATE users SET
           name       = COALESCE(NULLIF(?, ''), name),
           phone      = COALESCE(NULLIF(?, ''), phone),
           addr_line  = COALESCE(NULLIF(?, ''), addr_line),
           addr_city  = COALESCE(NULLIF(?, ''), addr_city),
           addr_state = COALESCE(NULLIF(?, ''), addr_state),
           addr_pin   = COALESCE(NULLIF(?, ''), addr_pin),
           -- Ticking the box opts in; leaving it unticked never opts OUT, which
           -- is what Account settings is for.
           wa_offers  = MAX(wa_offers, ?)
         WHERE id = ?`
      ).bind(
        customer.cust_name, customer.cust_phone, customer.addr_line,
        customer.addr_city, customer.addr_state, customer.addr_pin, waOffers, sessionUserId,
      ).run();
    } catch (e) {
      console.error("could not save address to profile", e?.message || e);
    }
  }

  // Tell the owner a checkout started. Labelled "not paid yet": most are paid a
  // minute later and get the normal order email too; the rest are the people
  // worth a follow-up, and until now nothing said they existed.
  const ownerMail = notifyPendingCheckout(env, {
    receipt, total_paise: priced.total_paise, pay_token: payToken,
    cust_name: customer.cust_name, cust_phone: customer.cust_phone, cust_email: customer.cust_email,
    addr_city: customer.addr_city, addr_state: customer.addr_state,
  }, priced.items);
  if (ctx?.waitUntil) ctx.waitUntil(ownerMail); else await ownerMail;

  // The customer's own reminder, 30 minutes on, if this is still unpaid then.
  await scheduleUnpaidReminder(env, orderId);

  // The browser needs the key id (public), the Razorpay order id, and the
  // amount to display. The amount is ours, not something it told us.
  return json({
    key_id: publicKeyId(env),
    rzp_order_id: rzp.order.id,
    amount: priced.total_paise,
    currency: "INR",
    receipt,
    subtotal_paise: priced.subtotal_paise,
    discount_paise: priced.discount_paise ?? 0,
    coupon_code: priced.coupon_code ?? null,
    shipping_paise: priced.shipping_paise,
    total_paise: priced.total_paise,
    prefill: {
      name: customer.cust_name,
      email: customer.cust_email,
      contact: customer.cust_phone,
    },
  });
}

// ── POST /api/orders/verify ───────────────────────────────────────
// Confirms the callback really came from Razorpay so we can show a receipt.
// Deliberately does NOT set status='paid' — the webhook owns that.
export async function verifyOrderHandler(request, env, body) {
  const orderId = clip(body?.razorpay_order_id, 100);
  const paymentId = clip(body?.razorpay_payment_id, 100);
  const signature = clip(body?.razorpay_signature, 200);

  if (!orderId || !paymentId || !signature) {
    return bad("Missing payment details.", 400);
  }

  const valid = await verifyCallbackSignature(env, { orderId, paymentId, signature });
  if (!valid) {
    console.error("callback signature mismatch", { orderId, paymentId });
    return bad("Payment could not be verified.", 400);
  }

  const row = await env.DB.prepare(
    `SELECT id, receipt, status, total_paise, pay_token FROM orders WHERE rzp_order_id = ?`
  ).bind(orderId).first();

  if (!row) {
    console.error("verified callback for an unknown order", orderId);
    return bad("Order not found.", 404);
  }

  // Record the payment id so the order is traceable even if the webhook is
  // slow or never arrives. Status stays 'pending' until the webhook says paid.
  await env.DB.prepare(
    `UPDATE orders SET rzp_payment_id = COALESCE(rzp_payment_id, ?) WHERE id = ?`
  ).bind(paymentId, row.id).run();

  // pay_token is the thank-you page's key. Returned only here, after Razorpay's
  // signature over this order and payment has verified — so only the person who
  // just paid is sent to it.
  return json({ ok: true, receipt: row.receipt, status: row.status, thanks: row.pay_token ? `/thank-you?t=${row.pay_token}` : null });
}

// ── GET /api/orders/:receipt ──────────────────────────────────────
// Thank-you page data. The receipt is an unguessable token, which is what
// gates this — there's no login for customers.
export async function getOrderHandler(env, receipt) {
  const r = clip(receipt, 40);
  if (!/^AP-[0-9a-f]{8}$/.test(r)) return bad("Order not found.", 404);

  const order = await env.DB.prepare(
    `SELECT receipt, status, subtotal_paise, discount_paise, coupon_code,
            shipping_paise, total_paise, delivery, cust_name, created_at, paid_at
       FROM orders WHERE receipt = ?`
  ).bind(r).first();

  if (!order) return bad("Order not found.", 404);

  const { results } = await env.DB.prepare(
    `SELECT name, price_paise, qty, personalisation FROM order_items
      WHERE order_id = (SELECT id FROM orders WHERE receipt = ?) ORDER BY pos`
  ).bind(r).all();

  return json({ order, items: results || [] });
}

// ── POST /api/webhook/razorpay ────────────────────────────────────
// Razorpay's word, and the only thing that marks an order paid.
//
// Called with the raw Request, before any body parsing: the HMAC covers the
// exact bytes sent, so `JSON.stringify(JSON.parse(raw))` would not verify.
export async function razorpayWebhook(request, env, ctx) {
  const raw = await request.text();
  const signature = request.headers.get("x-razorpay-signature") || "";

  if (!env.RAZORPAY_WEBHOOK_SECRET) {
    console.error("webhook received but RAZORPAY_WEBHOOK_SECRET is unset");
    return bad("not configured", 503);
  }

  const valid = await verifyWebhookSignature(env, raw, signature);
  if (!valid) {
    console.error("webhook signature mismatch");
    return bad("invalid signature", 400);
  }

  let evt;
  try {
    evt = JSON.parse(raw);
  } catch {
    return bad("bad payload", 400);
  }

  const eventId = request.headers.get("x-razorpay-event-id") || "";
  const eventType = evt?.event || "";

  // Idempotency. Delivery is at-least-once and unordered, so the same event
  // can arrive twice. The PK makes the second insert a no-op, and `meta.changes`
  // tells us whether this delivery was the first.
  if (eventId) {
    const ins = await env.DB.prepare(
      `INSERT OR IGNORE INTO webhook_events (event_id, event_type, received_at)
       VALUES (?,?,?)`
    ).bind(eventId, eventType, now()).run();

    if (ins.meta?.changes === 0) {
      // Already handled. 200 so Razorpay stops retrying.
      return json({ ok: true, duplicate: true });
    }
  }

  // Fulfil on order.paid only. payment.captured fires alongside it and would
  // double-handle. order.paid's payload carries both entities, so there's no
  // second API call needed.
  try {
    if (eventType === "order.paid") {
      await handleOrderPaid(env, ctx, evt);
    } else if (eventType === "payment_link.paid") {
      await handleQuotePaid(env, ctx, evt);
    } else if (eventType === "payment.failed") {
      // NOT terminal: Razorpay may still capture this payment after a UPI retry,
      // so the order stays 'pending'. The owner is told, with Razorpay's reason.
      const p = evt?.payload?.payment?.entity || {};
      console.warn("payment failed", p.order_id, p.error_description || "");
      const failed = notifyFailedPayment(env, p);
      if (ctx?.waitUntil) ctx.waitUntil(failed); else await failed;
    }
  } catch (e) {
    // The event id was recorded ABOVE, before the handler ran. If the handler
    // then throws — a D1 hiccup on the paid UPDATE, say — this request answers
    // 500 and Razorpay retries with the SAME event id, which the check above
    // would answer "duplicate" forever: the payment would never be marked paid.
    // So forget the event and let the retry run it. Neither handler can apply a
    // payment twice (`AND status = 'pending'`, `AND order_id IS NULL`).
    if (eventId) {
      await env.DB.prepare(`DELETE FROM webhook_events WHERE event_id = ?`)
        .bind(eventId).run()
        .catch((err) => console.error("could not release webhook event", eventId, err?.message || err));
    }
    throw e;
  }

  // Razorpay times out at ~5s, so return immediately; email goes out in the
  // background via ctx.waitUntil.
  return json({ ok: true });
}

// ── a quotation was paid ──────────────────────────────────────────
//
// Answering a quote from the dashboard creates a Razorpay payment link. When it
// is paid, THIS is where the money becomes a real order — with a receipt, the
// paid emails, the invoice, and a shipping status — rather than an amount that
// arrived with no record attached to it.
//
// The link's `reference_id` is the quote's receipt, and it is the only field of
// ours that survives the round trip. Everything else here is Razorpay's.
//
// Note `order.paid` ALSO fires for this same payment, a few moments apart. It
// runs handleOrderPaid(), finds no orders row for that rzp_order_id, logs and
// returns — harmless, and asserted in test/orders.mjs so a future change to that
// branch cannot start doing something on a payment it does not own.
async function handleQuotePaid(env, ctx, evt) {
  const link = evt?.payload?.payment_link?.entity || {};
  const rzpOrder = evt?.payload?.order?.entity || {};
  const payment = evt?.payload?.payment?.entity || {};

  const receipt = link.reference_id || "";
  if (!receipt) {
    console.error("payment_link.paid with no reference_id", link.id);
    alertUnmatchedPayment(env, ctx, {
      reason: "The payment link carried no reference, so there is nothing to match it to.",
      link, rzpOrder, payment,
    });
    return;
  }

  const quote = await env.DB.prepare(
    `SELECT * FROM quotes WHERE receipt = ?`
  ).bind(receipt).first();
  if (!quote) {
    console.error("payment_link.paid for an unknown quote", receipt);
    alertUnmatchedPayment(env, ctx, {
      reason: `The reference "${receipt}" does not match any quote in the database.`,
      receipt, link, rzpOrder, payment,
    });
    return;
  }

  // Already converted. The webhook_events primary key stops an identical
  // redelivery, but this also covers a DIFFERENT event id arriving for the same
  // link — the same belt-and-braces the order.paid handler applies with its
  // `AND status = 'pending'`.
  //
  // One thing must not pass as a redelivery: a DIFFERENT payment against a quote
  // that already has its order — the link paid twice, or a second link sent for
  // the same quote. That is money with no order behind it, so the owner is told
  // (once per payment; the claim row is what stops a redelivery repeating it).
  if (quote.order_id) {
    if (!payment.id) return;
    const existing = await env.DB.prepare(
      `SELECT receipt, rzp_payment_id FROM orders WHERE id = ?`
    ).bind(quote.order_id).first();
    if (!existing || !existing.rzp_payment_id || existing.rzp_payment_id === payment.id) return;
    const claim = await env.DB.prepare(
      `INSERT OR IGNORE INTO webhook_events (event_id, event_type, received_at)
       VALUES (?,?,?)`
    ).bind(`closed-paid:${payment.id}`, "payment_link.paid.extra", now()).run();
    if (claim.meta?.changes) {
      console.error("second payment for an already-converted quote", receipt, existing.receipt);
      alertUnmatchedPayment(env, ctx, {
        reason: `Quotation ${receipt} was already paid and became order ${existing.receipt} `
          + `(payment ${existing.rzp_payment_id}). This is a second, separate payment for it: `
          + `no new order was created. Refund it, or fulfil it by hand.`,
        receipt, link, rzpOrder, payment, closedOrder: true,
      });
    }
    return;
  }

  // Charge what Razorpay says was actually paid, never what we quoted. If those
  // ever disagree — a partial payment, an edited link — the order must record the
  // money that moved.
  const paid = Number(rzpOrder.amount_paid ?? payment.amount ?? quote.quoted_paise) || 0;

  const orderId = uid();
  // Lowercase hex, the same shape createOrderHandler mints. This used to be
  // upper-cased, and every customer-facing lookup (/api/track, the receipt
  // route) only accepts lowercase — so an order paid through a quotation could
  // never be found by the customer who paid for it.
  const orderReceipt = makeReceipt();
  // The key the confirmation email's "View Order" link opens (/track?t=…).
  const payToken = randToken(16);
  const t = now();
  const priorStatus = quote.status;

  // CLAIM THE QUOTE FIRST, conditionally. The read above and the writes below
  // are two round trips, and two deliveries of the same payment — Razorpay
  // retries, and the event-id header is not guaranteed — could both read
  // order_id = NULL and both build an order. `AND order_id IS NULL` makes the
  // claim atomic: exactly one delivery changes a row; the other sees 0 and
  // stops, before it has created anything.
  const claim = await env.DB.prepare(
    `UPDATE quotes SET status = 'paid', order_id = ?, updated_at = ?
      WHERE id = ? AND order_id IS NULL`
  ).bind(orderId, t, quote.id).run();
  if (claim.meta?.changes === 0) return;

  // The address is deliberately blank: a quote request never asks for one. The
  // dashboard flags this order as needing an address, and Aswin is already in an
  // email thread with the customer by the time it is paid.
  try {
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO orders (id, receipt, rzp_order_id, rzp_payment_id, status,
                             subtotal_paise, shipping_paise, total_paise, currency,
                             delivery, cust_name, cust_email, cust_phone,
                             notes, created_at, paid_at, pay_token)
         VALUES (?,?,?,?,'paid',?,0,?,'INR','ship',?,?,?,?,?,?,?)`
      ).bind(orderId, orderReceipt, rzpOrder.id || payment.order_id || null,
             payment.id || null, paid, paid,
             quote.cust_name, quote.cust_email, quote.cust_phone,
             `Quotation ${quote.receipt}`, t, t, payToken),

      // product_id NULL — the column is nullable for exactly this: a line that
      // never came from the catalogue.
      env.DB.prepare(
        `INSERT INTO order_items
           (id, order_id, product_id, name, price_paise, qty, personalisation, pos)
         VALUES (?,?,NULL,?,?,1,?,0)`
      ).bind(uid(), orderId, `Custom print — ${quote.receipt}`, paid,
             String(quote.description || "").slice(0, 500)),
    ]);
  } catch (e) {
    // Release the claim so Razorpay's retry can convert the quote, rather than
    // leaving it marked paid and pointing at an order that was never written.
    await env.DB.prepare(
      `UPDATE quotes SET status = ?, order_id = NULL, updated_at = ?
        WHERE id = ? AND order_id = ?`
    ).bind(priorStatus, now(), quote.id, orderId).run().catch(() => {});
    throw e;
  }

  // The order exists from here on, so a retry of this webhook stops at
  // `quote.order_id` above. Nothing below may throw, or the customer's
  // confirmation and the invoice would be lost for good — so if reading the rows
  // back fails, notify from the values that were just written instead.
  let order = null;
  let items = null;
  try {
    order = await env.DB.prepare(`SELECT * FROM orders WHERE id = ?`).bind(orderId).first();
    ({ results: items } = await env.DB.prepare(
      `SELECT name, price_paise, qty, personalisation, design_id FROM order_items WHERE order_id = ? ORDER BY pos`
    ).bind(orderId).all());
  } catch (e) {
    console.error("could not re-read the quotation order; notifying from memory", orderReceipt, e?.message || e);
  }
  order = order || {
    id: orderId, receipt: orderReceipt, status: "paid", currency: "INR", delivery: "ship",
    rzp_order_id: rzpOrder.id || payment.order_id || null, rzp_payment_id: payment.id || null,
    subtotal_paise: paid, shipping_paise: 0, discount_paise: 0, total_paise: paid,
    cust_name: quote.cust_name, cust_email: quote.cust_email, cust_phone: quote.cust_phone,
    addr_line: "", addr_city: "", addr_state: "", addr_pin: "",
    notes: `Quotation ${quote.receipt}`, created_at: t, paid_at: t, pay_token: payToken,
  };
  items = items || [{
    name: `Custom print — ${quote.receipt}`, price_paise: paid, qty: 1,
    personalisation: String(quote.description || "").slice(0, 500), design_id: "",
  }];

  // The same notification path a normal paid order takes, so a quotation sale is
  // not a second class of order with its own half-built plumbing.
  notifyPaid(env, ctx, order, items);
}

// Money arrived and nothing was created for it. That is the one webhook outcome
// that cannot be left to a log line: the customer paid, has no confirmation, and
// nothing in the shop knows the sale happened.
//
// Deliberately fire-and-forget and deliberately unable to throw. This runs inside
// a webhook Razorpay times out at ~5s and retries on failure — an alert that
// delayed or failed the response would turn one unattributable payment into a
// retry storm, which is a worse problem than the one it is reporting.
//
// It is also the tripwire for a payload change. handleQuotePaid reads
// reference_id from a shape taken from Razorpay's documentation rather than from
// an observed event; if that shape is ever wrong, this is what says so instead of
// the failure being silent.
//
// `closedOrder` is the other way money can arrive unrecorded: the order exists
// but was cancelled before the payment landed (see handleOrderPaid).
function alertUnmatchedPayment(env, ctx, { reason, receipt, link, rzpOrder, payment, closedOrder = false }) {
  const owner = env.OWNER_EMAIL || "aswin@aswincloud.com";
  const amountPaise = Number(rzpOrder?.amount_paid ?? payment?.amount ?? link?.amount) || 0;

  const detail = {
    reason,
    receipt: receipt || link?.reference_id || "",
    linkId: link?.id || "",
    rzpOrderId: rzpOrder?.id || payment?.order_id || "",
    paymentId: payment?.id || "",
    email: payment?.email || link?.customer?.email || "",
    amountPaise,
    closedOrder,
  };
  const lead = closedOrder
    ? "A payment arrived for an order that had already been closed."
    : "A payment link was paid but could not be matched to a quote.";

  try {
    ctx.waitUntil(sendEmail(env, {
      to: owner,
      subject: closedOrder
        ? `Payment received on a closed order — ${detail.receipt || detail.paymentId || "unknown"}`
        : `Payment received with no order — ${detail.paymentId || detail.linkId || "unknown"}`,
      html: unmatchedPaymentEmail(env, detail),
      text: `${lead}\n\n`
        + `${reason}\n\nAmount: ${(amountPaise / 100).toFixed(2)}\n`
        + `Reference: ${detail.receipt || "(none)"}\nPayment link: ${detail.linkId}\n`
        + `Razorpay order: ${detail.rzpOrderId}\nPayment id: ${detail.paymentId}\n`
        + `Customer: ${detail.email}\n`,
    }).then((r) => {
      if (!r.ok) console.error("unmatched-payment alert failed to send", r.status, r.error);
    }).catch((e) => console.error("unmatched-payment alert threw", e?.message || e)));
  } catch (e) {
    // ctx.waitUntil itself can throw if the request is already finalised.
    console.error("could not schedule the unmatched-payment alert", e?.message || e);
  }
}

async function handleOrderPaid(env, ctx, evt) {
  const rzpOrder = evt?.payload?.order?.entity || {};
  const payment = evt?.payload?.payment?.entity || {};
  const rzpOrderId = rzpOrder.id || payment.order_id;
  if (!rzpOrderId) return;

  const order = await env.DB.prepare(
    `SELECT * FROM orders WHERE rzp_order_id = ?`
  ).bind(rzpOrderId).first();

  if (!order) {
    console.error("order.paid for an unknown rzp order", rzpOrderId);
    return;
  }

  // Read the lines BEFORE claiming the payment. Once the UPDATE below has moved
  // the order to paid, a retry of this webhook stops at "already paid" — so
  // anything that can fail after it is never attempted again, and a D1 hiccup on
  // this read used to mean a paid order with no confirmation email and no
  // invoice. Failing here instead leaves the order pending and the retry whole.
  const { results: items } = await env.DB.prepare(
    `SELECT name, price_paise, qty, personalisation, design_id FROM order_items WHERE order_id = ? ORDER BY pos`
  ).bind(order.id).all();

  // Guard against a second transition even if the event id changed: only move
  // out of 'pending', and only send email if this UPDATE actually changed a row.
  const upd = await env.DB.prepare(
    `UPDATE orders SET status='paid', paid_at=?, rzp_payment_id=COALESCE(?, rzp_payment_id)
      WHERE id = ? AND status = 'pending'`
  ).bind(now(), payment.id || null, order.id).run();

  if (upd.meta?.changes === 0) {
    // Usually a redelivery of a payment already recorded — nothing to do, and
    // no second email. But the row may also have LEFT 'pending' some other way:
    // the owner cancelled the order while the customer still had Razorpay open,
    // and the payment then went through. That is money received with nothing in
    // the shop saying so, so the payment id is kept and the owner is told.
    const cur = await env.DB.prepare(
      `SELECT status, paid_at FROM orders WHERE id = ?`
    ).bind(order.id).first();
    // paid_at IS NULL: never marked paid. An order that was paid and cancelled
    // afterwards is the owner's own doing and needs no alarm on a redelivery.
    if (cur && ["cancelled", "failed"].includes(cur.status) && !cur.paid_at && payment.id) {
      await env.DB.prepare(
        `UPDATE orders SET rzp_payment_id = COALESCE(rzp_payment_id, ?) WHERE id = ?`
      ).bind(payment.id, order.id).run();
      // Alert ONCE per payment. The claim is its own row rather than the payment
      // id on the order, because the browser's /api/orders/verify call stores
      // that id too and often lands first — which would read here as "already
      // handled" and silence the alert in exactly the case it exists for.
      const claim = await env.DB.prepare(
        `INSERT OR IGNORE INTO webhook_events (event_id, event_type, received_at)
         VALUES (?,?,?)`
      ).bind(`closed-paid:${payment.id}`, "order.paid.closed", now()).run();
      if (claim.meta?.changes) {
        console.error("payment received for a closed order", order.receipt, cur.status);
        alertUnmatchedPayment(env, ctx, {
          reason: `Order ${order.receipt} is marked "${cur.status}", but Razorpay reports it paid. `
            + `It was not moved to paid and the customer was sent no confirmation: `
            + `refund the payment, or fulfil the order by hand.`,
          receipt: order.receipt, rzpOrder, payment, closedOrder: true,
        });
      }
    }
    return;
  }

  // Count the coupon HERE, not at order creation. Most orders never reach paid
  // (abandoned checkouts, cancelled payments), so counting earlier would let
  // people who never bought anything burn through a limited code.
  //
  // Inside the changes===0 guard above, so a webhook redelivery cannot reach
  // this — and recordRedemption is independently idempotent via the UNIQUE index
  // on coupon_redemptions(order_id), because relying on one guard for money is
  // one guard too few.
  //
  // Caught, for the reason given at the top: the order IS paid by now, so a
  // failure here must not throw past the confirmation email and the invoice. A
  // missed count is logged with what is needed to put it right by hand.
  if (order.coupon_code) {
    try {
      await recordRedemption(env, {
        couponCode: order.coupon_code,
        orderId: order.id,
        email: order.cust_email,
        userId: order.user_id,
      });
    } catch (e) {
      console.error("coupon redemption not recorded", order.receipt, order.coupon_code, e?.message || e);
    }
  }

  const paid = { ...order, status: "paid", rzp_payment_id: payment.id || order.rzp_payment_id };
  notifyPaid(env, ctx, paid, items || []);
}

// Receipt to the customer, notification to Aswin, invoice raised — the three
// things that happen when money lands.
//
// EXTRACTED so a quotation payment takes the identical path. It used to be inline
// in handleOrderPaid, and a second copy for payment links is exactly how the two
// drift until one of them quietly stops invoicing.
//
// The caller is responsible for having established that this is the FIRST time
// this order has been paid — every guard against emailing twice lives upstream,
// in handleOrderPaid's `changes === 0` check and handleQuotePaid's `order_id`
// check.
function notifyPaid(env, ctx, paid, items) {
  const owner = env.OWNER_EMAIL || "aswin@aswincloud.com";

  ctx.waitUntil(Promise.all([
    sendEmail(env, {
      to: paid.cust_email,
      bcc: ownerCopy(env),
      replyTo: owner,
      subject: `Order confirmed — ${paid.receipt}`,
      html: orderCustomerEmail(env, paid, items),
      text: `Payment received. Your order ${paid.receipt} is confirmed.\n`,
    }).then((r) => { if (!r.ok) console.error("customer order email failed", r.status, r.error); }),

    // A custom keychain's print file is NOT built here: this runs inside the
    // payment webhook on the free plan's 10 ms CPU budget, and a .3mf takes
    // 50-300 ms — a kill here would also lose the customer's confirmation and
    // the invoice. The email says which lines have one; the dashboard builds it.
    sendEmail(env, {
      to: owner,
      replyTo: paid.cust_email,
      subject: `💰 New paid order — ${paid.receipt}`,
      html: orderOwnerEmail(env, paid, items),
      text: `New paid order ${paid.receipt} from ${paid.cust_name} <${paid.cust_email}>\n`,
    }).then((r) => { if (!r.ok) console.error("owner order email failed", r.status, r.error); }),

    // Raise the invoice at invoicer.aswincloud.com. The email above is a
    // receipt; this is the document with a number on it.
    //
    // Sits inside the changes===0 guard along with everything else here, so a
    // redelivered webhook does not re-invoice — belt and braces with the UNIQUE
    // index on invoices(source_ref) at the other end, because one guard is one
    // guard too few when the failure mode is emailing a customer twice.
    //
    // sendOrderInvoice never throws (see the note at the top of invoicing.js):
    // an invoicing outage must not fail this webhook and trigger Razorpay
    // retries on a payment that already succeeded.
    sendOrderInvoice(env, paid, items),
  ]));
}

// ── owner alerts for unpaid checkouts ──────────────────────────────
async function sendPendingMail(env, order, items, reason) {
  // Same fallback as the paid-order and unmatched-payment owner emails.
  const to = String(env.OWNER_EMAIL || "aswin@aswincloud.com").split(",")[0].trim();
  if (!env.RESEND_API_KEY) return;
  const m = pendingCheckoutOwnerEmail(env, order, items, { reason });
  const r = await sendEmail(env, { to, subject: m.subject, html: m.html, text: m.text }).catch((e) => ({ ok: false, error: e?.message }));
  if (r && r.ok === false) console.error(reason ? "failed-payment email failed" : "checkout-started email failed", order.receipt, r.error);
}

export async function notifyPendingCheckout(env, order, items) {
  return sendPendingMail(env, order, items, "");
}

// payment.failed carries the Razorpay order id; the shop's own row gives the
// customer and items. Not ours (a quote link, the invoicer's /pay) → nothing.
// Not pending any more (paid on a retry before this arrived) → nothing.
export async function notifyFailedPayment(env, payment) {
  if (!payment?.order_id) return;
  const order = await env.DB.prepare(`SELECT * FROM orders WHERE rzp_order_id = ?`).bind(payment.order_id).first();
  if (!order || order.status !== "pending") return;
  const { results } = await env.DB.prepare(
    `SELECT name, qty FROM order_items WHERE order_id = ? ORDER BY pos`).bind(order.id).all();
  const reason = [payment.error_description, payment.method ? `(${payment.method}${payment.wallet ? " " + payment.wallet : ""})` : ""]
    .filter(Boolean).join(" ") || "Payment attempt failed";
  return sendPendingMail(env, order, results || [], reason);
}
