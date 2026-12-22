// Gift cards: codes, the PDF, the emails, activation after payment and the scheduled sending.
import crypto from 'node:crypto';
import { PDFDocument, rgb } from 'pdf-lib';
import fontkit from '@pdf-lib/fontkit';
import QRCode from 'qrcode';
import {
  db, telegram, sendEmail, euros, dateShort, siteUrl, brandName, escapeHtml,
  addSubscriber, CONSENT_TEXT, PICKUP_PUBLIC,
} from './shared.mjs';
import { INTER18_400, INTER18_600 } from './fonts-inter.mjs';
import { CARD, boxFor, circlesFor, cardLines } from './card-art.mjs';

// ---- Codes and links ----
// LT-7KQ2-M9XD: no 0/O, 1/I/L, so it is easy to read and type
const CODE_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
export const makeGiftCode = () => {
  const bytes = crypto.randomBytes(8);
  const c = Array.from(bytes, (b) => CODE_CHARS[b % CODE_CHARS.length]).join('');
  return `LT-${c.slice(0, 4)}-${c.slice(4)}`;
};
// Accepts "lt7kq2m9xd", "LT-7KQ2 M9XD", "7KQ2-M9XD"...
export const normalizeGiftCode = (raw) => {
  let c = String(raw || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (c.startsWith('LT') && c.length === 10) c = c.slice(2);
  return c.length === 8 ? `LT-${c.slice(0, 4)}-${c.slice(4)}` : null;
};
export const makePageToken = () => crypto.randomBytes(18).toString('base64url');
export const giftPageUrl = (card) => `${siteUrl()}/presente.html?t=${card.page_token}`;
export const giftOrderUrl = (card) => `${siteUrl()}/order.html?gift=${card.code}`;
export const giftPdfUrl = (card) => `${siteUrl()}/api/gift-pdf?t=${card.page_token}`;

// "2026-12-24", 9 -> the UTC instant of 09:00 in Lisbon that day (handles summer time)
export const lisbonToUtc = (isoDay, hour) => {
  const guess = new Date(`${isoDay}T${String(hour).padStart(2, '0')}:00:00Z`);
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Lisbon', hour: '2-digit', hourCycle: 'h23', day: '2-digit',
  }).formatToParts(guess);
  const lisHour = Number(parts.find((p) => p.type === 'hour').value);
  const lisDay = Number(parts.find((p) => p.type === 'day').value);
  let diff = lisHour - hour;
  if (lisDay !== guess.getUTCDate()) diff += lisDay > guess.getUTCDate() ? 24 : -24;
  return new Date(guess.getTime() - diff * 3600 * 1000);
};
const lisbonParts = (date) => {
  const f = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Lisbon', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date(date));
  const g = (t) => f.find((p) => p.type === t).value;
  return { day: `${g('year')}-${g('month')}-${g('day')}`, hour: Number(g('hour')) };
};
export const sendWhen = (card) => {
  const { day, hour } = lisbonParts(card.send_at);
  return `${dateShort(day)}, ${String(hour).padStart(2, '0')}:00`;
};

const fromOf = (card) => card.from_name || card.buyer_name.split(' ')[0];

