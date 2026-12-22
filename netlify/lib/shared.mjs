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

// 2027-03-05 -> 05/03/2027
export const dateShort = (isoDay) => String(isoDay).split('-').reverse().join('/');
export const siteUrl = () => optionalEnv('SITE_URL', 'https://latartalisboa.com').replace(/\/$/, '');
export const brandName = () => optionalEnv('BRAND_NAME', 'La Tarta');
export { escapeHtmlText as escapeHtml };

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
  await notifyPaid(data);
  return data;
};

// Telegram alert + customer email for a confirmed order (paid by Stripe or with a gift card).
// `gift` = { code, remaining, expires_on, page_url } when the order used a gift card.
export const notifyPaid = async (data, gift = null) => {
  const supabase = db();
  const { data: status } = await supabase.rpc('day_status', { p_day: data.pickup_date });
  const booked = (status || []).map((r) => `${r.code} ${r.taken}/${r.capacity}`).join(', ');
  const over = (status || []).some((r) => r.taken > r.capacity);

  const alert = telegram(
    [
      `New order: ${dayLabel(data.pickup_date)}, ${slotLabel(data.slot_hour)}`,
      gift
        ? `${itemsLabel(data.items)} · gift card ${gift.code} (${gift.remaining} left)`
        : `${itemsLabel(data.items)} · ${euros(data.total_cents)}`,
      '',
      data.customer_name,
      data.phone,
      data.email,
      data.nif ? `NIF ${data.nif}` : null,
      data.notes ? `Note: ${data.notes}` : null,
      data.marketing_opt_in ? 'Accepts news and offers' : null,
      '',
      booked ? `Day booked: ${booked}` : null,
      over ? 'WARNING: this day is now over capacity (payment arrived after the hold ran out).' : null,
    ].filter((line) => line !== null).join('\n'),
  );

  const email = sendConfirmationEmail(data, gift).catch(async (err) => {
    console.error('Confirmation email failed', err);
    await telegram(`Confirmation email to ${data.email} failed: ${err.message}`);
  });
  const list = data.marketing_opt_in
    ? addSubscriber({ email: data.email, name: data.customer_name, phone: data.phone, lang: data.lang, source: 'order', whatsapp: true, consentText: CONSENT_TEXT.checkbox[data.lang === 'en' ? 'en' : 'pt'] })
      .catch((err) => console.error('addSubscriber failed', err))
    : null;
  await Promise.allSettled([alert, email, list]);
};

// ---- Customer confirmation email (sent from Gmail) ----
const escapeHtmlText = (text) =>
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
    title: (n) => [`Obrigada, ${n}.`, 'A tua encomenda está confirmada.'],
    lead: 'Aqui estão os detalhes do levantamento.',
    pickup: 'Levantamento', address: 'Morada', cake: 'Cheesecake', paid: 'Pago', note: 'A tua nota',
    change: 'Precisas de alterar alguma coisa? Responde a este email.',
    imgAlt: 'Uma fatia de cheesecake basco La Tarta',
    subject: (brand, when) => `A tua encomenda ${brand}: ${when}`,
    giftPaid: (g) => `Gift card ${g.code}`,
    giftLeftLabel: 'No gift card',
    giftLeft: (g) => (g.remaining === 0 ? 'Todos os cheesecakes encomendados'
      : `${g.remaining === 1 ? 'Resta 1 cheesecake' : `Restam ${g.remaining} cheesecakes`} (encomenda até ${dateShort(g.expires_on)})`),
    giftPage: 'Ver o teu presente',
  },
  en: {
    locale: 'en-GB',
    size: (code) => `Size ${code}`,
    hi: (n) => `Hi ${n},`,
    confirmed: 'Your order is confirmed. Here are the details:',
    title: (n) => [`Thank you, ${n}.`, 'Your order is booked.'],
    lead: 'Here are your pickup details.',
    pickup: 'Pickup', address: 'Address', cake: 'Cake', paid: 'Paid', note: 'Your note',
    change: 'Need to change something? Just reply to this email.',
    imgAlt: 'A slice of La Tarta Basque cheesecake',
    subject: (brand, when) => `Your ${brand} order: ${when}`,
    giftPaid: (g) => `Gift card ${g.code}`,
    giftLeftLabel: 'On the card',
    giftLeft: (g) => (g.remaining === 0 ? 'All cakes ordered'
      : `${g.remaining === 1 ? '1 cake left' : `${g.remaining} cakes left`} (order by ${dateShort(g.expires_on)})`),
    giftPage: 'See your gift',
  },
};

