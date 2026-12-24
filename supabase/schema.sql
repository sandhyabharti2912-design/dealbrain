-- DealBrain Persistent Cloud Store (Supabase Postgres)
-- Run this once inside Supabase Dashboard -> SQL Editor -> New Query

create table if not exists public.dealbrain_store (
  id text primary key,
  payload jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);

-- Keep updated_at fresh on every upsert
create or replace function public.set_dealbrain_updated_at()
returns trigger as $$
begin
  new.updated_at = now();
  return new;
end;
$$ language plpgsql;

drop trigger if exists trg_dealbrain_updated_at on public.dealbrain_store;
create trigger trg_dealbrain_updated_at
before update on public.dealbrain_store
for each row execute function public.set_dealbrain_updated_at();

-- Lock table down with RLS (only server-side SUPABASE_SERVICE_ROLE_KEY can read/write)
alter table public.dealbrain_store enable row level security;
