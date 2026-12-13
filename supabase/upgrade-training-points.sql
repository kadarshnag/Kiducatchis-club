-- Kiducatchis Tournament Training Points System upgrade
-- Run this ONCE in Supabase SQL Editor if upgrading an existing database.

create table if not exists public.tournament_point_programs (
  tournament_id uuid primary key references public.tournaments(id) on delete cascade,
  starts_on date not null,
  ends_on date not null,
  total_sundays integer not null default 13 check (total_sundays between 1 and 52),
  sunday_points numeric(6,2) not null default 8 check (sunday_points >= 0),
  throwset_points numeric(6,2) not null default 3 check (throwset_points >= 0),
  personal_points numeric(6,2) not null default 2 check (personal_points >= 0),
  min_expected_points numeric(8,2) not null default 104 check (min_expected_points >= 0),
  warning_threshold numeric(8,2) not null default 100 check (warning_threshold >= 0),
  reward_threshold numeric(8,2) not null default 200 check (reward_threshold >= 0),
  notes text not null default '',
  updated_by uuid references public.profiles(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint valid_program_dates check (ends_on >= starts_on)
);

create table if not exists public.training_point_logs (
  id uuid primary key default gen_random_uuid(),
  tournament_id uuid not null references public.tournaments(id) on delete cascade,
  player_id uuid not null references public.profiles(id) on delete cascade,
  category text not null check (category in ('sunday_practice', 'throwset', 'personal', 'other')),
  points numeric(8,2) not null check (points <> 0 and points between -500 and 500),
  occurred_on date not null default current_date,
  note text not null default '',
  created_by uuid default auth.uid() references public.profiles(id) on delete set null,
  created_at timestamptz not null default now()
);

grant select, insert, update, delete on public.tournament_point_programs to authenticated;
grant select, insert, delete on public.training_point_logs to authenticated;

alter table public.tournament_point_programs enable row level security;
alter table public.training_point_logs enable row level security;

drop policy if exists "signed in members view point programs" on public.tournament_point_programs;
create policy "signed in members view point programs"
  on public.tournament_point_programs for select to authenticated
  using (public.user_role() is not null);

drop policy if exists "core inserts point programs" on public.tournament_point_programs;
create policy "core inserts point programs"
  on public.tournament_point_programs for insert to authenticated
  with check (public.is_core());

drop policy if exists "core updates point programs" on public.tournament_point_programs;
create policy "core updates point programs"
  on public.tournament_point_programs for update to authenticated
  using (public.is_core()) with check (public.is_core());

drop policy if exists "core deletes point programs" on public.tournament_point_programs;
create policy "core deletes point programs"
  on public.tournament_point_programs for delete to authenticated
  using (public.is_core());

drop policy if exists "signed in members view point logs" on public.training_point_logs;
create policy "signed in members view point logs"
  on public.training_point_logs for select to authenticated
  using (public.user_role() is not null);

drop policy if exists "core inserts point logs" on public.training_point_logs;
create policy "core inserts point logs"
  on public.training_point_logs for insert to authenticated
  with check (public.is_core() and created_by = (select auth.uid()));

drop policy if exists "core deletes point logs" on public.training_point_logs;
create policy "core deletes point logs"
  on public.training_point_logs for delete to authenticated
  using (public.is_core());

create index if not exists idx_training_logs_tourney on public.training_point_logs(tournament_id, occurred_on desc);
create index if not exists idx_training_logs_player on public.training_point_logs(player_id, tournament_id);

alter table public.tournament_point_programs replica identity full;
alter table public.training_point_logs replica identity full;
do $$ begin
  if not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'tournament_point_programs') then
    alter publication supabase_realtime add table public.tournament_point_programs;
  end if;
  if not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'training_point_logs') then
    alter publication supabase_realtime add table public.training_point_logs;
  end if;
end $$;
