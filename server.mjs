import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const PORT = Number(process.env.PORT || 3000);
const STRIPE_SECRET_KEY = (process.env.STRIPE_SECRET_KEY || '').trim();
const NOCTRA_WEBHOOK_URL = (process.env.NOCTRA_WEBHOOK_URL || '').trim();
const GOAL_MXN = 50000;
const BASE_RAISED_MXN = 11500; // 23% initial progress
const confirmedOrders = new Map();

function recordConfirmedPayment(orderId, amountMinor) {
  if (!orderId || !Number.isFinite(amountMinor) || amountMinor <= 0) return;
  if (!confirmedOrders.has(orderId)) {
    confirmedOrders.set(orderId, amountMinor / 100);
  }
}

function getProgressData() {
  let added = 0;
  for (const v of confirmedOrders.values()) added += v;
  const raisedMxn = Math.round((BASE_RAISED_MXN + added) * 100) / 100;
  const pct = Math.min(100, Math.round((raisedMxn / GOAL_MXN) * 1000) / 10);
  const remainingMxn = Math.max(0, Math.round((GOAL_MXN - raisedMxn) * 100) / 100);
  return { raisedMxn, goalMxn: GOAL_MXN, pct, remainingMxn };
}

app.use(express.json({ limit: '256kb' }));
app.use(express.static(path.join(__dirname, 'public'), { extensions: ['html'] }));

app.get('/health', (_req, res) => {
  res.status(200).json({
    ok: true,
    stripeConfigured: Boolean(STRIPE_SECRET_KEY),
    noctraConfigured: Boolean(NOCTRA_WEBHOOK_URL),
  });
});

function mapStripeMethodToNoctra(stripeMethod) {
  const m = String(stripeMethod || '').toLowerCase();
  if (m === 'oxxo') return 'oxxo';
  if (m === 'customer_balance' || m === 'mx_bank_transfer') return 'spei';
  if (m === 'card' || m === 'link') return 'credit_card';
  return 'other';
}

let cachedMethods = null;
let cachedMethodsAt = 0;

async function getStripePaymentMethods() {
  const now = Date.now();
  if (cachedMethods && now - cachedMethodsAt < 60_000) {
    return cachedMethods;
  }

  const fallback = {
    methods: [
      { id: 'card', label: 'Tarjeta', sub: 'Crédito / Débito' },
      { id: 'oxxo', label: 'OXXO', sub: 'Pago en efectivo' },
    ],
    wallets: ['Apple Pay', 'Google Pay'],
  };

  if (!STRIPE_SECRET_KEY) return fallback;

  try {
    const res = await fetch('https://api.stripe.com/v1/payment_method_configurations?is_default=true', {
      headers: { Authorization: `Bearer ${STRIPE_SECRET_KEY}` },
    });
    const data = await res.json();
    const pmc = data?.data?.[0];
    if (!res.ok || !pmc) return fallback;

    const isOn = (key) => Boolean(pmc[key]?.available && pmc[key]?.display_preference?.value === 'on');
    const methods = [];
    if (isOn('card')) methods.push({ id: 'card', label: 'Tarjeta', sub: 'Crédito / Débito' });
    methods.push({ id: 'oxxo', label: 'OXXO', sub: 'Pago en efectivo' });

    const wallets = [];
    if (isOn('apple_pay')) wallets.push('Apple Pay');
    if (isOn('google_pay')) wallets.push('Google Pay');

    if (!methods.length) return fallback;

    cachedMethods = { methods, wallets };
    cachedMethodsAt = now;
    return cachedMethods;
  } catch (err) {
    console.error('PMC fetch error:', err.message);
    return fallback;
  }
}

app.get('/api/payment-methods', async (_req, res) => {
  const info = await getStripePaymentMethods();
  res.json(info);
});

app.get('/api/progress', (_req, res) => {
  res.json(getProgressData());
});

