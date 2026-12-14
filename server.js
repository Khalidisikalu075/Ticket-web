require('dotenv').config();
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const Stripe = require('stripe');

const db = require('./lib/db');
const { event, tierById, availability, soldAndHeld } = require('./lib/inventory');
const { createTicketsForOrder, buildPdf, verifyPayload } = require('./lib/tickets');
const { sendTicketEmail } = require('./lib/email');

const PORT = Number(process.env.PORT || 3000);
const BASE_URL = (process.env.BASE_URL || `http://localhost:${PORT}`).replace(/\/$/, '');
const HOLD_MINUTES = 31; // Stripe requires a Checkout Session to live at least 30 minutes

if (!process.env.STRIPE_SECRET_KEY) {
  console.warn('WARNING: STRIPE_SECRET_KEY is not set. Copy .env.example to .env and fill it in.');
}
const stripe = new Stripe(process.env.STRIPE_SECRET_KEY || 'sk_test_missing');

const app = express();

// ---------- Stripe webhook (needs the raw body, so it is registered before express.json) ----------
app.post('/api/webhook', express.raw({ type: 'application/json' }), async (req, res) => {
  let evt;
  try {
    evt = stripe.webhooks.constructEvent(req.body, req.headers['stripe-signature'], process.env.STRIPE_WEBHOOK_SECRET);
  } catch (err) {
    console.error('Webhook signature check failed:', err.message);
    return res.status(400).send('Bad signature');
  }
  try {
    if (evt.type === 'checkout.session.completed' || evt.type === 'checkout.session.async_payment_succeeded') {
      await fulfill(evt.data.object);
    } else if (evt.type === 'checkout.session.expired') {
      db.prepare("UPDATE orders SET status = 'expired' WHERE stripe_session_id = ? AND status = 'pending'").run(evt.data.object.id);
    }
    res.json({ received: true });
  } catch (err) {
    console.error('Webhook handling failed:', err);
    res.status(500).send('Handler error'); // Stripe will retry
  }
});

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// ---------- Fulfilment: mark paid, create tickets, email them (idempotent) ----------
async function fulfill(session) {
  if (session.payment_status !== 'paid') return;
  const orderId = session.client_reference_id || session.metadata?.order_id;
  const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId);
  if (!order) throw new Error(`Unknown order ${orderId}`);
  if (order.status === 'paid') return;

  const email = session.customer_details?.email || session.customer_email || order.email;
  const name = session.customer_details?.name || order.name;
  db.prepare("UPDATE orders SET status = 'paid', email = ?, name = ?, amount_total = ? WHERE id = ?")
    .run(email || null, name || null, session.amount_total ?? null, orderId);
  createTicketsForOrder(orderId, name);

  try {
    await sendTicketEmail(db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId));
  } catch (err) {
    console.error('Email failed (tickets are still downloadable):', err.message);
  }
}

// ---------- Public API ----------
app.get('/api/event', (req, res) => {
  const { tiers, ...rest } = event;
  res.json({
    ...rest,
    tiers: availability().map(({ capacity, ...t }) => t),
  });
});

app.post('/api/checkout', async (req, res) => {
  try {
    const email = typeof req.body.email === 'string' ? req.body.email.trim().slice(0, 200) : '';
    const requested = Array.isArray(req.body.items) ? req.body.items : [];

    const items = [];
    let total = 0;
    for (const r of requested) {
      const tier = tierById[r.tierId];
      const qty = Number.isInteger(r.quantity) ? r.quantity : 0;
      if (!tier || qty < 1) continue;
      items.push({ tier, qty });
      total += qty;
    }
    if (!items.length) return res.status(400).json({ error: 'Choose at least one ticket.' });
    if (total > event.maxPerOrder) {
      return res.status(400).json({ error: `You can buy up to ${event.maxPerOrder} tickets per order.` });
    }

    // Availability check + reservation happen synchronously, so two buyers cannot take the last ticket.
    const orderId = crypto.randomUUID();
    const now = Date.now();
    const expiresAt = now + HOLD_MINUTES * 60 * 1000;
    for (const { tier, qty } of items) {
      const { paid, held } = soldAndHeld(tier.id, now);
      if (paid + held + qty > tier.capacity) {
        const left = Math.max(0, tier.capacity - paid - held);
        return res.status(409).json({ error: `Only ${left} "${tier.name}" ticket(s) left.` });
      }
    }
    db.prepare('INSERT INTO orders (id, email, status, created_at, expires_at) VALUES (?,?,?,?,?)')
      .run(orderId, email || null, 'pending', now, expiresAt);
    const insItem = db.prepare('INSERT INTO order_items (order_id, tier_id, quantity) VALUES (?,?,?)');
    for (const { tier, qty } of items) insItem.run(orderId, tier.id, qty);

    try {
      const session = await stripe.checkout.sessions.create({
        mode: 'payment',
        client_reference_id: orderId,
        metadata: { order_id: orderId },
        customer_email: /^\S+@\S+\.\S+$/.test(email) ? email : undefined,
        line_items: items.map(({ tier, qty }) => ({
          quantity: qty,
          price_data: {
            currency: event.currency,
            unit_amount: Math.round(tier.price * 100), // price always comes from event.json, never the browser
            product_data: { name: `${event.name} - ${tier.name}`, description: tier.description },
          },
        })),
        expires_at: Math.floor(expiresAt / 1000),
        success_url: `${BASE_URL}/success.html?order=${orderId}`,
        cancel_url: `${BASE_URL}/?cancelled=1`,
      });
      db.prepare('UPDATE orders SET stripe_session_id = ? WHERE id = ?').run(session.id, orderId);
      res.json({ url: session.url });
    } catch (err) {
      db.prepare("UPDATE orders SET status = 'expired' WHERE id = ?").run(orderId); // release the hold
      throw err;
    }
  } catch (err) {
    console.error('Checkout error:', err.message);
    res.status(500).json({ error: 'Could not start checkout. Please try again.' });
  }
});

