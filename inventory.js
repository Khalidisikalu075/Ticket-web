const db = require('./db');
const event = require('../event.json');

const tierById = Object.fromEntries(event.tiers.map((t) => [t.id, t]));

// Tickets sold (paid) plus tickets held by unexpired pending checkouts.
function soldAndHeld(tierId, now = Date.now()) {
  const paid = db
    .prepare(
      `SELECT COALESCE(SUM(oi.quantity),0) AS n FROM order_items oi
       JOIN orders o ON o.id = oi.order_id
       WHERE oi.tier_id = ? AND o.status = 'paid'`
    )
    .get(tierId).n;
  const held = db
    .prepare(
      `SELECT COALESCE(SUM(oi.quantity),0) AS n FROM order_items oi
       JOIN orders o ON o.id = oi.order_id
       WHERE oi.tier_id = ? AND o.status = 'pending' AND o.expires_at > ?`
    )
    .get(tierId, now).n;
  return { paid, held };
}

function availability() {
  return event.tiers.map((t) => {
    const { paid, held } = soldAndHeld(t.id);
    return { ...t, remaining: Math.max(0, t.capacity - paid - held) };
  });
}

module.exports = { event, tierById, availability, soldAndHeld };