async function notifyNoctra({
  event,
  orderId,
  amountMinor,
  currency = 'MXN',
  paymentMethod,
  name,
  email,
  phone,
  tracking = {},
}) {
  if (!NOCTRA_WEBHOOK_URL) return { skipped: true };
  const payload = {
    event,
    order_id: orderId,
    amount_minor: amountMinor,
    currency: currency.toUpperCase(),
    payment_method: paymentMethod,
    product_id: 'apoyo-lucas-checkout',
    product_name: 'Apoyo para el tratamiento de Lucas',
    customer_name: name || undefined,
    email: email || undefined,
    phone: phone || undefined,
    occurred_at: new Date().toISOString(),
    ...tracking,
  };
  try {
    const res = await fetch(NOCTRA_WEBHOOK_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    return { ok: res.ok, status: res.status };
  } catch (err) {
    console.error('Noctra webhook error:', err.message);
    return { ok: false, error: err.message };
  }
}

async function createStripeCustomer({ name, email, phone }) {
  const params = new URLSearchParams();
  params.append('name', name || 'Apoyo Lucas');
  if (email) params.append('email', email);
  if (phone) params.append('phone', phone);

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

async function createOxxoPaymentIntent({ customerId, amountCentavos, name, email, metadata }) {
  const params = new URLSearchParams();
  params.append('amount', String(amountCentavos));
  params.append('currency', 'mxn');
  params.append('customer', customerId);
  params.append('payment_method_types[0]', 'oxxo');
  params.append('confirm', 'true');
  params.append('description', 'Apoyo para el tratamiento de Lucas');
  params.append('payment_method_data[type]', 'oxxo');
  params.append('payment_method_data[billing_details][name]', name || 'Apoyo Lucas');
  params.append('payment_method_data[billing_details][email]', email || 'apoyo@lucas.mx');

  for (const [k, v] of Object.entries(metadata || {})) {
    if (v) params.append(`metadata[${k}]`, String(v).slice(0, 450));
  }

  const res = await fetch('https://api.stripe.com/v1/payment_intents', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${STRIPE_SECRET_KEY}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: params,
  });
  const data = await res.json();
  if (!res.ok || !data?.next_action?.oxxo_display_details?.number) {
    throw new Error(data?.error?.message || 'No se pudo generar la ficha OXXO.');
  }
  return data;
}

async function createCheckoutSession({ customerId, amountCentavos, origin, preferredMethod, metadata }) {
  const params = new URLSearchParams();
  params.append('mode', 'payment');
  params.append('submit_type', 'donate');
  params.append('locale', 'es-419');
  params.append('adaptive_pricing[enabled]', 'false');
  params.append('customer', customerId);

  const finalTypes =
    preferredMethod === 'oxxo'
      ? ['oxxo', 'card', 'customer_balance']
      : ['card', 'oxxo', 'customer_balance'];
  finalTypes.forEach((m, idx) => params.append(`payment_method_types[${idx}]`, m));

  params.append('payment_method_options[customer_balance][funding_type]', 'bank_transfer');
  params.append('payment_method_options[customer_balance][bank_transfer][type]', 'mx_bank_transfer');

  params.append('line_items[0][price_data][currency]', 'mxn');
  params.append('line_items[0][price_data][product_data][name]', 'Apoyo para el tratamiento de Lucas');
  params.append('line_items[0][price_data][product_data][description]', 'Ayuda directa para oxígeno y medicamentos de Lucas');
  params.append('line_items[0][price_data][unit_amount]', String(amountCentavos));
  params.append('line_items[0][quantity]', '1');

  for (const [k, v] of Object.entries(metadata || {})) {
    if (v) params.append(`metadata[${k}]`, String(v).slice(0, 450));
  }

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
    if (!Number.isFinite(rawAmount) || rawAmount < 10 || rawAmount > 100000) {
      return res.status(400).json({ error: 'Ingresa un monto válido de al menos $10 MXN.' });
    }

    const amountCentavos = Math.round(rawAmount * 100);
    const donorName = typeof req.body?.name === 'string' ? req.body.name.trim().slice(0, 80) : '';
    const donorEmail = typeof req.body?.email === 'string' ? req.body.email.trim().slice(0, 120) : '';
    const donorPhone = typeof req.body?.phone === 'string' ? req.body.phone.trim().slice(0, 30) : '';
    const preferredMethod = typeof req.body?.method === 'string' ? req.body.method : 'card';

    const tracking = {};
    const rawTracking = req.body?.tracking && typeof req.body.tracking === 'object' ? req.body.tracking : {};
    for (const key of ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term', 'fbclid', 'ad_id', 'campaign_id', 'sck', 'src']) {
      if (typeof rawTracking[key] === 'string' && rawTracking[key].trim()) {
        tracking[key] = rawTracking[key].trim().slice(0, 400);
      }
    }

    const proto = (req.headers['x-forwarded-proto'] || req.protocol || 'https').toString().split(',')[0].trim();
    const host = (req.headers['x-forwarded-host'] || req.headers.host || 'localhost:' + PORT).toString().split(',')[0].trim();
    const origin = `${proto}://${host}`;

    const customerId = await createStripeCustomer({ name: donorName, email: donorEmail, phone: donorPhone });

    if (preferredMethod === 'oxxo') {
      const pi = await createOxxoPaymentIntent({
        customerId,
        amountCentavos,
        name: donorName,
        email: donorEmail,
        metadata: {
          ...tracking,
          preferred_method: 'oxxo',
          donor_name: donorName,
          donor_email: donorEmail,
          donor_phone: donorPhone,
        },
      });

      notifyNoctra({
        event: 'purchase_pending',
        orderId: pi.id,
        amountMinor: amountCentavos,
        currency: 'MXN',
        paymentMethod: 'oxxo',
        name: donorName,
        email: donorEmail,
        phone: donorPhone,
        tracking,
      }).catch(() => {});

      return res.json({ url: `${origin}/oxxo.html?pi=${encodeURIComponent(pi.id)}`, id: pi.id });
    }

    const session = await createCheckoutSession({
      customerId,
      amountCentavos,
      origin,
      preferredMethod,
      metadata: {
        ...tracking,
        preferred_method: preferredMethod,
        donor_phone: donorPhone,
      },
    });

    notifyNoctra({
      event: 'purchase_pending',
      orderId: session.id,
      amountMinor: amountCentavos,
      currency: 'MXN',
      paymentMethod: mapStripeMethodToNoctra(preferredMethod === 'spei' ? 'customer_balance' : preferredMethod),
      name: donorName,
      email: donorEmail,
      phone: donorPhone,
      tracking,
    }).catch(() => {});

    return res.json({ url: session.url, id: session.id });
  } catch (err) {
    console.error('Checkout error:', err);
    return res.status(500).json({ error: err.message || 'Error al procesar el pago.' });
  }
});

