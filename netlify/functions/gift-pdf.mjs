import { db } from '../lib/shared.mjs';
import { buildGiftPdf } from '../lib/gift.mjs';

// GET /api/gift-pdf?t=... -> the printable gift card
export default async (req) => {
  const token = new URL(req.url).searchParams.get('t') || '';
  if (!/^[A-Za-z0-9_-]{20,40}$/.test(token)) return new Response('Not found', { status: 404 });
  const { data: card } = await db().from('gift_cards').select('*').eq('page_token', token).maybeSingle();
  if (!card || !['active', 'expired'].includes(card.status)) return new Response('Not found', { status: 404 });
  const pdf = await buildGiftPdf(card);
  return new Response(pdf, {
    headers: {
      'Content-Type': 'application/pdf',
      'Content-Disposition': `inline; filename="La Tarta gift card ${card.code}.pdf"`,
      'Cache-Control': 'private, no-store',
    },
  });
};

export const config = { path: '/api/gift-pdf' };