// ---- Sending email: Resend (orders@latartalisboa.com) if RESEND_API_KEY is set, otherwise Gmail ----
// Replies go to the Gmail inbox (REPLY_TO, or GMAIL_USER).
export const sendEmail = async ({ to, subject, html, text, fromName, headers, attachments }) => {
  const name = fromName || optionalEnv('BRAND_NAME', 'La Tarta');
  const gmailUser = optionalEnv('GMAIL_USER');
  const replyTo = optionalEnv('REPLY_TO', gmailUser);
  const resendKey = optionalEnv('RESEND_API_KEY');

  if (resendKey) {
    const from = optionalEnv('MAIL_FROM', 'orders@latartalisboa.com');
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${resendKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from: `${name} <${from}>`, to: [to], subject, text,
        ...(html ? { html } : {}),
        ...(replyTo ? { reply_to: replyTo } : {}),
        ...(headers ? { headers } : {}),
        ...(attachments?.length ? { attachments: attachments.map((a) => ({ filename: a.filename, content: Buffer.from(a.content).toString('base64') })) } : {}),
      }),
    });
    if (!res.ok) throw new Error(`Resend ${res.status}: ${(await res.text()).slice(0, 300)}`);
    return;
  }

  const pass = optionalEnv('GMAIL_APP_PASSWORD').replace(/\s/g, '');
  if (!gmailUser || !pass) {
    console.warn('No email service configured (RESEND_API_KEY or Gmail), skipping email');
    return;
  }
  const nodemailer = (await import('nodemailer')).default;
  const transporter = nodemailer.createTransport({ service: 'gmail', auth: { user: gmailUser, pass } });
  await transporter.sendMail({
    from: `"${name}" <${gmailUser}>`, to, subject, text, html, headers,
    attachments: (attachments || []).map((a) => ({ filename: a.filename, content: Buffer.from(a.content) })),
  });
};