app.get('/api/oxxo-voucher', async (req, res) => {
  try {
    const piId = typeof req.query?.pi === 'string' ? req.query.pi.trim() : '';
    if (!piId || !piId.startsWith('pi_')) {
      return res.status(400).json({ error: 'Referencia OXXO inválida.' });
    }
    const r = await fetch(`https://api.stripe.com/v1/payment_intents/${encodeURIComponent(piId)}`, {
      headers: { Authorization: `Bearer ${STRIPE_SECRET_KEY}` },
    });
    const pi = await r.json();
    if (!r.ok) {
      return res.status(404).json({ error: 'Ficha OXXO no encontrada.' });
    }
    const details = pi.next_action?.oxxo_display_details || {};
    const paid = pi.status === 'succeeded';
    if (paid) {
      recordConfirmedPayment(pi.id, pi.amount_received ?? pi.amount ?? 0);
    }
    return res.json({
      id: pi.id,
      number: details.number || '',
      expiresAfter: details.expires_after || null,
      amountMxn: (pi.amount || 0) / 100,
      paid,
      status: pi.status,
    });
  } catch (err) {
    console.error('OXXO voucher error:', err);
    return res.status(500).json({ error: 'No se pudo cargar la ficha OXXO.' });
  }
});

app.get('/api/checkout-status', async (req, res) => {
  try {
    const sessionId = typeof req.query?.session_id === 'string' ? req.query.session_id.trim() : '';
    if (!sessionId || !sessionId.startsWith('cs_')) {
      return res.status(400).json({ error: 'session_id inválido.' });
    }

    const sRes = await fetch(`https://api.stripe.com/v1/checkout/sessions/${encodeURIComponent(sessionId)}?expand[]=payment_intent`, {
      headers: { Authorization: `Bearer ${STRIPE_SECRET_KEY}` },
    });
    const session = await sRes.json();
    if (!sRes.ok) {
      return res.status(404).json({ error: 'Sesión no encontrada.' });
    }

    const paid = session.payment_status === 'paid';
    if (paid) {
      recordConfirmedPayment(session.id, session.amount_total ?? 0);
    }
    const pmType = session.payment_intent?.payment_method_types?.[0] || session.metadata?.preferred_method || 'card';
    const tracking = {};
    for (const key of ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term', 'fbclid', 'ad_id', 'campaign_id', 'sck', 'src']) {
      if (session.metadata?.[key]) tracking[key] = session.metadata[key];
    }

    await notifyNoctra({
      event: paid ? 'purchase_approved' : 'purchase_pending',
      orderId: session.id,
      amountMinor: session.amount_total ?? 0,
      currency: session.currency || 'mxn',
      paymentMethod: mapStripeMethodToNoctra(pmType),
      name: session.customer_details?.name || '',
      email: session.customer_details?.email || '',
      phone: session.customer_details?.phone || session.metadata?.donor_phone || '',
      tracking,
    });

    return res.json({
      paid,
      paymentStatus: session.payment_status,
      amountMxn: (session.amount_total || 0) / 100,
      method: mapStripeMethodToNoctra(pmType),
    });
  } catch (err) {
    console.error('Status check error:', err);
    return res.status(500).json({ error: 'No se pudo verificar el pago.' });
  }
});

