import { db, stripe, json, makeGiftCode } from '../lib/shared.mjs';

// [English, Portuguese]
const MSG = {
  method: ['Method not allowed', 'Método não permitido'],
  invalid: ['Invalid request.', 'Pedido inválido.'],
  size: ['Choose a size.', 'Escolhe o tamanho.'],
  qty: ['Choose 1 to 5 cakes.', 'Escolhe entre 1 e 5 cheesecakes.'],
  name: ['Add your name.', 'Indica o teu nome.'],
  email: ['Check your email address.', 'Verifica o teu email.'],
  phone: ['Check your phone number.', 'Verifica o teu número de telemóvel.'],
  nif: ['A Portuguese NIF has 9 digits.', 'O NIF tem 9 dígitos.'],
  generic: ['Something went wrong. Try again in a minute.', 'Algo correu mal. Tenta de novo daqui a um minuto.'],
  payment: ['Payment could not be started. Try again in a minute.', 'Não foi possível iniciar o pagamento. Tenta de novo daqui a um minuto.'],
};

const clean = (v, max) => String(v ?? '').trim().slice(0, max);

// POST /api/create-gift-checkout -> creates an (unpaid) gift card and sends the buyer to Stripe
export default async (req) => {
  if (req.method !== 'POST') return json({ error: MSG.method[0] }, 405);
  let body;
  try { body = await req.json(); } catch { return json({ error: MSG.invalid[0] }, 400); }

  const lang = body.lang === 'en' ? 'en' : 'pt';
  const m = (key) => MSG[key][lang === 'en' ? 0 : 1];

  const size = body.size === 'S' || body.size === 'L' ? body.size : null;
  const qty = Number(body.qty);
  const name = clean(body.name, 80);
  const email = clean(body.email, 120).toLowerCase();
  const phone = clean(body.phone, 30);
  const nif = clean(body.nif, 20).replace(/\s/g, '');
  const recipient = clean(body.recipient, 60);
  const message = clean(body.message, 200);
  const marketing = body.marketing === true;

  if (!size) return json({ error: m('size') }, 400);
  if (!Number.isInteger(qty) || qty < 1 || qty > 5) return json({ error: m('qty') }, 400);
  if (name.length < 2) return json({ error: m('name') }, 400);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return json({ error: m('email') }, 400);
  if (phone.replace(/\D/g, '').length < 9) return json({ error: m('phone') }, 400);
  if (nif && !/^\d{9}$/.test(nif)) return json({ error: m('nif') }, 400);

  const supabase = db();
  const { data: product } = await supabase
    .from('products').select('code,price_cents').eq('code', size).eq('active', true).maybeSingle();
  if (!product) return json({ error: m('generic') }, 400);
  const total = product.price_cents * qty;

  // Create the card (code is only shown to the buyer once paid). Retry on the rare duplicate code.
  let card;
  for (let attempt = 0; attempt < 5 && !card; attempt++) {
    const { data, error } = await supabase.from('gift_cards').insert({
      code: makeGiftCode(), size, cakes_total: qty, price_cents: total,
      buyer_name: name, buyer_email: email, buyer_phone: phone, buyer_nif: nif || null,
      recipient_name: recipient || null, message: message || null, lang,
      marketing_opt_in: marketing, marketing_opt_in_at: marketing ? new Date().toISOString() : null,
    }).select().single();
    if (data) card = data;
    else if (error?.code !== '23505') { console.error(error); return json({ error: m('generic') }, 500); }
  }
  if (!card) return json({ error: m('generic') }, 500);

  try {
    const what = lang === 'en'
      ? `Gift card: ${qty === 1 ? '1 cheesecake' : `${qty} cheesecakes`}, Size ${size}`
      : `Gift card: ${qty === 1 ? '1 cheesecake' : `${qty} cheesecakes`}, Tamanho ${size}`;
    const note = lang === 'en'
      ? 'Each cake is ordered separately on the site, within 3 months. You will get the code by email.'
      : 'Cada cheesecake é encomendado à parte no site, no prazo de 3 meses. Recebes o código por email.';
    const extra = { gift_card_id: card.id, nif: nif || '', phone };
    const origin = new URL(req.url).origin;

    const session = await stripe().checkout.sessions.create({
      mode: 'payment',
      line_items: [{
        quantity: qty,
        price_data: {
          currency: 'eur',
          unit_amount: product.price_cents,
          product_data: { name: what, description: note },
        },
      }],
      customer_email: email,
      client_reference_id: card.id,
      metadata: extra,
      payment_intent_data: { metadata: extra, description: `La Tarta gift card: ${qty}× Size ${size}` },
      expires_at: Math.floor(Date.now() / 1000) + 30 * 60,
      locale: lang,
      custom_text: { submit: { message: note } },
      success_url: `${origin}/gift-confirmed.html?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${origin}/gift.html?cancelled=1`,
    });
    await supabase.from('gift_cards').update({ stripe_session_id: session.id }).eq('id', card.id);
    return json({ url: session.url });
  } catch (err) {
    console.error(err);
    await supabase.from('gift_cards').update({ status: 'cancelled' }).eq('id', card.id);
    return json({ error: m('payment') }, 502);
  }
};

export const config = { path: '/api/create-gift-checkout' };
