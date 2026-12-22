import { sendDueGiftCards } from '../lib/gift.mjs';

// Every 15 minutes: emails the gift cards whose chosen day and hour have come
export default async () => {
  const sent = await sendDueGiftCards();
  if (sent) console.log(`Sent ${sent} gift card(s)`);
  return new Response('ok');
};

export const config = { schedule: '*/15 * * * *' };