// ---- Words, in the buyer's language ----
const T = {
  pt: {
    kicker: 'LA TARTA · GIFT CARD',
    for: (n) => `Para ${n}`,
    from: (n) => `De ${n}`,
    what: (c) => (c.cakes_total === 1 ? `1 cheesecake Tamanho ${c.size}` : `${c.cakes_total} cheesecakes Tamanho ${c.size}`),
    tag: (c, until) => `${c.cakes_total} × ${c.size} · ATÉ ${until} · ${c.code}`,
    until: 'Encomendar até',
    untilAfter: (d) => `3 meses a partir de ${d}`,
    code: 'Código',
    how: 'Como usar',
    steps: [
      'Lê o código QR ou vai a latartalisboa.com e carrega em Encomendar.',
      'Em "Tens um gift card?", escreve o código deste cartão.',
      'Escolhe o dia e a hora de levantamento. Não pagas nada.',
      'Um cheesecake por encomenda, até acabarem.',
      `Levantamento na ${PICKUP_PUBLIC}.`,
    ],
    scan: 'Abre o presente',
    // buyer confirmation
    bSubject: (b) => `O teu gift card ${b}`,
    bHi: (n) => `Obrigada, ${n}.`,
    bLeadSelf: 'Aqui está o gift card, pronto a oferecer. Reencaminha este email, partilha o link ou imprime o PDF em anexo.',
    bLeadEmail: (r, when) => `Vamos enviá-lo para ${r} a ${when}. Recebes um aviso quando for entregue. Entretanto, o PDF está em anexo.`,
    bChange: 'Queres mudar ou cancelar o envio? Envia-nos uma mensagem antes dessa hora, respondendo a este email ou por WhatsApp.',
    bPage: 'Ver o presente',
    bShare: 'Enviar por WhatsApp',
    shareText: (c, url) => `Tenho um presente para ti: ${c.cakes_total === 1 ? 'um cheesecake' : `${c.cakes_total} cheesecakes`} La Tarta! Abre aqui: ${url}`,
    paid: 'Pago',
    keep: 'Guarda este email: quem tiver o código pode usá-lo.',
    // recipient
    rSubject: (from, b) => `${from} ofereceu-te ${b}`,
    rHi: (n) => `Olá ${n},`,
    rLead: (from, c) => `${from} ofereceu-te ${c.cakes_total === 1 ? 'um cheesecake' : `${c.cakes_total} cheesecakes`} La Tarta. Encomendas cada um quando quiseres, até ${dateShort(c.expires_on)}.`,
    rOpen: 'Abrir o presente',
    // delivered notice
    dSubject: (r) => `O teu presente para ${r} foi entregue`,
    dText: (r, email) => `Enviámos o gift card a ${r} (${email}). Obrigada por escolheres La Tarta.`,
    pdfName: (c) => `La Tarta gift card ${c.code}.pdf`,
  },
  en: {
    kicker: 'LA TARTA · GIFT CARD',
    for: (n) => `For ${n}`,
    from: (n) => `From ${n}`,
    what: (c) => (c.cakes_total === 1 ? `1 Size ${c.size} cheesecake` : `${c.cakes_total} Size ${c.size} cheesecakes`),
    tag: (c, until) => `${c.cakes_total} × ${c.size} · UNTIL ${until} · ${c.code}`,
    until: 'Order by',
    untilAfter: (d) => `3 months from ${d}`,
    code: 'Code',
    how: 'How to use it',
    steps: [
      'Scan the QR code, or go to latartalisboa.com and tap Order.',
      'Under "Have a gift card?", type the code on this card.',
      'Pick a pickup day and time. Nothing to pay.',
      'One cake per order, until they are all ordered.',
      `Pickup at ${PICKUP_PUBLIC}.`,
    ],
    scan: 'Open the gift',
    bSubject: (b) => `Your ${b} gift card`,
    bHi: (n) => `Thank you, ${n}.`,
    bLeadSelf: 'Here is the gift card, ready to give. Forward this email, share the link or print the attached PDF.',
    bLeadEmail: (r, when) => `We'll send it to ${r} on ${when}. You'll get a note once it is delivered. The PDF is attached in the meantime.`,
    bChange: 'Want to change or cancel the sending? Send us a message before then, by replying to this email or on WhatsApp.',
    bPage: 'See the gift',
    bShare: 'Send on WhatsApp',
    shareText: (c, url) => `I have a present for you: ${c.cakes_total === 1 ? 'a La Tarta cheesecake' : `${c.cakes_total} La Tarta cheesecakes`}! Open it here: ${url}`,
    paid: 'Paid',
    keep: 'Keep this email: whoever has the code can use it.',
    rSubject: (from, b) => `${from} sent you ${b}`,
    rHi: (n) => `Hi ${n},`,
    rLead: (from, c) => `${from} gave you ${c.cakes_total === 1 ? 'a La Tarta cheesecake' : `${c.cakes_total} La Tarta cheesecakes`}. Order each one whenever you like, until ${dateShort(c.expires_on)}.`,
    rOpen: 'Open your gift',
    dSubject: (r) => `Your gift for ${r} was delivered`,
    dText: (r, email) => `We sent the gift card to ${r} (${email}). Thank you for choosing La Tarta.`,
    pdfName: (c) => `La Tarta gift card ${c.code}.pdf`,
  },
};
const words = (card) => T[card.lang === 'en' ? 'en' : 'pt'];

// ---- The PDF: page 1 Bia's card, page 2 how to use it (postcard size, 148 mm wide, the card's proportions) ----
const YEL = rgb(0xfe / 255, 0xed / 255, 0xa7 / 255);
const BLU = rgb(0xc4 / 255, 0xd6 / 255, 0xdf / 255);
const BRN = rgb(0x6e / 255, 0x3a / 255, 0x1f / 255);

