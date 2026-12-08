import { db, stripe, json, markPaid } from '../lib/shared.mjs';

// GET /api/order-status?session_id=... -> details for the confirmation page
export default async (req, context) => {
  const sessionId = new URL(req.url).searchParams.get('session_id') || '';
  if (!/^(cs|gift)_[A-Za-z0-9_]+$/.test(sessionId)) return json({ error: 'Order not found.' }, 404);

  const supabase = db();
  const { data: order } = await supabase
    .from('orders').select('*').eq('stripe_session_id', sessionId).maybeSingle();
  if (!order) return json({ error: 'Order not found.' }, 404);

  let status = order.status;
  if (status !== 'paid' && sessionId.startsWith('cs_')) {
    // The webhook may not have arrived yet: ask Stripe directly
    const session = await stripe().checkout.sessions.retrieve(sessionId);
    if (session.payment_status === 'paid') {
      // Reply to the customer immediately; alerts and email go out in the background
      const work = markPaid(order.id, sessionId).catch((err) => console.error('markPaid failed', err));
      if (context?.waitUntil) context.waitUntil(work); else await work;
      status = 'paid';
    } else if (session.status === 'complete') {
      status = 'processing'; // e.g. MB WAY still being confirmed
    }
  }

  const base = {
    status,
    date: order.pickup_date,
    slot: order.slot_hour,
    items: order.items,
    total: order.total_cents,
    name: order.customer_name.split(' ')[0],
    gift: !!order.gift_card_id,
  };
  // The pickup address is only shown once the order is paid
  if (status === 'paid') base.pickupAddress = process.env.PICKUP_ADDRESS || null;
  return json(base);
};

export const config = { path: '/api/order-status' };
