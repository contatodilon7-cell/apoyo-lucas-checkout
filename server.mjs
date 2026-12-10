import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const PORT = Number(process.env.PORT || 3000);
const STRIPE_SECRET_KEY = (process.env.STRIPE_SECRET_KEY || '').trim();

app.use(express.json({ limit: '100kb' }));
app.use(express.static(path.join(__dirname, 'public'), { extensions: ['html'] }));

app.get('/health', (_req, res) => {
  res.status(200).json({ ok: true, stripeConfigured: Boolean(STRIPE_SECRET_KEY) });
});

async function createStripeCustomer({ name, email }) {
  const params = new URLSearchParams();
  params.append('name', name || 'Apoyo Lucas');
  if (email) params.append('email', email);

  const res = await fetch('https://api.stripe.com/v1/customers', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${STRIPE_SECRET_KEY}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: params,
  });
  const data = await res.json();
  if (!res.ok) {
    throw new Error(data?.error?.message || 'No se pudo iniciar el cliente de pago.');
  }
  return data.id;
}

async function createCheckoutSession({ customerId, amountCentavos, origin, preferredMethod }) {
  const params = new URLSearchParams();
  params.append('mode', 'payment');
  params.append('locale', 'es-419');
  params.append('customer', customerId);

  const methods =
    preferredMethod === 'oxxo'
      ? ['oxxo', 'card', 'customer_balance']
      : preferredMethod === 'spei'
        ? ['customer_balance', 'card', 'oxxo']
        : ['card', 'oxxo', 'customer_balance'];

  methods.forEach((m, idx) => params.append(`payment_method_types[${idx}]`, m));
  params.append('payment_method_options[customer_balance][funding_type]', 'bank_transfer');
  params.append('payment_method_options[customer_balance][bank_transfer][type]', 'mx_bank_transfer');

  params.append('line_items[0][price_data][currency]', 'mxn');
  params.append('line_items[0][price_data][product_data][name]', 'Apoyo para el tratamiento de Lucas');
  params.append('line_items[0][price_data][product_data][description]', 'Ayuda directa para oxígeno y medicamentos de Lucas');
  params.append('line_items[0][price_data][unit_amount]', String(amountCentavos));
  params.append('line_items[0][quantity]', '1');

  params.append('success_url', `${origin}/gracias.html?session_id={CHECKOUT_SESSION_ID}`);
  params.append('cancel_url', `${origin}/?cancelado=1`);

  const res = await fetch('https://api.stripe.com/v1/checkout/sessions', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${STRIPE_SECRET_KEY}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: params,
  });
  const data = await res.json();
  if (!res.ok) {
    throw new Error(data?.error?.message || 'No se pudo generar el enlace de pago.');
  }
  return data;
}

app.post('/api/checkout', async (req, res) => {
  try {
    if (!STRIPE_SECRET_KEY) {
      return res.status(500).json({ error: 'Pago en línea no configurado.' });
    }

    const rawAmount = Number(req.body?.amountMxn);
    if (!Number.isFinite(rawAmount) || rawAmount < 20 || rawAmount > 100000) {
      return res.status(400).json({ error: 'Ingresa un monto válido entre $20 y $100,000 MXN.' });
    }

    const amountCentavos = Math.round(rawAmount * 100);
    const donorName = typeof req.body?.name === 'string' ? req.body.name.trim().slice(0, 80) : '';
    const donorEmail = typeof req.body?.email === 'string' ? req.body.email.trim().slice(0, 120) : '';
    const preferredMethod = typeof req.body?.method === 'string' ? req.body.method : 'card';

    const proto = (req.headers['x-forwarded-proto'] || req.protocol || 'https').toString().split(',')[0].trim();
    const host = (req.headers['x-forwarded-host'] || req.headers.host || 'localhost:' + PORT).toString().split(',')[0].trim();
    const origin = `${proto}://${host}`;

    const customerId = await createStripeCustomer({ name: donorName, email: donorEmail });
    const session = await createCheckoutSession({ customerId, amountCentavos, origin, preferredMethod });

    return res.json({ url: session.url, id: session.id });
  } catch (err) {
    console.error('Checkout error:', err);
    return res.status(500).json({ error: err.message || 'Error al procesar el pago.' });
  }
});

app.get('*', (_req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`apoyo-lucas-checkout listening on ${PORT}`);
});
