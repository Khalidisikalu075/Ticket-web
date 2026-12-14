const $ = (id) => document.getElementById(id);
const qty = {}; // tierId -> quantity
let event = null;

const money = (n) =>
  new Intl.NumberFormat(undefined, { style: 'currency', currency: event.currency.toUpperCase() }).format(n);

async function load() {
  if (new URLSearchParams(location.search).get('cancelled')) $('notice').hidden = false;
  const res = await fetch('/api/event');
  event = await res.json();
  document.title = `${event.name} tickets`;
  $('name').textContent = event.name;
  $('tagline').textContent = event.tagline;
  $('about').textContent = event.description;
  const d = new Date(event.date);
  $('when').innerHTML = `${d.toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' })}<small>${d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}</small>`;
  $('where').innerHTML = `${event.venue}<small>${event.address}</small>`;
  render();
}

function render() {
  $('tiers').innerHTML = '';
  for (const t of event.tiers) {
    qty[t.id] = qty[t.id] || 0;
    const max = Math.min(t.remaining, event.maxPerOrder);
    const li = document.createElement('li');
    li.className = 'stub' + (t.remaining === 0 ? ' soldout' : '');
    const low = t.remaining > 0 && t.remaining <= 10 ? `<div class="left">Only ${t.remaining} left</div>` : '';
    li.innerHTML = `
      <div class="info"><h3></h3><p></p>${low}</div>
      <div class="buy">
        <div class="price">${money(t.price)}</div>
        ${t.remaining === 0
          ? '<div class="soldtag">Sold out</div>'
          : `<div class="stepper">
               <button type="button" data-d="-1" aria-label="Remove one"></button>
               <output aria-live="polite">0</output>
               <button type="button" data-d="1" aria-label="Add one"></button>
             </div>`}
      </div>`;
    li.querySelector('h3').textContent = t.name;
    li.querySelector('p').textContent = t.description;
    if (t.remaining > 0) {
      const [minus, plus] = li.querySelectorAll('button');
      minus.textContent = '−';
      plus.textContent = '+';
      const out = li.querySelector('output');
      const update = () => {
        out.textContent = qty[t.id];
        minus.disabled = qty[t.id] <= 0;
        plus.disabled = qty[t.id] >= max || totalCount() >= event.maxPerOrder;
        summary();
      };
      li.addEventListener('click', (e) => {
        const b = e.target.closest('button');
        if (!b) return;
        qty[t.id] = Math.max(0, Math.min(max, qty[t.id] + Number(b.dataset.d)));
        document.querySelectorAll('.stub').forEach((s) => s._update && s._update());
      });
      li._update = update;
      update();
    }
    $('tiers').append(li);
  }
  summary();
}

const totalCount = () => Object.values(qty).reduce((a, b) => a + b, 0);
function summary() {
  const n = totalCount();
  const sum = event.tiers.reduce((a, t) => a + (qty[t.id] || 0) * t.price, 0);
  $('count').textContent = n ? `${n} ticket${n > 1 ? 's' : ''}` : 'No tickets selected';
  $('total').textContent = n ? money(sum) : '';
  $('pay').disabled = n === 0;
}

$('bar').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('err').textContent = '';
  $('pay').disabled = true;
  $('pay').textContent = 'Opening checkout';
  try {
    const res = await fetch('/api/checkout', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: $('email').value,
        items: event.tiers.filter((t) => qty[t.id] > 0).map((t) => ({ tierId: t.id, quantity: qty[t.id] })),
      }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Something went wrong.');
    location.href = data.url;
  } catch (err) {
    $('err').textContent = err.message;
    $('pay').textContent = 'Pay securely';
    $('pay').disabled = false;
    // refresh availability in case someone else bought the last ones
    const fresh = await (await fetch('/api/event')).json();
    event = fresh;
    for (const t of event.tiers) qty[t.id] = Math.min(qty[t.id] || 0, t.remaining);
    render();
  }
});

load();
