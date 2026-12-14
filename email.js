const nodemailer = require('nodemailer');
const { event } = require('./inventory');
const { buildPdf } = require('./tickets');

let transporter = null;
function getTransporter() {
  if (!process.env.SMTP_HOST) return null;
  if (!transporter) {
    transporter = nodemailer.createTransport({
      host: process.env.SMTP_HOST,
      port: Number(process.env.SMTP_PORT || 587),
      secure: Number(process.env.SMTP_PORT) === 465,
      auth: process.env.SMTP_USER ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS } : undefined,
    });
  }
  return transporter;
}

async function sendTicketEmail(order) {
  const t = getTransporter();
  if (!t || !order.email) {
    console.log(`[email] skipped for order ${order.id} (SMTP not configured or no email)`);
    return;
  }
  const pdf = await buildPdf(order.id);
  const link = `${process.env.BASE_URL || 'http://localhost:3000'}/success.html?order=${order.id}`;
  await t.sendMail({
    from: process.env.MAIL_FROM || process.env.SMTP_USER,
    to: order.email,
    subject: `Your tickets for ${event.name}`,
    text: `Thanks for your order${order.name ? ', ' + order.name : ''}!\n\nYour e-tickets are attached as a PDF. Show the QR code on each ticket at the entrance.\n\nYou can also download them any time: ${link}\n`,
    html: `<p>Thanks for your order${order.name ? ', ' + order.name : ''}!</p><p>Your e-tickets are attached as a PDF. Show the QR code on each ticket at the entrance.</p><p><a href="${link}">Download your tickets again</a></p>`,
    attachments: [{ filename: `${event.name.replace(/[^\w ]/g, '')} tickets.pdf`, content: pdf }],
  });
  console.log(`[email] tickets sent to ${order.email}`);
}

module.exports = { sendTicketEmail };
