import { createClient } from '@supabase/supabase-js';
import Stripe from 'stripe';

// Reads a setting, tolerating stray spaces or quotes pasted in by accident
const clean = (value) => (value || '').trim().replace(/^["']|["']$/g, '').trim();
const env = (name) => {
  const value = clean(process.env[name]);
  if (!value) throw new Error(`Missing environment variable ${name}`);
  return value;
};
const optionalEnv = (name, fallback = '') => clean(process.env[name]) || fallback;

export const db = () =>
  createClient(env('SUPABASE_URL'), env('SUPABASE_SERVICE_ROLE_KEY'), {
    auth: { persistSession: false },
  });

export const stripe = () => new Stripe(env('STRIPE_SECRET_KEY'));

export const json = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });

// ---- Dates (pickup dates are plain calendar dates, e.g. "2026-11-14") ----
const asUtcDate = (isoDay) => new Date(`${isoDay}T00:00:00Z`);

export const dayLabel = (isoDay) =>
  new Intl.DateTimeFormat('en-GB', {
    weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC',
  }).format(asUtcDate(isoDay));

export const slotLabel = (hour) =>
  `${String(hour).padStart(2, '0')}:00–${String(hour + 1).padStart(2, '0')}:00`;

// Current date and hour in Lisbon, whatever the server's time zone or the season
export const lisbonNow = () => {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Europe/Lisbon', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', hourCycle: 'h23',
    }).formatToParts(new Date()).map((p) => [p.type, p.value]),
  );
  return { date: `${parts.year}-${parts.month}-${parts.day}`, hour: Number(parts.hour) };
};

export const addDays = (isoDay, n) => {
  const d = asUtcDate(isoDay);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

export const PICKUP_PUBLIC = 'Rua das Fontaínhas, 24, Alcântara';

export const euros = (cents) => `€${(cents / 100).toFixed(2).replace('.00', '')}`;

export const itemsLabel = (items) =>
  Object.entries(items).filter(([, q]) => q > 0)
    .map(([code, q]) => (q === 1 ? `Size ${code}` : `${q}× Size ${code}`)).join(', ');

// ---- Telegram ----
export const telegram = async (text) => {
  const token = optionalEnv('TELEGRAM_BOT_TOKEN').replace(/^bot/i, '');
  const chatId = optionalEnv('TELEGRAM_CHAT_ID');
  if (!token || !chatId) {
    console.warn('Telegram not configured, skipping message');
    return;
  }
  const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: chatId, text, disable_web_page_preview: true }),
  });
  if (!res.ok) console.error('Telegram error', res.status, await res.text());
};

// ---- Mark an order paid (used by the Stripe webhook and the confirmation page) ----
// Safe to call twice: only the first call changes the order and sends the alert.
export const markPaid = async (orderId, sessionId) => {
  const supabase = db();
  const { data, error } = await supabase
    .from('orders')
    .update({ status: 'paid', paid_at: new Date().toISOString() })
    .eq('id', orderId)
    .eq('stripe_session_id', sessionId)
    .in('status', ['pending', 'expired'])
    .select()
    .maybeSingle();
  if (error) throw error;
  if (!data) return null; // already paid, nothing to do

  const { data: status } = await supabase.rpc('day_status', { p_day: data.pickup_date });
  const booked = (status || []).map((r) => `${r.code} ${r.taken}/${r.capacity}`).join(', ');
  const over = (status || []).some((r) => r.taken > r.capacity);

  const alert = telegram(
    [
      `New order: ${dayLabel(data.pickup_date)}, ${slotLabel(data.slot_hour)}`,
      `${itemsLabel(data.items)} · ${euros(data.total_cents)}`,
      '',
      data.customer_name,
      data.phone,
      data.email,
      data.nif ? `NIF ${data.nif}` : null,
      data.notes ? `Note: ${data.notes}` : null,
      '',
      booked ? `Day booked: ${booked}` : null,
      over ? 'WARNING: this day is now over capacity (payment arrived after the hold ran out).' : null,
    ].filter((line) => line !== null).join('\n'),
  );

  const email = sendConfirmationEmail(data).catch(async (err) => {
    console.error('Confirmation email failed', err);
    await telegram(`Confirmation email to ${data.email} failed: ${err.message}`);
  });
  await Promise.allSettled([alert, email]);
  return data;
};

// ---- Customer confirmation email (sent from Gmail) ----
const escapeHtml = (text) =>
  String(text).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// Day label in the customer's language, e.g. "Sábado, 12 de dezembro" / "Saturday 12 December"
export const dayLabelIn = (isoDay, lang) => {
  const label = new Intl.DateTimeFormat(lang === 'en' ? 'en-GB' : 'pt-PT', {
    weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC',
  }).format(asUtcDate(isoDay));
  return label.charAt(0).toUpperCase() + label.slice(1);
};

