import { db, json, normalizeGiftCode } from '../lib/shared.mjs';

// POST /api/gift-check { code } -> is the code valid, which size and how many cakes are left
export default async (req) => {
  if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405);
  const { code } = await req.json().catch(() => ({}));
  const normalized = normalizeGiftCode(code);
  if (!normalized) return json({ status: 'invalid' });

  const { data, error } = await db().rpc('gift_card_lookup', { p_code: normalized });
  if (error) { console.error(error); return json({ error: 'Try again in a minute.' }, 500); }
  const card = data?.[0];
  if (!card || card.status === 'pending' || card.status === 'cancelled' || card.status === 'refunded') {
    return json({ status: 'invalid' });
  }
  return json({
    status: card.status, // active | expired | used
    code: normalized,
    size: card.size,
    remaining: card.remaining,
    expires: card.expires_on,
  });
};

export const config = { path: '/api/gift-check' };
