import { db, stripe, json, dayLabel, dayLabelIn, slotLabel, PICKUP_PUBLIC, notifyPaid } from '../lib/shared.mjs';
import { normalizeGiftCode, giftPageUrl } from '../lib/gift.mjs';

// [HTTP status, English, Portuguese]
const ERRORS = {
  NOT_ENOUGH_CAPACITY: [409, 'Someone just booked the last cake of that size for that day. Pick another day.', 'Alguém acabou de reservar o último cheesecake desse tamanho para esse dia. Escolhe outro dia.'],
  DAY_CLOSED: [409, 'Orders for that day have closed. Pick another day.', 'As encomendas para esse dia já fecharam. Escolhe outro dia.'],
  TOO_MANY_CAKES: [400, 'One cake per order.', 'Um cheesecake por encomenda.'],
  EMPTY_ORDER: [400, 'Choose a size.', 'Escolhe o tamanho.'],
  INVALID_SLOT: [400, 'Pick a pickup time.', 'Escolhe a hora de levantamento.'],
  UNKNOWN_PRODUCT: [400, 'One of the cakes is no longer available. Reload the page.', 'Esse cheesecake já não está disponível. Recarrega a página.'],
  INVALID_QTY: [400, 'Check the cake quantities.', 'Verifica a quantidade.'],
  GIFT_INVALID: [400, 'This gift card code is not valid.', 'Este código de gift card não é válido.'],
  GIFT_EXPIRED: [400, 'This gift card has expired.', 'Este gift card já expirou.'],
  GIFT_USED: [400, 'All the cakes on this gift card have been ordered.', 'Todos os cheesecakes deste gift card já foram encomendados.'],
  GIFT_WRONG_SIZE: [400, 'This gift card is for a different size.', 'Este gift card é para outro tamanho.'],
};

// Other messages: [English, Portuguese]
const MSG = {
  method: ['Method not allowed', 'Método não permitido'],
  invalid: ['Invalid request.', 'Pedido inválido.'],
  day: ['Pick a pickup day.', 'Escolhe o dia de levantamento.'],
  time: ['Pick a pickup time.', 'Escolhe a hora de levantamento.'],
  name: ['Add your name.', 'Indica o teu nome.'],
  email: ['Check your email address.', 'Verifica o teu email.'],
  phone: ['Check your phone number.', 'Verifica o teu número de telemóvel.'],
  nif: ['A Portuguese NIF has 9 digits.', 'O NIF tem 9 dígitos.'],
  generic: ['Something went wrong. Try again in a minute.', 'Algo correu mal. Tenta de novo daqui a um minuto.'],
  payment: ['Payment could not be started. Try again in a minute.', 'Não foi possível iniciar o pagamento. Tenta de novo daqui a um minuto.'],
};

const clean = (v, max) => String(v ?? '').trim().slice(0, max);

