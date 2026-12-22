import { db, json, lisbonNow } from '../lib/shared.mjs';
import { giftPdfUrl } from '../lib/gift.mjs';

// GET /api/gift-page?t=... -> what the gift page shows (the secret link is the only key)
export default async (req) => {
  const token = new URL(req.url).searchParams.get('t') || '';
  if (!/^[A-Za-z0-9_-]{20,40}$/.test(token)) return json({ error: 'not_found' }, 404);
  const supabase = db();
  const { data: card } = await supabase.from('gift_cards').select('*').eq('page_token', token).maybeSingle();
  if (!card || !['active', 'expired'].includes(card.status)) return json({ error: 'not_found' }, 404);
  const { data: orders } = await supabase.from('orders')
    .select('pickup_date,slot_hour,items').eq('gift_card_id', card.id).eq('status', 'paid').order('pickup_date');
  const today = lisbonNow().date;
  const remaining = card.cakes_total - card.cakes_used;
  return json({
    code: card.code, size: card.size, total: card.cakes_total, used: card.cakes_used, remaining,
    expires: card.expires_on, expired: !!card.expires_on && today > card.expires_on,
    recipient: card.recipient_name, from: card.from_name || card.buyer_name.split(' ')[0], message: card.message,
    lang: card.lang, pdfUrl: giftPdfUrl(card),
    orders: (orders || []).map((o) => ({ date: o.pickup_date, slot: o.slot_hour, upcoming: o.pickup_date >= today })),
  });
};

export const config = { path: '/api/gift-page' };
