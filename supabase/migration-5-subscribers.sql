-- La Tarta: mailing list for news and offers (run once, after migration-4-gift-cards.sql)
-- Supabase: SQL Editor -> New query -> paste everything -> Run.
--
-- One list, fed by three places:
--   'site'  - the sign-up form on the home page
--   'order' - the optional box on the order page (added once the order is paid/confirmed)
--   'gift'  - the optional box on the gift card page (added once the card is paid)
-- To send a newsletter, export the view marketing_list (Table Editor -> marketing_list -> Export to CSV).

create table if not exists subscribers (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  email text not null unique,                 -- always stored in lower case
  name text,
  phone text,
  lang text not null default 'pt' check (lang in ('pt', 'en')),
  source text not null check (source in ('site', 'order', 'gift', 'manual')),
  whatsapp_ok boolean not null default false, -- also agreed to WhatsApp messages (phone given)
  status text not null default 'subscribed' check (status in ('subscribed', 'unsubscribed')),
  consented_at timestamptz not null default now(),
  consent_text text,                          -- the exact wording they agreed to, as proof
  unsubscribed_at timestamptz,
  token uuid not null unique default gen_random_uuid()  -- for the unsubscribe link
);
alter table subscribers enable row level security;
grant all on subscribers to service_role;

-- Add or re-subscribe someone. Returns their unsubscribe token and whether they are new.
create or replace function add_subscriber(
  p_email text, p_name text, p_phone text, p_lang text, p_source text,
  p_whatsapp boolean, p_consent_text text)
returns table (out_token uuid, out_new boolean)
language plpgsql as $$
declare
  v_email text := lower(trim(p_email));
  v_row subscribers%rowtype;
begin
  select * into v_row from subscribers where email = v_email for update;
  if not found then
    insert into subscribers (email, name, phone, lang, source, whatsapp_ok, consent_text)
    values (v_email, nullif(trim(p_name), ''), nullif(trim(p_phone), ''),
            case when p_lang = 'en' then 'en' else 'pt' end, p_source,
            coalesce(p_whatsapp, false) and nullif(trim(p_phone), '') is not null, p_consent_text)
    returning * into v_row;
    return query select v_row.token, true;
    return;
  end if;

  update subscribers set
    name = coalesce(nullif(trim(p_name), ''), name),
    phone = coalesce(nullif(trim(p_phone), ''), phone),
    lang = case when p_lang = 'en' then 'en' else 'pt' end,
    whatsapp_ok = whatsapp_ok or (coalesce(p_whatsapp, false) and coalesce(nullif(trim(p_phone), ''), phone) is not null),
    status = 'subscribed',
    consented_at = case when status = 'unsubscribed' then now() else consented_at end,
    consent_text = case when status = 'unsubscribed' then p_consent_text else consent_text end,
    unsubscribed_at = null
  where id = v_row.id;
  return query select v_row.token, v_row.status = 'unsubscribed';
end $$;

create or replace function unsubscribe(p_token uuid)
returns boolean
language sql as $$
  with u as (
    update subscribers set status = 'unsubscribed', unsubscribed_at = now()
    where token = p_token and status = 'subscribed' returning 1
  )
  select exists (select 1 from subscribers where token = p_token)
$$;

-- The list to send to
create or replace view marketing_list as
  select email, name, phone, whatsapp_ok, lang, source, consented_at,
         'https://latartalisboa.com/unsubscribe.html?t=' || token as unsubscribe_link
  from subscribers where status = 'subscribed'
  order by consented_at;
grant select on marketing_list to service_role;
revoke all on marketing_list from anon, authenticated;

-- Anyone who already ticked the box on a paid order or gift card
insert into subscribers (email, name, phone, lang, source, whatsapp_ok, consented_at, consent_text)
select distinct on (lower(email)) lower(email), customer_name, phone, lang, 'order', true,
       coalesce(marketing_opt_in_at, created_at), 'Order page checkbox (before the list existed)'
from orders where marketing_opt_in and status = 'paid'
order by lower(email), created_at desc
on conflict (email) do nothing;

insert into subscribers (email, name, phone, lang, source, whatsapp_ok, consented_at, consent_text)
select distinct on (lower(buyer_email)) lower(buyer_email), buyer_name, buyer_phone, lang, 'gift', true,
       coalesce(marketing_opt_in_at, created_at), 'Gift card page checkbox (before the list existed)'
from gift_cards where marketing_opt_in and status in ('active', 'expired')
order by lower(buyer_email), created_at desc
on conflict (email) do nothing;

revoke execute on function add_subscriber(text, text, text, text, text, boolean, text) from public, anon, authenticated;
revoke execute on function unsubscribe(uuid) from public, anon, authenticated;
grant execute on function add_subscriber(text, text, text, text, text, boolean, text) to service_role;
grant execute on function unsubscribe(uuid) to service_role;
