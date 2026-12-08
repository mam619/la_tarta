import { db, json } from '../lib/shared.mjs';

// POST /api/unsubscribe { token } -> removes the person from the news and offers list.
// POST (not GET) so that email link scanners opening the page don't unsubscribe people by accident.
export default async (req) => {
  if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405);
  const { token } = await req.json().catch(() => ({}));
  if (!/^[0-9a-f-]{36}$/i.test(String(token || ''))) return json({ ok: false }, 404);
  const { data, error } = await db().rpc('unsubscribe', { p_token: token });
  if (error) { console.error(error); return json({ error: 'Try again in a minute.' }, 500); }
  return data === true ? json({ ok: true }) : json({ ok: false }, 404);
};

export const config = { path: '/api/unsubscribe' };
