import { createClient } from '@supabase/supabase-js';
import { BufferJSON } from '@whiskeysockets/baileys';
import {
  buildVoteEventRows,
  diffPollCategories,
  mapSelectedOptionsToCategories,
  normalizePhone
} from './logic.js';

export function createDb(url, serviceRoleKey) {
  if (!url || !serviceRoleKey) {
    throw new Error('SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required in .env');
  }

  const sb = createClient(url, serviceRoleKey, {
    auth: { autoRefreshToken: false, persistSession: false }
  });

  function serializeMessage(msg) {
    return JSON.parse(JSON.stringify(msg, BufferJSON.replacer));
  }

  function deserializeMessage(raw) {
    if (!raw) return null;
    return JSON.parse(JSON.stringify(raw), BufferJSON.reviver);
  }

  async function getActiveTournamentAndProgram(preferredTournamentId = '') {
    if (preferredTournamentId) {
      const { data: t, error: tErr } = await sb
        .from('tournaments')
        .select('*')
        .eq('id', preferredTournamentId)
        .maybeSingle();
      if (tErr) throw tErr;
      if (!t) throw new Error(`Tournament ${preferredTournamentId} not found`);

      const { data: prog, error: pErr } = await sb
        .from('tournament_point_programs')
        .select('*')
        .eq('tournament_id', t.id)
        .maybeSingle();
      if (pErr) throw pErr;
      return { tournament: t, program: prog };
    }

    const [{ data: tournaments, error: tErr }, { data: programs, error: pErr }] = await Promise.all([
      sb.from('tournaments').select('*').order('starts_on', { ascending: false }),
      sb.from('tournament_point_programs').select('*')
    ]);
    if (tErr) throw tErr;
    if (pErr) throw pErr;
    if (!tournaments?.length) throw new Error('No tournaments found in Supabase.');

    const configuredIds = new Set((programs || []).map(p => p.tournament_id));
    const chosen =
      tournaments.find(t => configuredIds.has(t.id) && t.status !== 'completed') ||
      tournaments.find(t => configuredIds.has(t.id)) ||
      tournaments.find(t => t.status !== 'completed') ||
      tournaments[0];

    const program = (programs || []).find(p => p.tournament_id === chosen.id) || null;
    return { tournament: chosen, program };
  }

  async function saveSentPoll({ tournamentId, groupJid, waMessageId, pollDate, optionsMap, pollMessage }) {
    const payload = {
      tournament_id: tournamentId,
      group_jid: groupJid,
      wa_message_id: waMessageId,
      poll_date: pollDate,
      options_map: optionsMap,
      poll_message: serializeMessage(pollMessage),
      updated_at: new Date().toISOString()
    };

    const { data, error } = await sb
      .from('whatsapp_polls')
      .upsert(payload, { onConflict: 'wa_message_id' })
      .select('*')
      .single();
    if (error) throw error;
    return data;
  }

  async function getPollByWaMessageId(waMessageId) {
    const { data, error } = await sb
      .from('whatsapp_polls')
      .select('*')
      .eq('wa_message_id', waMessageId)
      .maybeSingle();
    if (error) throw error;
    if (!data) return null;
    return {
      ...data,
      decodedMessage: deserializeMessage(data.poll_message)
    };
  }

  async function updatePollMessageSnapshot(pollId, pollMessage) {
    const { error } = await sb
      .from('whatsapp_polls')
      .update({
        poll_message: serializeMessage(pollMessage),
        updated_at: new Date().toISOString()
      })
      .eq('id', pollId);
    if (error) throw error;
  }

  async function findProfileByWhatsApp({ phone, lid }) {
    let linkRow = null;

    if (lid) {
      const { data, error } = await sb
        .from('profile_whatsapp_links')
        .select('player_id,whatsapp_phone,whatsapp_lid')
        .eq('whatsapp_lid', lid)
        .maybeSingle();
      if (error) throw error;
      if (data) linkRow = data;
    }

    const cleanPhone = normalizePhone(phone);
      if (!linkRow && cleanPhone) {
        const { data, error } = await sb
          .from('profile_whatsapp_links')
          .select('player_id,whatsapp_phone,whatsapp_lid')
          .eq('whatsapp_phone', cleanPhone)
          .maybeSingle();
        if (error) throw error;
        if (data) {
          linkRow = data;
          // Opportunistically save discovered LID so future lookups work directly
          if (lid && !data.whatsapp_lid) {
            await sb
              .from('profile_whatsapp_links')
              .update({ whatsapp_lid: lid, updated_at: new Date().toISOString() })
              .eq('player_id', data.player_id);
          }
        }
      }

      if (!linkRow) return null;

      const { data: profile, error: pErr } = await sb
        .from('profiles')
        .select('id,full_name,is_active')
        .eq('id', linkRow.player_id)
        .maybeSingle();
      if (pErr) throw pErr;
      if (!profile) return null;

      return {
        ...profile,
        whatsapp_phone: linkRow.whatsapp_phone,
        whatsapp_lid: linkRow.whatsapp_lid
      };
    }

    async function recordUnmatchedVote({ pollId, voterJid, phone, lid, selectedOptions }) {
      if (!selectedOptions?.length) {
        await sb
          .from('whatsapp_unmatched_votes')
          .delete()
          .eq('poll_id', pollId)
          .eq('voter_jid', voterJid);
        return;
      }
      const { error } = await sb
        .from('whatsapp_unmatched_votes')
        .upsert(
          {
            poll_id: pollId,
            voter_jid: voterJid,
            voter_phone: normalizePhone(phone) || null,
            voter_lid: lid || null,
            selected_options: selectedOptions,
            updated_at: new Date().toISOString()
          },
          { onConflict: 'poll_id,voter_jid' }
        );
      if (error) throw error;
    }

    /**
     * Reconciles a single player's WhatsApp poll vote with training_point_logs.
     * Inserts/updates newly checked options and deletes unchecked options.
     * Never touches manual council logs (source = 'manual').
     */
    async function syncPlayerPollVote({ poll, player, selectedOptions }) {
      const desiredItems = mapSelectedOptionsToCategories(selectedOptions, poll.options_map);

      const { data: existingRows, error: exErr } = await sb
        .from('training_point_logs')
        .select('id,category,points')
        .eq('poll_id', poll.id)
        .eq('player_id', player.id)
        .eq('source', 'whatsapp_poll');
      if (exErr) throw exErr;

      const existingCats = (existingRows || []).map(r => r.category);
      const { toUpsert, toDelete } = diffPollCategories(existingCats, desiredItems);
      const auditEvents = buildVoteEventRows({
        poll,
        playerId: player.id,
        existingRows: existingRows || [],
        desiredItems
      });

      if (toDelete.length) {
        const { error: delErr } = await sb
          .from('training_point_logs')
          .delete()
          .eq('poll_id', poll.id)
          .eq('player_id', player.id)
          .eq('source', 'whatsapp_poll')
          .in('category', toDelete);
        if (delErr) throw delErr;
      }

      if (toUpsert.length) {
        const rows = toUpsert.map(item => ({
          tournament_id: poll.tournament_id,
          player_id: player.id,
          category: item.category,
          points: item.points,
          occurred_on: poll.poll_date,
          note: `WhatsApp poll (${poll.poll_date})`,
          source: 'whatsapp_poll',
          poll_id: poll.id
        }));

        const { error: upErr } = await sb
          .from('training_point_logs')
          .upsert(rows, { onConflict: 'poll_id,player_id,category' });
        if (upErr) throw upErr;
      }

      if (auditEvents.length) {
        const { error: evErr } = await sb.from('whatsapp_vote_events').insert(auditEvents);
        if (evErr) {
          console.warn('[poll-audit] Could not record vote history event (run upgrade-whatsapp-vote-history.sql):', evErr.message);
        }
      }

      return {
        addedOrKept: toUpsert.map(i => i.category),
        removed: toDelete
      };
    }

    async function listPlayers(tournamentId) {
      const [{ data: roster, error: rErr }, { data: profiles, error: pErr }, { data: links, error: lErr }] =
        await Promise.all([
          sb.from('tournament_roster').select('player_id').eq('tournament_id', tournamentId),
          sb.from('profiles').select('id,full_name,is_active').eq('is_active', true).order('full_name'),
          sb.from('profile_whatsapp_links').select('player_id,whatsapp_phone,whatsapp_lid')
        ]);
      if (rErr) throw rErr;
      if (pErr) throw pErr;
      if (lErr) throw lErr;

      const rosterIds = new Set((roster || []).map(r => r.player_id));
      const linkByPlayer = new Map((links || []).map(l => [l.player_id, l]));

      return (profiles || [])
        .filter(p => rosterIds.has(p.id))
        .map(p => ({
          ...p,
          whatsapp_phone: linkByPlayer.get(p.id)?.whatsapp_phone || null,
          whatsapp_lid: linkByPlayer.get(p.id)?.whatsapp_lid || null
        }));
    }

    async function findProfileByIdOrName(query) {
      const q = String(query || '').trim();
      const qLower = q.toLowerCase();
      const looksLikeId = /^[0-9a-f-]{6,}$/i.test(q);

      const { data: profiles, error } = await sb
        .from('profiles')
        .select('id,full_name,is_active')
        .eq('is_active', true);
      if (error) throw error;

      const active = profiles || [];
      if (looksLikeId) {
        const exact = active.filter(p => p.id.toLowerCase() === qLower);
        if (exact.length === 1) return exact[0];
        const byPrefix = active.filter(p => p.id.toLowerCase().startsWith(qLower));
        if (byPrefix.length === 1) return byPrefix[0];
        if (byPrefix.length > 1) {
          throw new Error(
            `Multiple players start with "${q}": ${byPrefix.map(p => `${p.full_name} (${p.id.slice(0, 8)})`).join(', ')}. Use more characters.`
          );
        }
        throw new Error(`No active player found with ID "${q}". Send !players to see IDs.`);
      }

      const byName = active.filter(p => (p.full_name || '').toLowerCase().includes(qLower));
      if (!byName.length) throw new Error(`No active player found matching "${q}". Send !players to see IDs.`);
      if (byName.length > 1) {
        throw new Error(
          `Multiple players match "${q}": ${byName.map(p => `${p.full_name} (${p.id.slice(0, 8)})`).join(', ')}. Link using the ID instead.`
        );
      }
      return byName[0];
    }

    async function linkPlayerPhone(rawPhone, target) {
      const cleanPhone = normalizePhone(rawPhone);
      if (!cleanPhone || cleanPhone.length < 8) {
        throw new Error('Provide a valid phone number including country code (e.g. 919876543210).');
      }
      const q = String(target || '').trim();
      if (!q) throw new Error('Provide the player ID (from !players) or name.');

      const player = await findProfileByIdOrName(q);

      // Prevent unique-constraint collision if this phone was previously linked elsewhere
      const { data: conflict } = await sb
        .from('profile_whatsapp_links')
        .select('player_id')
        .eq('whatsapp_phone', cleanPhone)
        .neq('player_id', player.id)
        .maybeSingle();
      if (conflict) {
        const { data: cProf } = await sb
          .from('profiles')
          .select('full_name')
          .eq('id', conflict.player_id)
          .maybeSingle();
        throw new Error(
            `Phone ${cleanPhone} is already linked to ${cProf?.full_name || 'another player'} (${conflict.player_id.slice(0, 8)}). Run !unlink ${cleanPhone} first.`
        );
      }

      const { data: existingLink } = await sb
        .from('profile_whatsapp_links')
        .select('whatsapp_phone,whatsapp_lid')
        .eq('player_id', player.id)
        .maybeSingle();

      const lidToKeep =
        existingLink?.whatsapp_phone && existingLink.whatsapp_phone !== cleanPhone
          ? null
          : existingLink?.whatsapp_lid || null;

      const { error: updErr } = await sb
      .from('profile_whatsapp_links')
        .upsert(
          {
            player_id: player.id,
            whatsapp_phone: cleanPhone,
            whatsapp_lid: lidToKeep,
            updated_at: new Date().toISOString()
          },
          { onConflict: 'player_id' }
        );
      if (updErr) throw updErr;

      // Replay any unmatched votes stored for this phone number so points appear immediately!
      const { data: unmatched } = await sb
        .from('whatsapp_unmatched_votes')
        .select('*')
        .eq('voter_phone', cleanPhone);

      let replayed = 0;
      for (const uv of unmatched || []) {
        const { data: pollRow } = await sb
          .from('whatsapp_polls')
          .select('*')
          .eq('id', uv.poll_id)
          .maybeSingle();
        if (pollRow) {
          await syncPlayerPollVote({
            poll: pollRow,
            player,
            selectedOptions: uv.selected_options || []
          });
          replayed += 1;
        }
        await sb.from('whatsapp_unmatched_votes').delete().eq('id', uv.id);
      }

      return { player, phone: cleanPhone, replayed };
    }

    async function unlinkPlayers(target) {
      const q = String(target || '').trim();
      if (!q) throw new Error('Usage: !unlink all | !unlink <phone> | !unlink <playerId>');

      if (q.toLowerCase() === 'all') {
        const { data: existing, error: selErr } = await sb
          .from('profile_whatsapp_links')
          .select('player_id');
        if (selErr) throw selErr;
        if (!existing?.length) return { unlinked: [] };

        const ids = existing.map(r => r.player_id);
        const { data: profs } = await sb.from('profiles').select('id,full_name').in('id', ids);
        const { error: delErr } = await sb.from('profile_whatsapp_links').delete().in('player_id', ids);
        if (delErr) throw delErr;
        return { unlinked: profs || ids.map(id => ({ id, full_name: id.slice(0, 8) })) };
      }

      const isPhone = /^\d{8,15}$/.test(q);
      if (isPhone) {
        const cleanPhone = normalizePhone(q);
        const { data: existing, error: selErr } = await sb
          .from('profile_whatsapp_links')
          .select('player_id')
          .eq('whatsapp_phone', cleanPhone);
        if (selErr) throw selErr;
        if (!existing?.length) throw new Error(`No player is currently linked to phone ${cleanPhone}.`);

        const ids = existing.map(r => r.player_id);
        const { data: profs } = await sb.from('profiles').select('id,full_name').in('id', ids);
        const { error: delErr } = await sb
          .from('profile_whatsapp_links')
          .delete()
          .eq('whatsapp_phone', cleanPhone);
        if (delErr) throw delErr;
        return { unlinked: profs || ids.map(id => ({ id, full_name: id.slice(0, 8) })) };
      }

      const player = await findProfileByIdOrName(q);
      const { error } = await sb.from('profile_whatsapp_links').delete().eq('player_id', player.id);
      if (error) throw error;
      return { unlinked: [{ id: player.id, full_name: player.full_name }] };
    }

    async function recalculateVotes(tournamentId) {
      const { data, error } = await sb.rpc('core_recalculate_whatsapp_votes', {
        p_tournament_id: tournamentId
      });
      if (error) throw error;
      return data || { inserted: 0, updated: 0, removed: 0, replayed_unmatched: 0 };
    }

    async function getLeaderboardRows(tournamentId) {
      const [{ data: roster, error: rErr }, { data: profiles, error: pErr }, { data: logs, error: lErr }] =
        await Promise.all([
          sb.from('tournament_roster').select('player_id').eq('tournament_id', tournamentId),
          sb.from('profiles').select('id,full_name,is_active'),
          sb.from('training_point_logs').select('player_id,points').eq('tournament_id', tournamentId)
        ]);
      if (rErr) throw rErr;
      if (pErr) throw pErr;
      if (lErr) throw lErr;

      const rosterIds = new Set((roster || []).map(r => r.player_id));
      const totals = new Map();
      for (const log of logs || []) {
        totals.set(log.player_id, (totals.get(log.player_id) || 0) + (Number(log.points) || 0));
      }

      return (profiles || [])
        .filter(p => p.is_active && rosterIds.has(p.id))
        .map(p => ({
          id: p.id,
          name: p.full_name,
          total: totals.get(p.id) || 0
        }))
        .sort((a, b) => {
          if (b.total !== a.total) return b.total - a.total;
          return (a.name || '').localeCompare(b.name || '', undefined, { sensitivity: 'base' });
        });
    }

    async function getLinkedPlayerCount() {
      const { count, error } = await sb
        .from('profile_whatsapp_links')
        .select('player_id', { count: 'exact', head: true })
        .or('whatsapp_phone.not.is.null,whatsapp_lid.not.is.null');
      if (error) throw error;
      return count || 0;
    }

    return {
      getActiveTournamentAndProgram,
      saveSentPoll,
      getPollByWaMessageId,
      updatePollMessageSnapshot,
      findProfileByWhatsApp,
      recordUnmatchedVote,
      syncPlayerPollVote,
      listPlayers,
      linkPlayerPhone,
      unlinkPlayers,
      recalculateVotes,
      getLeaderboardRows,
      getLinkedPlayerCount
    };
  }
