// /o/<token>: open Razorpay Checkout for the pending order, then confirm.
// The order id and amount come from the server-rendered data attribute.
(function () {
  const btn = document.getElementById('pay');
  const msg = document.getElementById('msg');
  if (!btn) return;
  const say = (t, cls) => { if (msg) { msg.textContent = t; msg.className = 'msg' + (cls ? ' ' + cls : ''); } };
  let cfg = {};
  try { cfg = JSON.parse(btn.dataset.cfg || '{}'); } catch { /* handled below: nothing to pay with */ }
  btn.addEventListener('click', () => {
    // checkout.js is a third-party script and can fail to load (offline, a
    // blocker). The button used to do nothing at all in that case; say so.
    if (typeof window.Razorpay !== 'function' || !cfg.order_id) {
      say('Payment couldn’t load. Check your connection and refresh this page to try again.', 'err');
      return;
    }
    btn.disabled = true;
    let rzp;
    try { rzp = build(); rzp.open(); }
    catch { btn.disabled = false; say('Payment couldn’t open. Please refresh this page and try again.', 'err'); }
  });
  function build() {
    const rzp = new window.Razorpay({
      key: cfg.key, order_id: cfg.order_id, amount: cfg.amount, currency: 'INR',
      name: 'AswinPrints', description: 'Order ' + cfg.receipt,
      prefill: { name: cfg.name, email: cfg.email, contact: cfg.contact },
      notes: { receipt: cfg.receipt }, theme: { color: '#ff6b00' },
      modal: { ondismiss() { btn.disabled = false; say('Payment cancelled — you can try again any time.'); } },
      async handler(r) {
        say('Confirming…');
        try {
          const res = await fetch('/api/orders/verify', { method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ razorpay_payment_id: r.razorpay_payment_id, razorpay_order_id: r.razorpay_order_id, razorpay_signature: r.razorpay_signature }) });
          if (!res.ok) throw new Error();
          const out = await res.json().catch(() => ({}));
          // Same thank-you page as a normal checkout (Google Ads counts it).
          if (typeof out.thanks === 'string' && /^\/thank-you\?t=[0-9a-f]{32}$/.test(out.thanks)) { location.replace(out.thanks); return; }
          btn.hidden = true;
          say('Payment received — thank you! You’ll get a confirmation by email and WhatsApp shortly.', 'ok');
        } catch {
          say('Your payment went through but we couldn’t confirm it here. Reference ' + (r.razorpay_payment_id || '') + ' — please email aswin@aswincloud.com.', 'err');
        }
      },
    });
    rzp.on('payment.failed', (e) => { btn.disabled = false; say((e?.error?.description || 'The payment did not go through.') + ' You can try again.', 'err'); });
    return rzp;
  }
})();
