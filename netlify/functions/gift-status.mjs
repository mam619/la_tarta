import { db, stripe, json } from '../lib/shared.mjs';
import { activateGiftCard, giftPageUrl, giftPdfUrl, sendWhen } from '../lib/gift.mjs';

// GET /api/gift-status?session_id=... -> the gift card, for the page shown after payment
export default async (req, context) => {
  const sessionId = new URL(req.url).searchParams.get('session_id') || '';
  if (!/^cs_[A-Za-z0-9_]+$/.test(sessionId)) return json({ error: 'Gift card not found.' }, 404);
  const supabase = db();
  let { data: card } = await supabase.from('gift_cards').select('*').eq('stripe_session_id', sessionId).maybeSingle();
  if (!card) return json({ error: 'Gift card not found.' }, 404);

  let status = card.status;
  if (status === 'pending') {
    // The webhook may not have arrived yet: ask Stripe directly
    const session = await stripe().checkout.sessions.retrieve(sessionId);
    if (session.payment_status === 'paid') {
      const work = activateGiftCard(card.id, sessionId).catch((err) => console.error('activateGiftCard failed', err));
      if (context?.waitUntil) context.waitUntil(work); else await work;
      ({ data: card } = await supabase.from('gift_cards').select('*').eq('id', card.id).single());
      status = card.status === 'pending' ? 'processing' : card.status;
    } else if (session.status === 'complete') {
      status = 'processing'; // e.g. MB WAY still being confirmed
    }
  }
  const out = { status, size: card.size, cakes: card.cakes_total, total: card.price_cents, name: card.buyer_name.split(' ')[0] };
  if (status === 'active') {
    Object.assign(out, {
      code: card.code, expires: card.expires_on, recipient: card.recipient_name,
      from: card.from_name || card.buyer_name.split(' ')[0], message: card.message,
      delivery: card.delivery, recipientEmail: card.recipient_email,
      sendWhen: card.delivery === 'email' ? sendWhen(card) : null,
      pageUrl: giftPageUrl(card), pdfUrl: giftPdfUrl(card),
    });
  }
  return json(out);
};

export const config = { path: '/api/gift-status' };