app.post('/api/stripe-webhook', async (req, res) => {
  try {
    const evt = req.body;
    const type = evt?.type;
    const session = evt?.data?.object;
    if (
      (type === 'checkout.session.completed' || type === 'checkout.session.async_payment_succeeded') &&
      session?.id
    ) {
      const paid = session.payment_status === 'paid' || type === 'checkout.session.async_payment_succeeded';
      if (paid) {
        recordConfirmedPayment(session.id, session.amount_total ?? 0);
      }
      const pmType = session.payment_method_types?.[0] || session.metadata?.preferred_method || 'card';
      const tracking = {};
      for (const key of ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term', 'fbclid', 'ad_id', 'campaign_id', 'sck', 'src']) {
        if (session.metadata?.[key]) tracking[key] = session.metadata[key];
      }
      await notifyNoctra({
        event: paid ? 'purchase_approved' : 'purchase_pending',
        orderId: session.id,
        amountMinor: session.amount_total ?? 0,
        currency: session.currency || 'mxn',
        paymentMethod: mapStripeMethodToNoctra(pmType),
        name: session.customer_details?.name || '',
        email: session.customer_details?.email || '',
        phone: session.customer_details?.phone || session.metadata?.donor_phone || '',
        tracking,
      });
    } else if (type === 'payment_intent.succeeded' && session?.id) {
      const pi = session;
      recordConfirmedPayment(pi.id, pi.amount_received ?? pi.amount ?? 0);
      const pmType = pi.payment_method_types?.[0] || pi.metadata?.preferred_method || 'oxxo';
      const tracking = {};
      for (const key of ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term', 'fbclid', 'ad_id', 'campaign_id', 'sck', 'src']) {
        if (pi.metadata?.[key]) tracking[key] = pi.metadata[key];
      }
      await notifyNoctra({
        event: 'purchase_approved',
        orderId: pi.id,
        amountMinor: pi.amount_received ?? pi.amount ?? 0,
        currency: pi.currency || 'mxn',
        paymentMethod: mapStripeMethodToNoctra(pmType),
        name: pi.metadata?.donor_name || '',
        email: pi.metadata?.donor_email || '',
        phone: pi.metadata?.donor_phone || '',
        tracking,
      });
    }
    res.status(200).json({ received: true });
  } catch (err) {
    console.error('Stripe webhook error:', err);
    res.status(500).json({ error: 'Webhook error' });
  }
});

app.get('*', (_req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`apoyo-lucas-checkout listening on ${PORT}`);
});
