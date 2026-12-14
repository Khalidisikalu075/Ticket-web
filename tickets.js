const crypto = require('crypto');
const PDFDocument = require('pdfkit');
const QRCode = require('qrcode');
const db = require('./db');
const { event, tierById } = require('./inventory');

const SECRET = process.env.TICKET_SECRET || 'dev-secret-change-me';

// QR payload = ticketId.signature, so forged codes are rejected at the door.
function sign(ticketId) {
  return crypto.createHmac('sha256', SECRET).update(ticketId).digest('hex').slice(0, 16);
}
function qrPayload(ticketId) {
  return `${ticketId}.${sign(ticketId)}`;
}
function verifyPayload(payload) {
  const [id, sig] = String(payload || '').trim().split('.');
  if (!id || !sig) return null;
  const expected = sign(id);
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  return id;
}

function createTicketsForOrder(orderId, holderName) {
  const existing = db.prepare('SELECT id FROM tickets WHERE order_id = ?').all(orderId);
  if (existing.length) return; // webhook retries are idempotent
  const items = db.prepare('SELECT tier_id, quantity FROM order_items WHERE order_id = ?').all(orderId);
  const insert = db.prepare(
    'INSERT INTO tickets (id, order_id, tier_id, holder_name, created_at) VALUES (?,?,?,?,?)'
  );
  for (const item of items) {
    for (let i = 0; i < item.quantity; i++) {
      const id = crypto.randomBytes(8).toString('hex').toUpperCase();
      insert.run(id, orderId, item.tier_id, holderName || null, Date.now());
    }
  }
}

function fmtDate(iso) {
  return new Date(iso).toLocaleString('en-US', {
    weekday: 'long', year: 'numeric', month: 'long', day: 'numeric',
    hour: 'numeric', minute: '2-digit',
  });
}

// One PDF, one page per ticket.
async function buildPdf(orderId) {
  const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId);
  const tickets = db.prepare('SELECT * FROM tickets WHERE order_id = ? ORDER BY rowid').all(orderId);
  const doc = new PDFDocument({ size: [595, 330], margin: 0, autoFirstPage: false });
  const chunks = [];
  doc.on('data', (c) => chunks.push(c));
  const done = new Promise((resolve) => doc.on('end', () => resolve(Buffer.concat(chunks))));

  for (const t of tickets) {
    const tier = tierById[t.tier_id];
    const qr = await QRCode.toBuffer(qrPayload(t.id), { margin: 1, width: 400 });
    doc.addPage();
    doc.rect(0, 0, 595, 330).fill('#ffffff');
    doc.rect(0, 0, 595, 70).fill('#111827');
    doc.fillColor('#ffffff').fontSize(24).font('Helvetica-Bold').text(event.name, 30, 24, { width: 535 });

    doc.fillColor('#111827').fontSize(11).font('Helvetica');
    doc.text('DATE & TIME', 30, 95).font('Helvetica-Bold').fontSize(14).text(fmtDate(event.date), 30, 110, { width: 330 });
    doc.font('Helvetica').fontSize(11).text('VENUE', 30, 150);
    doc.font('Helvetica-Bold').fontSize(14).text(event.venue, 30, 165, { width: 330 });
    doc.font('Helvetica').fontSize(10).fillColor('#4b5563').text(event.address, 30, 185, { width: 330 });

    doc.fillColor('#111827').font('Helvetica').fontSize(11).text('TICKET TYPE', 30, 225);
    doc.font('Helvetica-Bold').fontSize(16).text(tier ? tier.name : t.tier_id, 30, 240);
    doc.font('Helvetica').fontSize(10).fillColor('#4b5563')
      .text(`Ticket ${t.id}  ·  ${order.name || order.email || ''}`, 30, 275, { width: 330 });

    doc.moveTo(385, 90).lineTo(385, 300).dash(4, { space: 4 }).strokeColor('#9ca3af').stroke().undash();
    doc.image(qr, 410, 95, { width: 150 });
    doc.fillColor('#4b5563').fontSize(9).text('Scan at the entrance', 410, 252, { width: 150, align: 'center' });
    doc.fontSize(9).text('One entry per ticket', 410, 266, { width: 150, align: 'center' });
    // Full code in text, so door staff can type it if a QR will not scan
    doc.font('Courier').fontSize(7).text(qrPayload(t.id), 400, 290, { width: 170, align: 'center' });
  }
  doc.end();
  return done;
}

module.exports = { createTicketsForOrder, buildPdf, verifyPayload, qrPayload };
