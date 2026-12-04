-- La Tarta: remember the language each order was placed in (run once)
-- Supabase: SQL Editor -> New query -> paste -> Run. Existing orders are kept (they get 'pt').
alter table orders add column if not exists lang text not null default 'pt' check (lang in ('pt', 'en'));
