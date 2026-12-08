-- La Tarta: gift cards + marketing consent (run once, after migration-3-lang.sql)
-- Supabase: SQL Editor -> New query -> paste everything -> Run. Existing orders are kept.
--
-- A gift card is a pack of 1 to 5 cakes of one size (S or L). Each cake is ordered
-- separately on the order page with the card's code, until the card's expiry date
-- (3 months after purchase). The pickup day can be later, within the booking window.

-- ---------------------------------------------------------------
-- Marketing consent (unticked checkbox on the order and gift card pages)
-- ---------------------------------------------------------------
alter table orders add column if not exists marketing_opt_in boolean not null default false;
alter table orders add column if not exists marketing_opt_in_at timestamptz;

-- ---------------------------------------------------------------
-- Gift cards
-- ---------------------------------------------------------------
create table if not exists gift_cards (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  code text not null unique,                    -- e.g. LT-7KQ2-M9XD, shown only once paid
  status text not null default 'pending'
    check (status in ('pending', 'active', 'expired', 'cancelled', 'refunded')),
  size text not null check (size in ('S', 'L')),
  cakes_total int not null check (cakes_total between 1 and 5),
  cakes_used int not null default 0 check (cakes_used >= 0),
  price_cents int not null,                     -- what the buyer paid in total
  buyer_name text not null,
  buyer_email text not null,
  buyer_phone text not null,
  buyer_nif text,
  recipient_name text,
  message text,
  lang text not null default 'pt' check (lang in ('pt', 'en')),
  marketing_opt_in boolean not null default false,
  marketing_opt_in_at timestamptz,
  stripe_session_id text unique,
  paid_at timestamptz,
  expires_on date,                              -- last day to place an order with it
  check (cakes_used <= cakes_total)
);
alter table gift_cards enable row level security;
grant all on gift_cards to service_role;

-- Orders paid with a gift card point to it
alter table orders add column if not exists gift_card_id uuid references gift_cards(id);
create index if not exists orders_gift_card on orders (gift_card_id);

-- ---------------------------------------------------------------
-- Activate a gift card once Stripe confirms payment (safe to call twice)
-- ---------------------------------------------------------------
create or replace function activate_gift_card(p_id uuid, p_session text)
returns setof gift_cards
language sql as $$
  update gift_cards
     set status = 'active',
         paid_at = now(),
         expires_on = ((now() at time zone 'Europe/Lisbon')::date + interval '3 months')::date
   where id = p_id and stripe_session_id = p_session and status = 'pending'
  returning *
$$;

-- ---------------------------------------------------------------
-- Check a code (used by the order page before the customer confirms)
-- ---------------------------------------------------------------
create or replace function gift_card_lookup(p_code text)
returns table (size text, remaining int, expires_on date, status text)
language sql stable as $$
  select g.size, g.cakes_total - g.cakes_used, g.expires_on,
         case
           when g.status = 'active' and lisbon_now()::date > g.expires_on then 'expired'
           when g.status = 'active' and g.cakes_used >= g.cakes_total then 'used'
           else g.status
         end
  from gift_cards g where g.code = upper(p_code)
$$;

-- ---------------------------------------------------------------
-- Place an order with a gift card: checks the card and the day's capacity,
-- creates the order as paid and uses one cake from the card, all in one step.
-- ---------------------------------------------------------------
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
begin
  select * into s from settings where id = 1;

  select * into g from gift_cards where code = upper(p_code) for update;
  if not found or g.status <> 'active' then raise exception 'GIFT_INVALID'; end if;
  if lisbon_now()::date > g.expires_on then raise exception 'GIFT_EXPIRED'; end if;
  if g.cakes_used >= g.cakes_total then raise exception 'GIFT_USED'; end if;
  if p_size <> g.size then raise exception 'GIFT_WRONG_SIZE'; end if;

  if p_slot_hour < s.slots_start_hour or p_slot_hour >= s.slots_end_hour then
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

-- If you cancel or refund a gift card order in the Table Editor (status -> cancelled/refunded),
-- the cake goes back on the card automatically.
create or replace function give_back_gift_cake() returns trigger
language plpgsql as $$
begin
  if old.gift_card_id is not null and old.status = 'paid'
     and new.status in ('cancelled', 'refunded') then
    update gift_cards set cakes_used = greatest(cakes_used - 1, 0) where id = old.gift_card_id;
  end if;
  return new;
end $$;
drop trigger if exists orders_give_back_gift_cake on orders;
create trigger orders_give_back_gift_cake after update of status on orders
  for each row execute function give_back_gift_cake();

revoke execute on function activate_gift_card(uuid, text) from public, anon, authenticated;
revoke execute on function gift_card_lookup(text) from public, anon, authenticated;
revoke execute on function redeem_gift_order(text, date, int, text, text, text, text, text, text, text, boolean) from public, anon, authenticated;
grant execute on function activate_gift_card(uuid, text) to service_role;
grant execute on function gift_card_lookup(text) to service_role;
grant execute on function redeem_gift_order(text, date, int, text, text, text, text, text, text, text, boolean) to service_role;