const wrap = (text, font, size, maxW) => {
  const out = [];
  let line = '';
  for (const word of String(text).split(/\s+/)) {
    const next = line ? `${line} ${word}` : word;
    if (font.widthOfTextAtSize(next, size) <= maxW || !line) line = next;
    else { out.push(line); line = word; }
  }
  if (line) out.push(line);
  return out;
};

const lineWords = (card) => cardLines({
  lang: card.lang, recipient: card.recipient_name, n: card.cakes_total, size: card.size,
  until: card.expires_on ? dateShort(card.expires_on) : '', code: card.code,
});

export const buildGiftPdf = async (card) => {
  const L = words(card);
  const doc = await PDFDocument.create();
  doc.registerFontkit(fontkit);
  const reg = await doc.embedFont(Buffer.from(INTER18_400, 'base64'), { subset: true });
  const semi = await doc.embedFont(Buffer.from(INTER18_600, 'base64'), { subset: true });
  doc.setTitle(`La Tarta gift card ${card.code}`);
  doc.setAuthor('La Tarta');

  const W = 419.53; const k = W / CARD.W; const H = CARD.H * k;
  const until = card.expires_on ? dateShort(card.expires_on) : '';

  // Page 1: the card, drawn in the card's own units (k scales them to the page)
  const p = doc.addPage([W, H]);
  p.drawRectangle({ x: 0, y: 0, width: W, height: H, color: YEL });
  for (const d of [...CARD.wordmark, ...CARD.giftcard]) p.drawSvgPath(d, { x: 0, y: H, scale: k, color: BRN });
  const n = card.cakes_total; const box = boxFor(n);
  const maxW = (box.x - CARD.textGapToBox - CARD.textX) * k;
  lineWords(card).forEach((text, i) => {
    let size = CARD.fontSize * k;
    while (reg.widthOfTextAtSize(text, size) > maxW && size > 6) size *= 0.95;
    p.drawText(text, { x: CARD.textX * k, y: H - CARD.baselines[i] * k, size, font: reg, color: BRN });
  });
  p.drawRectangle({ x: box.x * k, y: H - (box.y + box.h) * k, width: box.w * k, height: box.h * k, borderColor: BRN, borderWidth: CARD.stroke * k });
  for (const c of circlesFor(n)) {
    p.drawCircle({ x: (c.x + CARD.circle / 2) * k, y: H - (c.y + CARD.circle / 2) * k, size: (CARD.circle / 2) * k, color: BLU });
    p.drawSvgPath(CARD.slice, { x: c.x * k, y: H - c.y * k, scale: k, color: BRN });
  }

  // Page 2: how to use it, in the same style
  const q = doc.addPage([W, H]);
  q.drawRectangle({ x: 0, y: 0, width: W, height: H, color: YEL });
  const m = 90 * k;
  q.drawText(L.how.toUpperCase(), { x: m, y: H - m - 16, size: 16, font: semi, color: BRN });
  let y = H - m - 44;
  L.steps.forEach((step, i) => {
    const lines = wrap(step, reg, 9.5, 205);
    q.drawText(`${i + 1}.`, { x: m, y, size: 9.5, font: semi, color: BRN });
    lines.forEach((ln) => { q.drawText(ln, { x: m + 14, y, size: 9.5, font: reg, color: BRN }); y -= 12.5; });
    y -= 5;
  });
  q.drawText(`${L.code.toUpperCase()}  ${card.code.replace(/-/g, ' - ')}`, { x: m, y: m + 14, size: 10, font: semi, color: BRN });
  q.drawText(`${L.until.toUpperCase()}  ${until}`, { x: m, y: m, size: 10, font: reg, color: BRN });
  // QR code to the gift page, in a box like the card's
  const qr = QRCode.create(giftPageUrl(card), { errorCorrectionLevel: 'M' });
  const mods = qr.modules; const size = 112; const cell = size / mods.size;
  const qx = W - m - size; const qy = H - m - 8 - size;
  q.drawRectangle({ x: qx - 10, y: qy - 10, width: size + 20, height: size + 20, borderColor: BRN, borderWidth: CARD.stroke * k });
  for (let r = 0; r < mods.size; r++) {
    for (let c = 0; c < mods.size; c++) {
      if (mods.get(r, c)) q.drawRectangle({ x: qx + c * cell, y: qy + size - (r + 1) * cell, width: cell + 0.2, height: cell + 0.2, color: BRN });
    }
  }
  const sw = semi.widthOfTextAtSize(L.scan.toUpperCase(), 9);
  q.drawText(L.scan.toUpperCase(), { x: qx + (size - sw) / 2, y: qy - 26, size: 9, font: semi, color: BRN });
  return doc.save();
};

