import { json, addSubscriber, sendWelcomeEmail, CONSENT_TEXT } from '../lib/shared.mjs';

// POST /api/subscribe { email, name?, phone?, lang, website } -> joins the news and offers list
export default async (req, context) => {
  if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405);
  let body;
  try { body = await req.json(); } catch { return json({ error: 'Invalid request.' }, 400); }
  const lang = body.lang === 'en' ? 'en' : 'pt';

  // Hidden field that people never fill in: anything there is a bot. Pretend it worked.
  if (body.website) return json({ ok: true });

  const email = String(body.email || '').trim().toLowerCase().slice(0, 120);
  const name = String(body.name || '').trim().slice(0, 80);
  const phone = String(body.phone || '').trim().slice(0, 30);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return json({ error: lang === 'en' ? 'Check your email address.' : 'Verifica o teu email.' }, 400);
  }
  if (phone && phone.replace(/\D/g, '').length < 9) {
    return json({ error: lang === 'en' ? 'Check your phone number.' : 'Verifica o número de telemóvel.' }, 400);
  }

  try {
    const { token, isNew } = await addSubscriber({
      email, name, phone, lang, source: 'site', whatsapp: !!phone, consentText: CONSENT_TEXT.form[lang],
    });
    if (isNew) {
      const work = sendWelcomeEmail({ email, name, lang, token }).catch((err) => console.error('Welcome email failed', err));
      if (context?.waitUntil) context.waitUntil(work); else await work;
    }
    return json({ ok: true });
  } catch (err) {
    console.error(err);
    return json({ error: lang === 'en' ? 'Something went wrong. Try again in a minute.' : 'Algo correu mal. Tenta de novo daqui a um minuto.' }, 500);
  }
};

export const config = { path: '/api/subscribe' };
