# Ticket site

A single-event ticket shop with Stripe Checkout, PDF e-tickets with QR codes, email delivery, and a door scanner.

## Run it locally

1. Install Node 22.5 or newer, then run `npm install`.
2. Copy `.env.example` to `.env` and fill it in (see below).
3. Edit `event.json` with your event name, date, venue, currency, and ticket tiers (price and capacity).
4. In a second terminal, forward Stripe webhooks: `stripe listen --forward-to localhost:3000/api/webhook`. Copy the `whsec_...` it prints into `STRIPE_WEBHOOK_SECRET`.
5. `npm start`, then open http://localhost:3000.

Test with Stripe test keys and the card `4242 4242 4242 4242` (any future expiry, any CVC).

## What you need to set up

- **Stripe account.** Put the secret key in `STRIPE_SECRET_KEY`. For production, add a webhook endpoint at `https://YOUR-SITE/api/webhook` that sends `checkout.session.completed`, `checkout.session.async_payment_succeeded`, and `checkout.session.expired`, and use its signing secret.
- **Email (optional but recommended).** Any SMTP provider works (Resend, SendGrid, Gmail app password). Without it, customers can still download tickets from the success page.
- **Secrets.** Set `TICKET_SECRET` (signs the QR codes; keep it the same for the life of the event) and `ADMIN_PASSWORD` (door scanner).

## How it works

- Prices and availability come from `event.json` on the server. The browser cannot change a price.
- When someone starts checkout, their tickets are held for 31 minutes so the last ones cannot be sold twice. Abandoned checkouts release automatically.
- After payment, the Stripe webhook creates the tickets and emails a PDF. Handling is idempotent, so webhook retries never create duplicate tickets.
- Each QR code holds a ticket ID plus a signature. Forged codes are rejected, and each real ticket works once.
- Card details are entered on Stripe's page. They never touch your server.

## Door scanner

Open `/scan.html` on a phone, enter the `ADMIN_PASSWORD`, and scan QR codes with the camera (Chrome on Android) or type the code printed under the QR. Green means let them in, amber means the ticket was already used, red means invalid.

## Deploying

Needs a host that runs Node and keeps a disk: Render, Railway, Fly.io, or a small VPS. Put it behind HTTPS (Stripe requires it for live webhooks), set `BASE_URL` to your public address, and back up `data/tickets.db`, which holds all orders and tickets.

## Before you take real money

- Switch to live Stripe keys and add the live webhook.
- Do a real small purchase and scan the ticket.
- Add your refund policy and terms to the page, and check what local rules apply to ticket sales where you operate.
