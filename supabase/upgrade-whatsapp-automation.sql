-- Kiducatchis WhatsApp Poll Automation upgrade
-- Run this ONCE in Supabase SQL Editor after upgrade-training-points.sql.

-- 1. Map each club member to their WhatsApp phone number and privacy LID
--    in a PRIVATE table (never on publicly readable public.profiles).
create table if not exists public.profile_whatsapp_links (
  player_id uuid primary key references public.profiles(id) on delete cascade,
  whatsapp_phone text,
  whatsapp_lid text,
  updated_at timestamptz not null default now()
);

create unique index if not exists idx_profile_wa_links_phone
  on public.profile_whatsapp_links (whatsapp_phone)
  where whatsapp_phone is not null and whatsapp_phone <> '';

create unique index if not exists idx_profile_wa_links_lid
  on public.profile_whatsapp_links (whatsapp_lid)
  where whatsapp_lid is not null and whatsapp_lid <> '';

alter table public.profile_whatsapp_links enable row level security;

revoke all on public.profile_whatsapp_links from anon;
revoke all on public.profile_whatsapp_links from authenticated;
grant select on public.profile_whatsapp_links to authenticated;
grant all on public.profile_whatsapp_links to service_role;

drop policy if exists "core views profile whatsapp links" on public.profile_whatsapp_links;
create policy "core views profile whatsapp links"
  on public.profile_whatsapp_links for select to authenticated
  using (public.is_core());

-- 2. Track every poll sent by the WhatsApp bot (including messageSecret for restart-safe decryption).
create table if not exists public.whatsapp_polls (
  id uuid primary key default gen_random_uuid(),
  tournament_id uuid not null references public.tournaments(id) on delete cascade,
  group_jid text not null,
  wa_message_id text not null unique,
  poll_date date not null default current_date,
  options_map jsonb not null default '{}'::jsonb,
  poll_message jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_whatsapp_polls_date
  on public.whatsapp_polls (tournament_id, poll_date desc);

-- 3. Capture votes from WhatsApp numbers/LIDs not yet linked to a profile.
create table if not exists public.whatsapp_unmatched_votes (
  id uuid primary key default gen_random_uuid(),
  poll_id uuid not null references public.whatsapp_polls(id) on delete cascade,
  voter_jid text not null,
  voter_phone text,
  voter_lid text,
  selected_options jsonb not null default '[]'::jsonb,
  updated_at timestamptz not null default now(),
  unique (poll_id, voter_jid)
);

-- 4. Tag bot-synced rows in training_point_logs so vote/unvote sync is idempotent
--    and never interferes with manual points added by council.
alter table public.training_point_logs
  add column if not exists source text not null default 'manual',
  add column if not exists poll_id uuid references public.whatsapp_polls(id) on delete set null;

do $$ begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'training_point_logs_source_check'
      and conrelid = 'public.training_point_logs'::regclass
  ) then
    alter table public.training_point_logs
      add constraint training_point_logs_source_check
      check (source in ('manual', 'whatsapp_poll'));
  end if;
end $$;

-- Non-partial unique index so Supabase/PostgREST ON CONFLICT (poll_id, player_id, category)
-- works cleanly; NULL poll_id values remain distinct in PostgreSQL so manual rows never conflict.
create unique index if not exists idx_training_logs_poll_player_cat
  on public.training_point_logs (poll_id, player_id, category);

-- 5. RLS: service_role manages polls and unmatched votes; council/admin can inspect.
alter table public.whatsapp_polls enable row level security;
alter table public.whatsapp_unmatched_votes enable row level security;

revoke all on public.whatsapp_polls from anon;
revoke all on public.whatsapp_unmatched_votes from anon;
grant select on public.whatsapp_polls to authenticated;
grant select on public.whatsapp_unmatched_votes to authenticated;
grant all on public.whatsapp_polls to service_role;
grant all on public.whatsapp_unmatched_votes to service_role;

drop policy if exists "core views whatsapp polls" on public.whatsapp_polls;
create policy "core views whatsapp polls"
  on public.whatsapp_polls for select to authenticated
  using (public.is_core());

drop policy if exists "core views unmatched whatsapp votes" on public.whatsapp_unmatched_votes;
create policy "core views unmatched whatsapp votes"
  on public.whatsapp_unmatched_votes for select to authenticated
  using (public.is_core());

-- 6. Audit log of every WhatsApp vote and unvote event (viewable by council/admin in site).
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