// ---- The card as an email block: Bia's wordmark as a picture, the rest as text and icons ----
export const cardEmailHtml = (card) => {
  const site = siteUrl();
  const [l1, l2, l3] = lineWords(card);
  const icons = Array.from({ length: card.cakes_total }, () =>
    `<img src="${site}/gift-icon.png" width="30" height="30" alt="" style="display:inline-block;vertical-align:middle;margin:0 5px;border:0">`).join('');
  return `<table role="presentation" style="width:100%;max-width:520px;margin:0 auto;border-collapse:collapse;background:#FEEDA7">
  <tr><td colspan="2" style="padding:0"><img src="${site}/gift-card-top.png" width="520" alt="La Tarta gift card" style="display:block;width:100%;max-width:520px;height:auto;border:0"></td></tr>
  <tr><td colspan="2" style="height:46px;line-height:46px;font-size:1px">&nbsp;</td></tr>
  <tr>
    <td style="padding:0 0 32px 31px;vertical-align:bottom;font-family:Inter,Arial,Helvetica,sans-serif;color:#6E3A1F;font-size:15px;line-height:20px">${escapeHtml(l1)}<br>${escapeHtml(l2)}<br>${escapeHtml(l3)}</td>
    <td style="padding:0 31px 32px 8px;vertical-align:bottom;text-align:right"><span style="display:inline-block;border:1px solid #6E3A1F;padding:9px 7px;white-space:nowrap">${icons}</span></td>
  </tr></table>`;
};

const button = (href, label, dark = true) =>
  `<a href="${href}" style="display:inline-block;margin:6px 6px 0 0;padding:13px 22px;font-weight:800;font-size:16px;text-decoration:none;border:2px solid #6E3A1F;${dark ? 'background:#6E3A1F;color:#FEEDA7' : 'background:#FFFFFF;color:#6E3A1F'}">${label}</a>`;

const shell = (inner) => `<!DOCTYPE html>
<html><head><meta charset="UTF-8"><meta name="color-scheme" content="light only"></head>
<body style="margin:0;padding:0;background:#FFFFFF">
<div style="background:#FFFFFF;padding:24px 16px 32px;font-family:Arial,Helvetica,sans-serif;color:#6E3A1F">
<div style="max-width:600px;margin:0 auto">${inner}
<p style="font-size:14px;color:#8A6A55;margin:24px 0 0">${escapeHtml(brandName())} · <a href="${siteUrl()}" style="color:#6E3A1F">${siteUrl().replace(/^https?:\/\//, '')}</a></p>
</div></div></body></html>`;

const pdfAttachment = async (card) => ({ filename: words(card).pdfName(card), content: await buildGiftPdf(card) });

// ---- Buyer's confirmation, straight after payment ----
export const sendBuyerConfirmation = async (card) => {
  const L = words(card);
  const page = giftPageUrl(card);
  const wa = `https://wa.me/?text=${encodeURIComponent(L.shareText(card, page))}`;
  const lead = card.delivery === 'email' ? L.bLeadEmail(card.recipient_email, sendWhen(card)) : L.bLeadSelf;
  const text = [
    L.bHi(card.buyer_name.split(' ')[0]), '', lead, '',
    `${L.what(card)} · ${L.for(card.recipient_name)}`,
    `${L.code}: ${card.code}`,
    card.expires_on ? `${L.until}: ${dateShort(card.expires_on)}` : null,
    `${L.bPage}: ${page}`,
    card.delivery === 'email' ? `\n${L.bChange}` : null,
    '', `${L.paid}: ${euros(card.price_cents)}`, L.keep, '', brandName(),
  ].filter((l) => l !== null).join('\n');
  const html = shell(`
    <p style="font-size:28px;font-weight:800;line-height:1.2;margin:0 0 10px">${escapeHtml(L.bHi(card.buyer_name.split(' ')[0]))}</p>
    <p style="font-size:17px;color:#8A6A55;margin:0 0 24px">${escapeHtml(lead)}</p>
    ${cardEmailHtml(card)}
    <p style="margin:22px 0 0">${button(page, L.bPage)}${button(wa, L.bShare, false)}</p>
    ${card.delivery === 'email' ? `<p style="font-size:15px;color:#8A6A55;margin:22px 0 0">${escapeHtml(L.bChange)}</p>` : ''}
    <p style="font-size:15px;color:#8A6A55;margin:22px 0 0">${L.paid}: ${euros(card.price_cents)} · ${escapeHtml(L.keep)}</p>`);
  await sendEmail({ to: card.buyer_email, subject: L.bSubject(brandName()), text, html, attachments: [await pdfAttachment(card)] });
};

