-- Kiducatchis WhatsApp Phone Privacy Fix
-- Run this ONCE in Supabase SQL Editor.
--
-- Moves whatsapp_phone and whatsapp_lid out of the publicly readable public.profiles
-- table into a private public.profile_whatsapp_links table accessible ONLY to
-- service_role (the bot) and authenticated Council/Admin (public.is_core()).
-- Existing linked players are migrated automatically before dropping the old columns.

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

-- Migrate any existing links from public.profiles if those columns still exist.
do $$ begin
  if exists (
    select 1 from information_schema.columns
    where table_schema = 'public'
      and table_name = 'profiles'
      and column_name = 'whatsapp_phone'
  ) then
    insert into public.profile_whatsapp_links (player_id, whatsapp_phone, whatsapp_lid, updated_at)
    select id, nullif(whatsapp_phone, ''), nullif(whatsapp_lid, ''), now()
    from public.profiles
    where (whatsapp_phone is not null and whatsapp_phone <> '')
       or (whatsapp_lid is not null and whatsapp_lid <> '')
    on conflict (player_id) do update
      set whatsapp_phone = coalesce(excluded.whatsapp_phone, public.profile_whatsapp_links.whatsapp_phone),
          whatsapp_lid = coalesce(excluded.whatsapp_lid, public.profile_whatsapp_links.whatsapp_lid),
          updated_at = now();
  end if;
end $$;

-- Drop public columns & old indexes so phone numbers are never exposed on public.profiles.
drop index if exists public.idx_profiles_whatsapp_phone;
drop index if exists public.idx_profiles_whatsapp_lid;

alter table public.profiles
  drop column if exists whatsapp_phone,
  drop column if exists whatsapp_lid;