// POST /api/create-checkout -> holds the cakes, then sends the customer to Stripe
export default async (req, context) => {
  if (req.method !== 'POST') return json({ error: MSG.method[0] }, 405);

  let body;
  try { body = await req.json(); } catch { return json({ error: MSG.invalid[0] }, 400); }

  // Language the customer ordered in: the email and the Stripe page use it
  const lang = body.lang === 'en' ? 'en' : 'pt';
  const m = (key) => MSG[key][lang === 'en' ? 0 : 1];

  const date = clean(body.date, 10);
  const slot = Number(body.slot);
  const name = clean(body.name, 80);
  const email = clean(body.email, 120).toLowerCase();
  const phone = clean(body.phone, 30);
  const nif = clean(body.nif, 20).replace(/\s/g, '');
  const notes = clean(body.notes, 300);
  const marketing = body.marketing === true;
  const items = {};
  for (const [code, qty] of Object.entries(body.items || {})) {
    const n = Number(qty);
    if (/^[A-Z]{1,4}$/.test(code) && Number.isInteger(n) && n >= 0 && n <= 20) items[code] = n;
  }

  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return json({ error: m('day') }, 400);
  if (!Number.isInteger(slot)) return json({ error: m('time') }, 400);
  if (name.length < 2) return json({ error: m('name') }, 400);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return json({ error: m('email') }, 400);
  if (phone.replace(/\D/g, '').length < 9) return json({ error: m('phone') }, 400);
  if (nif && !/^\d{9}$/.test(nif)) return json({ error: m('nif') }, 400);

  const supabase = db();
  const reserveFailed = (err) => {
    const key = Object.keys(ERRORS).find((k) => err.message?.includes(k));
    if (key) return json({ error: ERRORS[key][lang === 'en' ? 1 : 2], code: key }, ERRORS[key][0]);
    console.error(err);
    return json({ error: m('generic') }, 500);
  };

  // Gift card: nothing to pay, the order is confirmed straight away
  if (body.giftCode) {
    const giftCode = normalizeGiftCode(body.giftCode);
    if (!giftCode) return reserveFailed({ message: 'GIFT_INVALID' });
    const size = Object.keys(items).find((c) => items[c] > 0);
    if (!size || Object.values(items).reduce((a, b) => a + b, 0) !== 1) return reserveFailed({ message: 'TOO_MANY_CAKES' });
    const { data: redeemed, error: redeemError } = await supabase.rpc('redeem_gift_order', {
      p_code: giftCode, p_pickup_date: date, p_slot_hour: slot, p_size: size,
      p_customer_name: name, p_email: email, p_phone: phone, p_nif: nif, p_notes: notes,
      p_lang: lang, p_marketing: marketing,
    });
    if (redeemError) return reserveFailed(redeemError);
    const { out_order_id: newId, out_session: session, out_remaining: remaining } = redeemed[0];
    const [{ data: order }, { data: card }] = await Promise.all([
      supabase.from('orders').select('*').eq('id', newId).single(),
      supabase.from('gift_cards').select('code,expires_on,page_token').eq('code', giftCode).single(),
    ]);
    const work = notifyPaid(order, { code: card.code, remaining, expires_on: card.expires_on, page_url: giftPageUrl(card) })
      .catch((err) => console.error('Gift order alerts failed', err));
    if (context?.waitUntil) context.waitUntil(work); else await work;
    return json({ url: `/order-confirmed.html?session_id=${session}` });
  }

  // 1. Check capacity and hold the cakes
  const { data: reserved, error: reserveError } = await supabase.rpc('reserve_order', {
    p_pickup_date: date, p_slot_hour: slot, p_items: items,
    p_customer_name: name, p_email: email, p_phone: phone, p_nif: nif, p_notes: notes,
  });
  if (reserveError) return reserveFailed(reserveError);
  const orderId = reserved[0].out_order_id;

  // 2. Create the Stripe payment page
  try {
    const { data: products } = await supabase.from('products').select('code,name,price_cents');
    // English, for your Stripe dashboard
    const pickup = `Pickup ${dayLabel(date)}, ${slotLabel(slot)}, ${PICKUP_PUBLIC}`;
    // What the customer sees on the Stripe page, in their language
    const pickupShown = lang === 'en'
      ? `Pickup ${dayLabelIn(date, 'en')}, ${slotLabel(slot)}, ${PICKUP_PUBLIC}`
      : `Levantamento: ${dayLabelIn(date, 'pt')}, ${slotLabel(slot)}, ${PICKUP_PUBLIC}`;
    const sizeName = (p) => (lang === 'en' ? p.name : `Tamanho ${p.code}`);
    const extra = { order_id: orderId, nif: nif || '', note: notes.slice(0, 450), phone };
    const origin = new URL(req.url).origin;

    const session = await stripe().checkout.sessions.create({
      mode: 'payment',
      adaptive_pricing: { enabled: false }, // always charge in euros (no currency choice)
      line_items: products
        .filter((p) => items[p.code] > 0)
        .map((p) => ({
          quantity: items[p.code],
          price_data: {
            currency: 'eur',
            unit_amount: p.price_cents,
            product_data: { name: sizeName(p), description: pickupShown },
          },
        })),
      customer_email: email,
      client_reference_id: orderId,
      metadata: extra,
      payment_intent_data: { metadata: extra, description: `La Tarta order: ${pickup}` },
      expires_at: Math.floor(Date.now() / 1000) + 30 * 60,
      locale: lang, // 'pt' = Portuguese (Portugal), 'en' = English
      custom_text: {
        submit: { message: pickupShown },
      },
      success_url: `${origin}/order-confirmed.html?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${origin}/order.html?cancelled=${orderId}`,
    });

    await supabase.from('orders').update({
      stripe_session_id: session.id, lang,
      marketing_opt_in: marketing, marketing_opt_in_at: marketing ? new Date().toISOString() : null,
    }).eq('id', orderId);
    return json({ url: session.url });
  } catch (err) {
    console.error(err);
    await supabase.from('orders').update({ status: 'cancelled' }).eq('id', orderId);
    return json({ error: m('payment') }, 502);
  }
};

export const config = { path: '/api/create-checkout' };