// ---- The recipient's email, on the chosen day and hour ----
export const sendToRecipient = async (card) => {
  const L = words(card);
  const page = giftPageUrl(card);
  const from = fromOf(card);
  const text = [
    L.rHi(card.recipient_name), '', L.rLead(from, card), '',
    card.message ? `“${card.message}”\n` : null,
    `${L.rOpen}: ${page}`, `${L.code}: ${card.code}`, '', brandName(),
  ].filter((l) => l !== null).join('\n');
  const html = shell(`
    <p style="font-size:28px;font-weight:800;line-height:1.2;margin:0 0 10px">${escapeHtml(L.rHi(card.recipient_name))}</p>
    <p style="font-size:17px;color:#8A6A55;margin:0 0 24px">${escapeHtml(L.rLead(from, card))}</p>
    ${cardEmailHtml(card)}
    <p style="margin:22px 0 0">${button(page, L.rOpen)}</p>`);
  await sendEmail({ to: card.recipient_email, subject: L.rSubject(from, brandName()), text, html, attachments: [await pdfAttachment(card)] });
};

const sendDeliveredNotice = async (card) => {
  const L = words(card);
  const text = L.dText(card.recipient_name, card.recipient_email);
  await sendEmail({
    to: card.buyer_email, subject: L.dSubject(card.recipient_name), text,
    html: shell(`<p style="font-size:17px;margin:0">${escapeHtml(text)}</p><p style="margin:18px 0 0">${button(giftPageUrl(card), L.bPage)}</p>`),
  });
};

// ---- After payment (Stripe webhook or the confirmation page). Safe to call twice. ----
export const activateGiftCard = async (giftId, sessionId) => {
  const { data, error } = await db().rpc('activate_gift_card', { p_id: giftId, p_session: sessionId });
  if (error) throw error;
  const card = data?.[0];
  if (!card) return null; // already active

  const alert = telegram([
    `New gift card: ${card.cakes_total}× Size ${card.size} · ${euros(card.price_cents)}`,
    `Code ${card.code} · for ${card.recipient_name}`,
    card.delivery === 'email' ? `We email it to ${card.recipient_email} on ${sendWhen(card)}` : 'Buyer passes it on',
    `Order by ${dateShort(card.expires_on)}`,
    '',
    card.buyer_name, card.buyer_phone, card.buyer_email,
    card.buyer_nif ? `NIF ${card.buyer_nif}` : null,
    card.marketing_opt_in ? 'Accepts news and offers' : null,
  ].filter((l) => l !== null).join('\n'));
  const email = sendBuyerConfirmation(card).catch(async (err) => {
    console.error('Gift card email failed', err);
    await telegram(`Gift card email to ${card.buyer_email} failed: ${err.message}`);
  });
  const list = card.marketing_opt_in
    ? addSubscriber({ email: card.buyer_email, name: card.buyer_name, phone: card.buyer_phone, lang: card.lang, source: 'gift', whatsapp: true, consentText: CONSENT_TEXT.checkbox[card.lang === 'en' ? 'en' : 'pt'] })
      .catch((err) => console.error('addSubscriber failed', err))
    : null;
  await Promise.allSettled([alert, email, list]);
  return card;
};

// ---- Scheduled sending: emails every card whose time has come ----
export const sendDueGiftCards = async () => {
  const supabase = db();
  const { data: due, error } = await supabase.rpc('claim_due_gift_cards');
  if (error) throw error;
  let sent = 0;
  for (const card of due || []) {
    try {
      await sendToRecipient(card);
      sent++;
      await sendDeliveredNotice(card).catch((err) => console.error('Delivered notice failed', err));
      await telegram(`Gift card ${card.code} delivered to ${card.recipient_name} (${card.recipient_email})`);
    } catch (err) {
      console.error('Gift card sending failed', err);
      await supabase.from('gift_cards').update({ sent_at: null }).eq('id', card.id);
      await telegram(`Gift card ${card.code} could not be emailed to ${card.recipient_email} (try ${card.send_attempts} of 5): ${err.message}`);
    }
  }
  return sent;
};
