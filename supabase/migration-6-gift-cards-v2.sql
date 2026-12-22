-- La Tarta: gift cards v2 (run once, after migration-5-subscribers.sql)
-- Supabase: SQL Editor -> New query -> paste everything -> Run.
--
-- Adds sending the card by email on a chosen day and hour, a private page for each card
-- (latartalisboa.com/presente.html?t=...), and starts the 3 months on the day the card is delivered.

alter table gift_cards add column if not exists delivery text not null default 'self'
  check (delivery in ('self', 'email'));         -- self: the buyer passes it on; email: we send it
alter table gift_cards add column if not exists recipient_email text;
alter table gift_cards add column if not exists send_at timestamptz;      -- when we email it (delivery = 'email')
alter table gift_cards add column if not exists sent_at timestamptz;      -- when it was delivered
alter table gift_cards add column if not exists page_token text unique;   -- secret part of the gift page link
alter table gift_cards add column if not exists send_attempts int not null default 0;

create index if not exists gift_cards_due on gift_cards (send_at) where sent_at is null and delivery = 'email';

-- Activate once paid. The 3 months to order start on the delivery day:
-- today for 'self', the chosen day for 'email'.
create or replace function activate_gift_card(p_id uuid, p_session text)
returns setof gift_cards
language sql as $$
  update gift_cards
     set status = 'active',
         paid_at = now(),
         sent_at = case when delivery = 'self' then now() else sent_at end,
         expires_on = ((coalesce(case when delivery = 'email' then send_at end, now())
                        at time zone 'Europe/Lisbon')::date + interval '3 months')::date
   where id = p_id and stripe_session_id = p_session and status = 'pending'
  returning *
$$;

-- Claim the cards whose email is due (each one only once, even if two runs overlap)
create or replace function claim_due_gift_cards()
returns setof gift_cards
language sql as $$
  update gift_cards g
     set sent_at = now(), send_attempts = send_attempts + 1
   where g.id in (
     select id from gift_cards
      where status = 'active' and delivery = 'email' and sent_at is null
        and send_at <= now() and send_attempts < 5
      for update skip locked)
  returning *
$$;

revoke execute on function activate_gift_card(uuid, text) from public, anon, authenticated;
revoke execute on function claim_due_gift_cards() from public, anon, authenticated;
grant execute on function activate_gift_card(uuid, text) to service_role;
grant execute on function claim_due_gift_cards() to service_role;

-- How the buyer signs the card ("De Rita e João"); empty = their first name
alter table gift_cards add column if not exists from_name text;

-- Gift orders follow the pickup hours of each date (date overrides), like normal orders
create or replace function redeem_gift_order(
  p_code text, p_pickup_date date, p_slot_hour int, p_size text,
  p_customer_name text, p_email text, p_phone text, p_nif text, p_notes text,
  p_lang text, p_marketing boolean)
returns table (out_order_id uuid, out_session text, out_remaining int)
language plpgsql as $$
declare
  s settings%rowtype;
  g gift_cards%rowtype;
  v_id uuid;
  v_session text := 'gift_' || replace(gen_random_uuid()::text, '-', '');
  v_start int;
  v_end int;
begin
  select * into s from settings where id = 1;

  select * into g from gift_cards where code = upper(p_code) for update;
  if not found or g.status <> 'active' then raise exception 'GIFT_INVALID'; end if;
  if lisbon_now()::date > g.expires_on then raise exception 'GIFT_EXPIRED'; end if;
  if g.cakes_used >= g.cakes_total then raise exception 'GIFT_USED'; end if;
  if p_size <> g.size then raise exception 'GIFT_WRONG_SIZE'; end if;

  -- pickup hours for that date (a date override can change them, as on the order page)
  select coalesce(a.slots_start, s.slots_start_hour), coalesce(a.slots_end, s.slots_end_hour)
    into v_start, v_end from get_availability() a where a.day = p_pickup_date;
  if v_start is null then v_start := s.slots_start_hour; v_end := s.slots_end_hour; end if;
  if p_slot_hour < v_start or p_slot_hour >= v_end then
    raise exception 'INVALID_SLOT';
  end if;

  perform pg_advisory_xact_lock(hashtext('basca-day-' || p_pickup_date::text));
  if not day_open_for_orders(p_pickup_date) then raise exception 'DAY_CLOSED'; end if;
  if day_capacity(p_pickup_date, p_size) - cakes_taken(p_pickup_date, p_size) < 1 then
    raise exception 'NOT_ENOUGH_CAPACITY';
  end if;

  insert into orders (status, pickup_date, slot_hour, items, cakes, total_cents,
                      customer_name, email, phone, nif, notes, hold_expires_at, paid_at,
                      stripe_session_id, lang, gift_card_id, marketing_opt_in, marketing_opt_in_at)
  values ('paid', p_pickup_date, p_slot_hour, jsonb_build_object('S', 0, 'L', 0) || jsonb_build_object(p_size, 1),
          1, 0, p_customer_name, p_email, p_phone, nullif(p_nif, ''), nullif(p_notes, ''), now(), now(),
          v_session, case when p_lang = 'en' then 'en' else 'pt' end, g.id,
          coalesce(p_marketing, false), case when p_marketing then now() end)
  returning id into v_id;

  update gift_cards set cakes_used = cakes_used + 1 where id = g.id;

  return query select v_id, v_session, g.cakes_total - g.cakes_used - 1;
end $$;
