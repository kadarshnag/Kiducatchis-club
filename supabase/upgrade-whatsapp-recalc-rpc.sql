-- Kiducatchis WhatsApp Vote Recalculation RPC
-- Run this ONCE in Supabase SQL Editor (after upgrade-whatsapp-automation.sql
-- and upgrade-whatsapp-vote-history.sql).
--
-- Allows Council/Admin (via the website button) or service_role (via bot !recalc)
-- to safely recalculate all WhatsApp poll points for a tournament:
--   1. Replays any pending whatsapp_unmatched_votes for players who are now linked.
--   2. Applies the latest voted/unvoted state from whatsapp_vote_events to
--      training_point_logs (source = 'whatsapp_poll' only; never touches manual points).
--   3. Removes any whatsapp_poll log whose latest audit event is 'unvoted'.

create or replace function public.core_recalculate_whatsapp_votes(p_tournament_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_role text := current_setting('request.jwt.claim.role', true);
  v_sunday_pts numeric(8,2) := 8;
  v_throwset_pts numeric(8,2) := 3;
  v_personal_pts numeric(8,2) := 2;
  v_replayed integer := 0;
  v_inserted integer := 0;
  v_updated integer := 0;
  v_removed integer := 0;
  v_uv record;
  v_opt text;
  v_meta jsonb;
  v_cat text;
  v_pts numeric(8,2);
  v_ev record;
  v_existing record;
begin
  if not (public.is_core() or v_role = 'service_role') then
    raise exception 'Council or administrator access required';
  end if;

  if p_tournament_id is null then
    raise exception 'Tournament ID is required';
  end if;

  select
    coalesce(sunday_points, 8),
    coalesce(throwset_points, 3),
    coalesce(personal_points, 2)
  into v_sunday_pts, v_throwset_pts, v_personal_pts
  from public.tournament_point_programs
  where tournament_id = p_tournament_id;

  -- 1. Replay unmatched votes whose voter phone or LID is now linked to an active profile.
  for v_uv in
    select
      uv.id,
      uv.poll_id,
      uv.selected_options,
      wp.tournament_id,
      wp.poll_date,
      wp.options_map,
      p.id as player_id
    from public.whatsapp_unmatched_votes uv
    join public.whatsapp_polls wp on wp.id = uv.poll_id
    join public.profile_whatsapp_links wl on (
      (uv.voter_lid is not null and uv.voter_lid <> '' and wl.whatsapp_lid = uv.voter_lid)
      or (uv.voter_phone is not null and uv.voter_phone <> '' and wl.whatsapp_phone = uv.voter_phone)
    )
    join public.profiles p on p.id = wl.player_id and p.is_active = true
    where wp.tournament_id = p_tournament_id
  loop
    for v_opt in
      select jsonb_array_elements_text(coalesce(v_uv.selected_options, '[]'::jsonb))
    loop
      v_meta := v_uv.options_map -> v_opt;
      if v_meta is null then
        continue;
      end if;

      v_cat := v_meta ->> 'category';
      if v_cat is null or v_cat not in ('sunday_practice', 'throwset', 'personal', 'other') then
        continue;
      end if;

      v_pts := coalesce(
        nullif((v_meta ->> 'points')::numeric, 0),
        case v_cat
          when 'sunday_practice' then v_sunday_pts
          when 'throwset' then v_throwset_pts
          when 'personal' then v_personal_pts
          else 0
        end
      );

      if v_pts = 0 then
        continue;
      end if;

      -- Only log a 'voted' audit event if this category is not already active for this poll+player
      if not exists (
        select 1 from public.training_point_logs
        where poll_id = v_uv.poll_id
          and player_id = v_uv.player_id
          and category = v_cat
          and source = 'whatsapp_poll'
      ) then
        insert into public.whatsapp_vote_events (
          poll_id, tournament_id, player_id, action, category, option_label, points_delta, poll_date
        ) values (
          v_uv.poll_id, v_uv.tournament_id, v_uv.player_id, 'voted', v_cat, v_opt, v_pts, v_uv.poll_date
        );
      end if;

      v_replayed := v_replayed + 1;
    end loop;

    delete from public.whatsapp_unmatched_votes where id = v_uv.id;
  end loop;

  -- 2. Reconcile training_point_logs from the latest event per (poll_id, player_id, category).
  for v_ev in
    select distinct on (e.poll_id, e.player_id, e.category)
      e.poll_id,
      e.player_id,
      e.category,
      e.action,
      e.points_delta,
      e.poll_date,
      coalesce(wp.poll_date, e.poll_date) as effective_date
    from public.whatsapp_vote_events e
    left join public.whatsapp_polls wp on wp.id = e.poll_id
    where e.tournament_id = p_tournament_id
      and e.poll_id is not null
      and e.category in ('sunday_practice', 'throwset', 'personal', 'other')
    order by e.poll_id, e.player_id, e.category, e.created_at desc, e.id desc
  loop
    select id, points into v_existing
    from public.training_point_logs
    where poll_id = v_ev.poll_id
      and player_id = v_ev.player_id
      and category = v_ev.category
      and source = 'whatsapp_poll'
    limit 1;

    if v_ev.action = 'unvoted' then
      if v_existing.id is not null then
        delete from public.training_point_logs where id = v_existing.id;
        v_removed := v_removed + 1;
      end if;
    elsif v_ev.action = 'voted' then
      v_pts := coalesce(
        nullif(abs(v_ev.points_delta), 0),
        case v_ev.category
          when 'sunday_practice' then v_sunday_pts
          when 'throwset' then v_throwset_pts
          when 'personal' then v_personal_pts
          else 0
        end
      );

      if v_pts = 0 then
        continue;
      end if;

      if v_existing.id is null then
        insert into public.training_point_logs (
          tournament_id, player_id, category, points, occurred_on, note, source, poll_id
        ) values (
          p_tournament_id,
          v_ev.player_id,
          v_ev.category,
          v_pts,
          v_ev.effective_date,
          'WhatsApp poll (' || v_ev.effective_date::text || ')',
          'whatsapp_poll',
          v_ev.poll_id
        )
        on conflict (poll_id, player_id, category) do update
          set points = excluded.points,
              occurred_on = excluded.occurred_on,
              source = 'whatsapp_poll';
        v_inserted := v_inserted + 1;
      elsif v_existing.points <> v_pts then
        update public.training_point_logs
        set points = v_pts,
            occurred_on = v_ev.effective_date
        where id = v_existing.id;
        v_updated := v_updated + 1;
      end if;
    end if;
  end loop;

  return jsonb_build_object(
    'inserted', v_inserted,
    'updated', v_updated,
    'removed', v_removed,
    'replayed_unmatched', v_replayed
  );
end;
$$;

revoke all on function public.core_recalculate_whatsapp_votes(uuid) from public;
grant execute on function public.core_recalculate_whatsapp_votes(uuid) to authenticated, service_role;