export const sendConfirmationEmail = async (order, gift = null) => {
  const L = EMAIL_TEXT[order.lang === 'en' ? 'en' : 'pt'];
  const brand = optionalEnv('BRAND_NAME', 'La Tarta');
  const address = optionalEnv('PICKUP_ADDRESS', `${PICKUP_PUBLIC}, Lisboa`);
  const day = dayLabelIn(order.pickup_date, order.lang);
  const slot = slotLabel(order.slot_hour);
  const when = `${day}, ${slot}`;
  const firstName = order.customer_name.split(' ')[0];
  const cakes = Object.entries(order.items).filter(([, q]) => q > 0)
    .map(([code, q]) => (q === 1 ? L.size(code) : `${q}× ${L.size(code)}`)).join(', ');
  const total = gift ? L.giftPaid(gift) : euros(order.total_cents);
  const left = gift ? L.giftLeft(gift) : null;

  const text = [
    L.hi(firstName),
    '',
    L.confirmed,
    '',
    `${L.pickup}: ${when}`,
    `${L.address}: ${address}`,
    `${L.cake}: ${cakes}`,
    `${L.paid}: ${total}`,
    left ? `${L.giftLeftLabel}: ${left}` : null,
    gift?.page_url ? `${L.giftPage}: ${gift.page_url}` : null,
    order.notes ? `${L.note}: ${order.notes}` : null,
    '',
    L.change,
    '',
    brand,
  ].filter((line) => line !== null).join('\n');

  const site = optionalEnv('SITE_URL', 'https://latartalisboa.com').replace(/\/$/, '');
  const siteHost = site.replace(/^https?:\/\//, '');
  const [title1, title2] = L.title(firstName);

  const row = (label, value) =>
    `<tr>` +
    `<td class="lt-muted lt-line" style="padding:12px 16px 12px 0;border-top:1px solid #E3D3C4;color:#8A6A55;font-size:16px;vertical-align:top;width:120px">${label}</td>` +
    `<td class="lt-ink lt-line" style="padding:12px 0;border-top:1px solid #E3D3C4;color:#6E3A1F;font-weight:700;font-size:16px;vertical-align:top">${escapeHtmlText(value)}</td>` +
    `</tr>`;

  // Light by default; email apps that support it (Apple Mail, iOS, Outlook.com…) switch to the dark palette
  const html = `<!DOCTYPE html>
<html><head>
<meta charset="UTF-8">
<meta name="color-scheme" content="light dark">
<meta name="supported-color-schemes" content="light dark">
<style>
  :root { color-scheme: light dark; supported-color-schemes: light dark; }
  @media (prefers-color-scheme: dark) {
    .lt-bg { background:#2B1A10 !important; }
    .lt-ink { color:#FEEDA7 !important; }
    .lt-muted { color:#D8C28E !important; }
    .lt-line { border-color:#5A3B27 !important; }
    .lt-link { color:#FEEDA7 !important; }
  }
  [data-ogsc] .lt-bg { background:#2B1A10 !important; }
  [data-ogsc] .lt-ink { color:#FEEDA7 !important; }
  [data-ogsc] .lt-muted { color:#D8C28E !important; }
  [data-ogsc] .lt-line { border-color:#5A3B27 !important; }
  [data-ogsc] .lt-link { color:#FEEDA7 !important; }
</style>
</head><body style="margin:0;padding:0" class="lt-bg">
  <div class="lt-bg" style="background:#FFFFFF;padding:24px 16px 32px;font-family:Arial,Helvetica,sans-serif;color:#6E3A1F">
    <div style="max-width:600px;margin:0 auto">
      <img src="${site}/cheesecake-hero.jpeg" width="600" alt="${L.imgAlt}"
           style="display:block;width:100%;max-width:600px;height:auto;border:0;margin:0 0 28px">
      <p class="lt-ink" style="font-size:30px;font-weight:800;line-height:1.2;margin:0 0 10px;color:#6E3A1F">${escapeHtmlText(title1)}<br>${escapeHtmlText(title2)}</p>
      <p class="lt-muted" style="font-size:17px;color:#8A6A55;margin:0 0 26px">${L.lead}</p>
      <p class="lt-muted" style="font-size:13px;letter-spacing:2px;text-transform:uppercase;color:#8A6A55;margin:0 0 6px">${L.pickup}</p>
      <p class="lt-ink" style="font-size:26px;font-weight:800;line-height:1.25;margin:0 0 22px;color:#6E3A1F">${escapeHtmlText(day)}<br>${escapeHtmlText(slot)}</p>
      <table role="presentation" class="lt-line" style="border-collapse:collapse;width:100%;border-bottom:1px solid #E3D3C4">
        ${row(L.address, address)}
        ${row(L.cake, cakes)}
        ${row(L.paid, total)}
        ${left ? row(L.giftLeftLabel, left) : ''}
        ${order.notes ? row(L.note, order.notes) : ''}
      </table>
      ${gift?.page_url ? `<p style="margin:26px 0 0"><a href="${gift.page_url}" class="lt-link" style="color:#6E3A1F;font-weight:700;font-size:16px">${L.giftPage} →</a></p>` : ''}
      <p class="lt-muted" style="font-size:16px;color:#8A6A55;margin:26px 0 8px">${L.change}</p>
      <p class="lt-muted" style="font-size:16px;color:#8A6A55;margin:0">${escapeHtmlText(brand)} · <a href="${site}" class="lt-link" style="color:#6E3A1F">${siteHost}</a></p>
    </div>
  </div>
</body></html>`;

  await sendEmail({ to: order.email, subject: L.subject(brand, when), text, html });
};


// ---- Plain email to yourself (daily summary) ----
export const emailOwner = async (subject, text) => {
  const to = optionalEnv('OWNER_EMAIL', optionalEnv('GMAIL_USER'));
  if (!to) return;
  await sendEmail({ to, subject, text, fromName: `${optionalEnv('BRAND_NAME', 'La Tarta')} orders` });
};

// ---- Mailing list (news and offers) ----
// The exact wording people agree to, stored with each subscriber as proof of consent.
// Keep these in sync with the text on order.html and index.html.
export const CONSENT_TEXT = {
  checkbox: {
    pt: 'Quero receber novidades e promoções da La Tarta por email e WhatsApp (opcional).',
    en: "I'd like to receive La Tarta news and offers by email and WhatsApp (optional).",
  },
  form: {
    pt: 'Formulário "Fica a saber primeiro" no site: novidades e promoções da La Tarta por email (e por WhatsApp, se indicar o telemóvel). Pode cancelar a qualquer momento.',
    en: 'Site form "Be the first to know": La Tarta news and offers by email (and WhatsApp, if a phone number is given). Can unsubscribe at any time.',
  },
};

export const unsubscribeLink = (token) =>
  `${optionalEnv('SITE_URL', 'https://latartalisboa.com').replace(/\/$/, '')}/unsubscribe.html?t=${token}`;

export const addSubscriber = async ({ email, name, phone, lang, source, whatsapp, consentText }) => {
  const { data, error } = await db().rpc('add_subscriber', {
    p_email: email, p_name: name || '', p_phone: phone || '', p_lang: lang === 'en' ? 'en' : 'pt',
    p_source: source, p_whatsapp: !!whatsapp, p_consent_text: consentText,
  });
  if (error) throw error;
  return { token: data[0].out_token, isNew: data[0].out_new };
};

const WELCOME_TEXT = {
  pt: {
    subject: (b) => `Estás na lista da ${b}`,
    hi: (n) => (n ? `Olá ${n},` : 'Olá,'),
    body: 'Obrigada por te juntares. De vez em quando enviamos promoções, datas especiais e novidades da La Tarta. Poucas mensagens por ano, sem spam.',
    order: 'Encomendar La Tarta',
    unsub: 'Não queres receber mais? Cancela a subscrição aqui:',
    unsubShort: 'Cancelar subscrição',
  },
  en: {
    subject: (b) => `You're on the ${b} list`,
    hi: (n) => (n ? `Hi ${n},` : 'Hi,'),
    body: "Thanks for joining. Now and then we send offers, special dates and La Tarta news. A few messages a year, no spam.",
    order: 'Order La Tarta',
    unsub: "Don't want these any more? Unsubscribe here:",
    unsubShort: 'Unsubscribe',
  },
};

export const sendWelcomeEmail = async ({ email, name, lang, token }) => {
  const L = WELCOME_TEXT[lang === 'en' ? 'en' : 'pt'];
  const brand = optionalEnv('BRAND_NAME', 'La Tarta');
  const site = optionalEnv('SITE_URL', 'https://latartalisboa.com').replace(/\/$/, '');
  const first = (name || '').trim().split(' ')[0];
  const unsub = unsubscribeLink(token);

  const text = [L.hi(first), '', L.body, '', `${L.order}: ${site}/order.html`, '', brand, '', `${L.unsub} ${unsub}`].join('\n');
  const html = `<!DOCTYPE html>
<html><head><meta charset="UTF-8"><meta name="color-scheme" content="light only"></head>
<body style="margin:0;padding:0;background:#FFFFFF">
  <div style="background:#FFFFFF;padding:24px 16px 32px;font-family:Arial,Helvetica,sans-serif;color:#6E3A1F">
    <div style="max-width:600px;margin:0 auto">
      <p style="font-size:17px;margin:0 0 6px">${escapeHtmlText(L.hi(first))}</p>
      <p style="font-size:17px;color:#8A6A55;margin:0 0 24px">${L.body}</p>
      <p style="margin:0 0 28px"><a href="${site}/order.html" style="display:inline-block;background:#6E3A1F;color:#FEEDA7;font-weight:800;font-size:17px;text-decoration:none;padding:14px 26px">${L.order}</a></p>
      <p style="font-size:15px;color:#8A6A55;margin:0 0 20px">${escapeHtmlText(brand)} · <a href="${site}" style="color:#6E3A1F">${site.replace(/^https?:\/\//, '')}</a></p>
      <p style="font-size:13px;color:#8A6A55;margin:0">${L.unsub} <a href="${unsub}" style="color:#8A6A55">${L.unsubShort}</a></p>
    </div>
  </div>
</body></html>`;

  await sendEmail({
    to: email, subject: L.subject(brand), text, html,
    headers: { 'List-Unsubscribe': `<${unsub}>` },
  });
};