// One language per email: the order's `lang` ('pt' or 'en'), Portuguese if it isn't set.
const EMAIL_TEXT = {
  pt: {
    locale: 'pt-PT',
    size: (code) => `Tamanho ${code}`,
    hi: (n) => `Olá ${n},`,
    confirmed: 'A tua encomenda está confirmada. Aqui estão os detalhes:',
    title: (n) => `Obrigada, ${n}. A tua encomenda está confirmada.`,
    lead: 'Aqui estão os detalhes do levantamento.',
    pickup: 'Levantamento', address: 'Morada', cake: 'Cheesecake', paid: 'Pago', note: 'A tua nota',
    change: 'Precisas de alterar alguma coisa? Responde a este email.',
    subject: (brand, when) => `A tua encomenda ${brand}: ${when}`,
  },
  en: {
    locale: 'en-GB',
    size: (code) => `Size ${code}`,
    hi: (n) => `Hi ${n},`,
    confirmed: 'Your order is confirmed. Here are the details:',
    title: (n) => `Thank you, ${n}. Your order is booked.`,
    lead: 'Here are your pickup details.',
    pickup: 'Pickup', address: 'Address', cake: 'Cake', paid: 'Paid', note: 'Your note',
    change: 'Need to change something? Just reply to this email.',
    subject: (brand, when) => `Your ${brand} order: ${when}`,
  },
};

export const sendConfirmationEmail = async (order) => {
  const user = optionalEnv('GMAIL_USER');
  const pass = optionalEnv('GMAIL_APP_PASSWORD').replace(/\s/g, '');
  if (!user || !pass) {
    console.warn('Gmail not configured, skipping confirmation email');
    return;
  }
  const L = EMAIL_TEXT[order.lang === 'en' ? 'en' : 'pt'];
  const brand = optionalEnv('BRAND_NAME', 'La Tarta');
  const address = optionalEnv('PICKUP_ADDRESS', `${PICKUP_PUBLIC}, Lisboa`);
  const day = dayLabelIn(order.pickup_date, order.lang);
  const slot = slotLabel(order.slot_hour);
  const when = `${day}, ${slot}`;
  const firstName = order.customer_name.split(' ')[0];
  const cakes = Object.entries(order.items).filter(([, q]) => q > 0)
    .map(([code, q]) => (q === 1 ? L.size(code) : `${q}× ${L.size(code)}`)).join(', ');
  const total = euros(order.total_cents);

  const text = [
    L.hi(firstName),
    '',
    L.confirmed,
    '',
    `${L.pickup}: ${when}`,
    `${L.address}: ${address}`,
    `${L.cake}: ${cakes}`,
    `${L.paid}: ${total}`,
    order.notes ? `${L.note}: ${order.notes}` : null,
    '',
    L.change,
    '',
    brand,
  ].filter((line) => line !== null).join('\n');

  const row = (label, value) =>
    `<tr><td style="padding:7px 18px 7px 0;color:#6F4429;vertical-align:top;font-size:15px">${label}</td>` +
    `<td style="padding:7px 0;color:#6E3A1F;font-weight:700;font-size:15px">${escapeHtml(value)}</td></tr>`;

  const html = `
  <div style="background:#FEEDA7;padding:32px 16px;font-family:Arial,Helvetica,sans-serif;color:#6E3A1F">
    <div style="max-width:520px;margin:0 auto">
      <table style="border-collapse:collapse;margin:0 0 28px"><tr>
        <td style="width:44px;height:44px;border-radius:22px;background:#6E3A1F;text-align:center;vertical-align:middle">
          <span style="display:inline-block;width:0;height:0;border-left:7px solid transparent;border-right:7px solid transparent;border-bottom:16px solid #FEEDA7"></span>
        </td>
        <td style="padding-left:12px;font-size:22px;font-weight:800;color:#6E3A1F">${escapeHtml(brand)}</td>
      </tr></table>
      <p style="font-size:26px;font-weight:800;margin:0 0 10px;line-height:1.2">${escapeHtml(L.title(firstName))}</p>
      <p style="font-size:16px;color:#6F4429;margin:0 0 24px">${L.lead}</p>
      <div style="background:#6E3A1F;color:#FEEDA7;padding:22px 22px 18px">
        <p style="font-size:20px;font-weight:800;margin:0;color:#FEEDA7">${escapeHtml(day)}<br>${escapeHtml(slot)}</p>
      </div>
      <div style="background:#FFF6D4;border:2px solid #6E3A1F;border-top:0;padding:16px 22px">
        <table style="border-collapse:collapse">
          ${row(L.address, address)}
          ${row(L.cake, cakes)}
          ${row(L.paid, total)}
          ${order.notes ? row(L.note, order.notes) : ''}
        </table>
      </div>
      <p style="font-size:15px;color:#6F4429;margin:24px 0 0">${L.change}</p>
    </div>
  </div>`;

  const nodemailer = (await import('nodemailer')).default;
  const transporter = nodemailer.createTransport({
    service: 'gmail',
    auth: { user, pass },
  });
  await transporter.sendMail({
    from: `"${brand}" <${user}>`,
    to: order.email,
    subject: L.subject(brand, when),
    text,
    html,
  });
};


// ---- Plain email to yourself (daily summary) ----
export const emailOwner = async (subject, text) => {
  const user = optionalEnv('GMAIL_USER');
  const pass = optionalEnv('GMAIL_APP_PASSWORD').replace(/\s/g, '');
  if (!user || !pass) return;
  const nodemailer = (await import('nodemailer')).default;
  const transporter = nodemailer.createTransport({ service: 'gmail', auth: { user, pass } });
  await transporter.sendMail({ from: `"${optionalEnv('BRAND_NAME', 'La Tarta')} orders" <${user}>`, to: user, subject, text });
};
