-- Kiducatchis WhatsApp Vote/Unvote Audit Log upgrade
-- Run this ONCE in Supabase SQL Editor (after upgrade-whatsapp-automation.sql).

create table if not exists public.whatsapp_vote_events (
  id uuid primary key default gen_random_uuid(),
  poll_id uuid references public.whatsapp_polls(id) on delete set null,
  tournament_id uuid not null references public.tournaments(id) on delete cascade,
  player_id uuid not null references public.profiles(id) on delete cascade,
  action text not null check (action in ('voted', 'unvoted')),
  category text not null,
  option_label text not null default '',
  points_delta numeric(8,2) not null default 0,
  poll_date date not null default current_date,
  created_at timestamptz not null default now()
);

create index if not exists idx_wa_vote_events_tourney
  on public.whatsapp_vote_events (tournament_id, created_at desc);

create index if not exists idx_wa_vote_events_player
  on public.whatsapp_vote_events (player_id, created_at desc);

alter table public.whatsapp_vote_events enable row level security;

revoke all on public.whatsapp_vote_events from anon;
grant select on public.whatsapp_vote_events to authenticated;
grant all on public.whatsapp_vote_events to service_role;

drop policy if exists "core views whatsapp vote events" on public.whatsapp_vote_events;
create policy "core views whatsapp vote events"
  on public.whatsapp_vote_events for select to authenticated
  using (public.is_core());

alter table public.whatsapp_vote_events replica identity full;
do $$ begin
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime'
      and schemaname = 'public'
      and tablename = 'whatsapp_vote_events'
  ) then
    alter publication supabase_realtime add table public.whatsapp_vote_events;
  end if;
end $$;