// The success page polls this. If the webhook has not arrived yet, ask Stripe directly.
app.get('/api/order/:id', async (req, res) => {
  let order = db.prepare('SELECT * FROM orders WHERE id = ?').get(req.params.id);
  if (!order) return res.status(404).json({ error: 'Order not found' });
  if (order.status === 'pending' && order.stripe_session_id) {
    try {
      const session = await stripe.checkout.sessions.retrieve(order.stripe_session_id);
      if (session.payment_status === 'paid') {
        await fulfill(session);
        order = db.prepare('SELECT * FROM orders WHERE id = ?').get(order.id);
      }
    } catch (err) {
      console.error('Order lookup error:', err.message);
    }
  }
  const tickets = db.prepare('SELECT id, tier_id FROM tickets WHERE order_id = ? ORDER BY rowid').all(order.id);
  res.json({
    status: order.status,
    email: order.email,
    tickets: tickets.map((t) => ({ id: t.id, tier: tierById[t.tier_id]?.name || t.tier_id })),
  });
});

app.get('/api/order/:id/pdf', async (req, res) => {
  const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(req.params.id);
  if (!order || order.status !== 'paid') return res.status(404).send('Tickets not available');
  const pdf = await buildPdf(order.id);
  res.set({
    'Content-Type': 'application/pdf',
    'Content-Disposition': 'attachment; filename="tickets.pdf"',
  });
  res.send(pdf);
});

// ---------- Door scanner API ----------
const failures = new Map(); // ip -> { count, resetAt }
function adminAuth(req, res, next) {
  const ip = req.ip;
  const f = failures.get(ip);
  if (f && f.count >= 10 && Date.now() < f.resetAt) {
    return res.status(429).json({ error: 'Too many attempts. Wait a few minutes.' });
  }
  const given = Buffer.from(String(req.body.password || ''));
  const real = Buffer.from(process.env.ADMIN_PASSWORD || '');
  const ok = real.length > 0 && given.length === real.length && crypto.timingSafeEqual(given, real);
  if (!ok) {
    const cur = f && Date.now() < f.resetAt ? f : { count: 0, resetAt: Date.now() + 10 * 60 * 1000 };
    cur.count++;
    failures.set(ip, cur);
    return res.status(401).json({ error: 'Wrong password' });
  }
  next();
}

app.post('/api/admin/scan', adminAuth, (req, res) => {
  const id = verifyPayload(req.body.code);
  if (!id) return res.json({ result: 'invalid', message: 'Not a valid ticket' });
  const t = db.prepare(
    `SELECT t.*, o.status AS order_status FROM tickets t JOIN orders o ON o.id = t.order_id WHERE t.id = ?`
  ).get(id);
  if (!t || t.order_status !== 'paid') return res.json({ result: 'invalid', message: 'Ticket not found' });
  const tier = tierById[t.tier_id]?.name || t.tier_id;
  // Atomic: only the first scan flips used_at from NULL
  const upd = db.prepare('UPDATE tickets SET used_at = ? WHERE id = ? AND used_at IS NULL').run(Date.now(), id);
  if (upd.changes === 0) {
    return res.json({
      result: 'used', tier, holder: t.holder_name,
      message: `Already used at ${new Date(t.used_at).toLocaleTimeString()}`,
    });
  }
  res.json({ result: 'ok', tier, holder: t.holder_name, message: 'Valid. Let them in.' });
});

app.post('/api/admin/stats', adminAuth, (req, res) => {
  const rows = event.tiers.map((tier) => {
    const sold = db.prepare(
      `SELECT COUNT(*) AS n FROM tickets t JOIN orders o ON o.id = t.order_id WHERE t.tier_id = ? AND o.status = 'paid'`
    ).get(tier.id).n;
    const checkedIn = db.prepare(
      `SELECT COUNT(*) AS n FROM tickets WHERE tier_id = ? AND used_at IS NOT NULL`
    ).get(tier.id).n;
    return { tier: tier.name, capacity: tier.capacity, sold, checkedIn };
  });
  res.json({ rows });
});

// Release holds from abandoned checkouts
setInterval(() => {
  db.prepare("UPDATE orders SET status = 'expired' WHERE status = 'pending' AND expires_at < ?").run(Date.now());
}, 60 * 1000);

app.listen(PORT, () => console.log(`Ticket site running at ${BASE_URL}`));
