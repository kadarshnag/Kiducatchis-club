import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import {
    Award,
    Calendar,
    Check,
    ChevronDown,
    ChevronUp,
    Clock,
    Droplets,
    Dumbbell,
    Flame,
    AlertTriangle,
    History,
    Plus,
    RefreshCw,
    Search,
    Settings,
    ShieldCheck,
    Trash2,
    Trophy,
    Users
} from 'lucide-react';
import { sb, date, time, errorText, fileUrl, isCore } from './lib.js';
import { Empty, Flash, useAuth, useDialog } from './App.jsx';

const DEFAULT_PROGRAM = {
    total_sundays: 13,
    sunday_points: 8,
    throwset_points: 3,
    personal_points: 2,
    min_expected_points: 104,
    warning_threshold: 100,
    reward_threshold: 200,
    notes: ''
};

const CATEGORIES = [
    { key: 'sunday_practice', label: 'Sunday Team Practice', short: 'Sunday', icon: Users },
    { key: 'throwset', label: 'Throwsets (Buddy / Team)', short: 'Throwsets', icon: Flame },
    { key: 'personal', label: 'Personal Training / Gym / Run', short: 'Personal', icon: Dumbbell },
    { key: 'other', label: 'Other / Manual Points', short: 'Other', icon: Plus }
];

function todayISO() {
    const now = new Date();
    const y = now.getFullYear();
    const m = String(now.getMonth() + 1).padStart(2, '0');
    const d = String(now.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
}

function parseUTCDate(iso) {
    if (!iso) return null;
    const parts = String(iso).split('-').map(Number);
    if (parts.length !== 3 || parts.some(Number.isNaN)) return null;
    return new Date(Date.UTC(parts[0], parts[1] - 1, parts[2]));
}

function toISODateUTC(d) {
    return d.toISOString().slice(0, 10);
}

function countSundaysBetween(startStr, endStr) {
    const start = parseUTCDate(startStr);
    const end = parseUTCDate(endStr);
    if (!start || !end || end < start) return 0;
    const cur = new Date(start.getTime());
    const offset = (7 - cur.getUTCDay()) % 7;
    cur.setUTCDate(cur.getUTCDate() + offset);
    if (cur > end) return 0;
    const diffDays = Math.floor((end.getTime() - cur.getTime()) / 86400000);
    return Math.floor(diffDays / 7) + 1;
}

function computeEndAfterSundays(startStr, totalSundays = 13) {
    const start = parseUTCDate(startStr);
    const count = Math.max(1, Number(totalSundays) || 13);
    if (!start) return '';
    const firstSunday = new Date(start.getTime());
    const offset = (7 - firstSunday.getUTCDay()) % 7;
    firstSunday.setUTCDate(firstSunday.getUTCDate() + offset);
    firstSunday.setUTCDate(firstSunday.getUTCDate() + (count - 1) * 7);
    return toISODateUTC(firstSunday);
}

function formatPts(value) {
    const n = Number(value) || 0;
    return Number.isInteger(n) ? String(n) : n.toFixed(1).replace(/\.0$/, '');
}

function getCategoryPoints(program, key) {
    if (key === 'sunday_practice') return Number(program?.sunday_points ?? DEFAULT_PROGRAM.sunday_points);
    if (key === 'throwset') return Number(program?.throwset_points ?? DEFAULT_PROGRAM.throwset_points);
    if (key === 'personal') return Number(program?.personal_points ?? DEFAULT_PROGRAM.personal_points);
    return 0;
}

function getStandingStatus(total, program) {
    const warning = Number(program?.warning_threshold ?? DEFAULT_PROGRAM.warning_threshold);
    const minExpected = Number(program?.min_expected_points ?? DEFAULT_PROGRAM.min_expected_points);
    const reward = Number(program?.reward_threshold ?? DEFAULT_PROGRAM.reward_threshold);

    if (total > reward) {
        return {
            key: 'exempt',
            label: `${formatPts(reward)}+ · No water bottle / electrolyte duty`,
            short: 'Water / Electrolyte Exempt',
            tone: 'reward'
        };
    }
    if (total >= minExpected) {
        return {
            key: 'target',
            label: `${formatPts(minExpected)}+ minimum attained`,
            short: 'Minimum Attained',
            tone: 'good'
        };
    }
    if (total >= warning) {
        return {
            key: 'near',
            label: `Safe from <${formatPts(warning)} · ${formatPts(minExpected)} min expected`,
            short: `Target ${formatPts(minExpected)}`,
            tone: 'mid'
        };
    }
    return {
        key: 'risk',
        label: `Below ${formatPts(warning)} · Game time MIGHT be affected`,
        short: 'Game Time Risk',
        tone: 'risk'
    };
}

export default function TrainingPoints() {
    const { user, profile } = useAuth();
    const { confirm } = useDialog();
    const core = isCore(profile);

    const [tournaments, setTournaments] = useState([]);
    const [programs, setPrograms] = useState([]);
    const [profiles, setProfiles] = useState([]);
    const [roster, setRoster] = useState([]);
    const [logs, setLogs] = useState([]);
    const [tourId, setTourId] = useState('');
    const [loading, setLoading] = useState(true);
    const [setupMissing, setSetupMissing] = useState(false);

    // Council configuration form
    const [showConfig, setShowConfig] = useState(false);
    const [showAdvancedCfg, setShowAdvancedCfg] = useState(false);
    const [cfg, setCfg] = useState({
        starts_on: todayISO(),
        ends_on: computeEndAfterSundays(todayISO(), 13),
        ...DEFAULT_PROGRAM
    });

    // Council point award form
    const [awardCat, setAwardCat] = useState('sunday_practice');
    const [awardDate, setAwardDate] = useState(todayISO());
    const [awardManualPts, setAwardManualPts] = useState('');
    const [awardNote, setAwardNote] = useState('');
    const [awardPlayers, setAwardPlayers] = useState([]);
    const [awardSearch, setAwardSearch] = useState('');

    // Leaderboard filters & drilldown
    const [search, setSearch] = useState('');
    const [tierFilter, setTierFilter] = useState('all');
    const [expandedPlayer, setExpandedPlayer] = useState(null);

    // WhatsApp vote/unvote audit log (council/admin)
    const [voteEvents, setVoteEvents] = useState([]);
    const [voteLogMissing, setVoteLogMissing] = useState(false);
    const [voteLogPlayer, setVoteLogPlayer] = useState('all');
    const [voteLogAction, setVoteLogAction] = useState('all');
    const [recalculating, setRecalculating] = useState(false);

    const [busy, setBusy] = useState(false);
    const [err, setErr] = useState('');
    const [ok, setOk] = useState('');

    const loadAll = useCallback(async () => {
        if (!sb) {
            setLoading(false);
            return;
        }
        try {
            const [tRes, pRes, rRes, progRes, logRes] = await Promise.all([
                sb.from('tournaments').select('*').order('starts_on', { ascending: false }),
                sb.from('profiles').select('id,full_name,position,jersey_number,avatar_path,is_active,in_squad,role').order('full_name'),
                sb.from('tournament_roster').select('tournament_id,player_id,team_role'),
                sb.from('tournament_point_programs').select('*'),
                sb.from('training_point_logs').select('*').order('occurred_on', { ascending: false }).order('created_at', { ascending: false }).limit(3000)
            ]);

            if (tRes.error) throw tRes.error;
            if (pRes.error) throw pRes.error;
            if (rRes.error) throw rRes.error;

            if (progRes.error || logRes.error) {
                const msg = `${progRes.error?.message || ''} ${logRes.error?.message || ''}`.toLowerCase();
                if (msg.includes('does not exist') || msg.includes('schema cache') || msg.includes('pgrst205') || progRes.error?.code === '42P01') {
                    setSetupMissing(true);
                    setTournaments(tRes.data || []);
                    setProfiles(pRes.data || []);
                    setRoster(rRes.data || []);
                    setLoading(false);
                    return;
                }
                throw progRes.error || logRes.error;
            }

            setSetupMissing(false);
            setTournaments(tRes.data || []);
            setProfiles(pRes.data || []);
            setRoster(rRes.data || []);
            setPrograms(progRes.data || []);
            setLogs(logRes.data || []);

            if (core) {
                const evRes = await sb
                    .from('whatsapp_vote_events')
                    .select('*')
                    .order('created_at', { ascending: false })
                    .limit(1000);
                if (evRes.error) {
                    const msg = `${evRes.error.message || ''}`.toLowerCase();
                    if (msg.includes('does not exist') || msg.includes('schema cache') || msg.includes('pgrst205') || evRes.error.code === '42P01') {
                        setVoteLogMissing(true);
                        setVoteEvents([]);
                    } else {
                        console.warn('Could not load WhatsApp vote events:', evRes.error.message);
                    }
                } else {
                    setVoteLogMissing(false);
                    setVoteEvents(evRes.data || []);
                }
            }
        } catch (e) {
            setErr(errorText(e));
        } finally {
            setLoading(false);
        }
    }, [core]);

    useEffect(() => {
        loadAll();
        if (!sb) return;
        const ch = sb.channel('training-points-live')
            .on('postgres_changes', { event: '*', schema: 'public', table: 'tournament_point_programs' }, loadAll)
            .on('postgres_changes', { event: '*', schema: 'public', table: 'training_point_logs' }, loadAll)
            .on('postgres_changes', { event: '*', schema: 'public', table: 'whatsapp_vote_events' }, loadAll)
            .subscribe();
        return () => {
            sb.removeChannel(ch);
        };
    }, [loadAll]);

    // Auto-select most relevant tournament (configured ongoing/upcoming first, then any ongoing/upcoming, then latest)
    useEffect(() => {
        if (!tournaments.length) return;
        if (tourId && tournaments.some(t => t.id === tourId)) return;
        const configuredIds = new Set(programs.map(p => p.tournament_id));
        const preferred =
            tournaments.find(t => configuredIds.has(t.id) && t.status !== 'completed') ||
            tournaments.find(t => configuredIds.has(t.id)) ||
            tournaments.find(t => t.status !== 'completed') ||
            tournaments[0];
        if (preferred) setTourId(preferred.id);
    }, [tournaments, programs, tourId]);

    const currentTournament = useMemo(
        () => tournaments.find(t => t.id === tourId) || null,
        [tournaments, tourId]
    );

    const savedProgram = useMemo(
        () => programs.find(p => p.tournament_id === tourId) || null,
        [programs, tourId]
    );

    const effectiveProgram = useMemo(
        () => savedProgram || { ...DEFAULT_PROGRAM, starts_on: '', ends_on: '' },
        [savedProgram]
    );

    // Sync config form when switching tournament or loading program
    useEffect(() => {
        if (!tourId) return;
        if (savedProgram) {
            setCfg({
                starts_on: savedProgram.starts_on || todayISO(),
                ends_on: savedProgram.ends_on || computeEndAfterSundays(savedProgram.starts_on || todayISO(), savedProgram.total_sundays || 13),
                total_sundays: savedProgram.total_sundays ?? 13,
                sunday_points: savedProgram.sunday_points ?? 8,
                throwset_points: savedProgram.throwset_points ?? 3,
                personal_points: savedProgram.personal_points ?? 2,
                min_expected_points: savedProgram.min_expected_points ?? 104,
                warning_threshold: savedProgram.warning_threshold ?? 100,
                reward_threshold: savedProgram.reward_threshold ?? 200,
                notes: savedProgram.notes || ''
            });
            setShowConfig(false);
        } else {
            const start = todayISO();
            setCfg({
                starts_on: start,
                ends_on: computeEndAfterSundays(start, 13),
                ...DEFAULT_PROGRAM
            });
            if (core) setShowConfig(true);
        }
        setAwardPlayers([]);
        setExpandedPlayer(null);
        setShowAdvancedCfg(false);
    }, [tourId, savedProgram, core]);

    const pMap = useMemo(
        () => Object.fromEntries(profiles.map(p => [p.id, p])),
        [profiles]
    );

    const rosterIds = useMemo(
        () => new Set(roster.filter(r => r.tournament_id === tourId).map(r => r.player_id)),
        [roster, tourId]
    );

    const tourLogs = useMemo(
        () => logs.filter(l => l.tournament_id === tourId),
        [logs, tourId]
    );

    const tourVoteEvents = useMemo(
        () => voteEvents.filter(ev => ev.tournament_id === tourId),
        [voteEvents, tourId]
    );

    const voteLogPlayerOptions = useMemo(() => {
        const ids = new Set([...rosterIds, ...tourVoteEvents.map(ev => ev.player_id)]);
        return profiles
            .filter(p => ids.has(p.id))
            .sort((a, b) => (a.full_name || '').localeCompare(b.full_name || '', undefined, { sensitivity: 'base' }));
    }, [profiles, rosterIds, tourVoteEvents]);

    const filteredVoteEvents = useMemo(() => {
        return tourVoteEvents.filter(ev => {
            if (voteLogPlayer !== 'all' && ev.player_id !== voteLogPlayer) return false;
            if (voteLogAction !== 'all' && ev.action !== voteLogAction) return false;
            return true;
        });
    }, [tourVoteEvents, voteLogPlayer, voteLogAction]);

    // Build full leaderboard
    const leaderboard = useMemo(() => {
        const logsByPlayer = new Map();
        for (const log of tourLogs) {
            if (!logsByPlayer.has(log.player_id)) logsByPlayer.set(log.player_id, []);
            logsByPlayer.get(log.player_id).push(log);
        }

        const activePlayers = profiles.filter(p => p.is_active && rosterIds.has(p.id));
        const rows = activePlayers
            .map(p => {
                const pLogs = logsByPlayer.get(p.id) || [];
                const totals = {
                    sunday_practice: 0,
                    throwset: 0,
                    personal: 0,
                    other: 0
                };
                const counts = {
                    sunday_practice: 0,
                    throwset: 0,
                    personal: 0,
                    other: 0
                };
                let total = 0;
                for (const l of pLogs) {
                    const pts = Number(l.points) || 0;
                    total += pts;
                    if (totals[l.category] !== undefined) {
                        totals[l.category] += pts;
                        counts[l.category] += 1;
                    }
                }
                const status = getStandingStatus(total, effectiveProgram);
                return {
                    player: p,
                    total,
                    totals,
                    counts,
                    logs: pLogs,
                    status,
                    inRoster: rosterIds.has(p.id)
                };
            })
            .sort((a, b) => {
                if (b.total !== a.total) return b.total - a.total;
                return (a.player.full_name || '').localeCompare(b.player.full_name || '', undefined, { sensitivity: 'base' });
            });

        return rows.map((row, index) => ({ ...row, rank: index + 1 }));
    }, [profiles, tourLogs, rosterIds, effectiveProgram]);

    const myStanding = useMemo(
        () => leaderboard.find(r => r.player.id === user?.id) || null,
        [leaderboard, user?.id]
    );

    const filteredLeaderboard = useMemo(() => {
        const q = search.trim().toLowerCase();
        return leaderboard.filter(row => {
            if (q && !(row.player.full_name || '').toLowerCase().includes(q)) return false;
            if (tierFilter === 'exempt') return row.status.key === 'exempt';
            if (tierFilter === 'target') return row.total >= Number(effectiveProgram.min_expected_points ?? 104);
            if (tierFilter === 'risk') return row.status.key === 'risk';
            return true;
        });
    }, [leaderboard, search, tierFilter, effectiveProgram.min_expected_points]);

    const awardCandidates = useMemo(() => {
        const q = awardSearch.trim().toLowerCase();
        const totalMap = new Map(leaderboard.map(r => [r.player.id, r.total]));
        return profiles
            .filter(p => p.is_active && rosterIds.has(p.id))
            .filter(p => !q || (p.full_name || '').toLowerCase().includes(q))
            .map(p => ({ ...p, currentPoints: totalMap.get(p.id) ?? 0 }));
    }, [profiles, leaderboard, rosterIds, awardSearch]);

    const stats = useMemo(() => {
        const min = Number(effectiveProgram.min_expected_points ?? 104);
        const warn = Number(effectiveProgram.warning_threshold ?? 100);
        const reward = Number(effectiveProgram.reward_threshold ?? 200);
        return {
            totalPlayers: leaderboard.length,
            reachedMin: leaderboard.filter(r => r.total >= min).length,
            exemptCount: leaderboard.filter(r => r.total > reward).length,
            riskCount: leaderboard.filter(r => r.total < warn).length
        };
    }, [leaderboard, effectiveProgram]);

    const configSundayCount = useMemo(
        () => countSundaysBetween(cfg.starts_on, cfg.ends_on),
        [cfg.starts_on, cfg.ends_on]
    );

    const programSundayCount = useMemo(
        () => savedProgram ? countSundaysBetween(savedProgram.starts_on, savedProgram.ends_on) : 0,
        [savedProgram]
    );

    const dateOutsideWindow = Boolean(
        savedProgram &&
        awardDate &&
        ((savedProgram.starts_on && awardDate < savedProgram.starts_on) ||
            (savedProgram.ends_on && awardDate > savedProgram.ends_on))
    );

    async function saveProgram(e) {
        e.preventDefault();
        if (!core || !tourId) return;
        setBusy(true);
        setErr('');
        setOk('');
        try {
            if (!cfg.starts_on || !cfg.ends_on) throw Error('Select both start and end dates.');
            if (cfg.ends_on < cfg.starts_on) throw Error('End date must be on or after the start date.');
            const payload = {
                tournament_id: tourId,
                starts_on: cfg.starts_on,
                ends_on: cfg.ends_on,
                total_sundays: Number(cfg.total_sundays) || 13,
                sunday_points: Number(cfg.sunday_points),
                throwset_points: Number(cfg.throwset_points),
                personal_points: Number(cfg.personal_points),
                min_expected_points: Number(cfg.min_expected_points),
                warning_threshold: Number(cfg.warning_threshold),
                reward_threshold: Number(cfg.reward_threshold),
                notes: cfg.notes?.trim() || '',
                updated_by: user.id,
                updated_at: new Date().toISOString()
            };
            const { error } = await sb
                .from('tournament_point_programs')
                .upsert(payload, { onConflict: 'tournament_id' });
            if (error) throw error;
            await loadAll();
            setShowConfig(false);
            setOk(`Training point system saved for ${currentTournament?.name || 'tournament'}.`);
        } catch (e2) {
            setErr(errorText(e2));
        } finally {
            setBusy(false);
        }
    }

    async function awardPoints(e) {
        e.preventDefault();
        if (!core || !tourId) return;
        setBusy(true);
        setErr('');
        setOk('');
        try {
            if (!awardPlayers.length) throw Error('Select at least one player to award points.');
            if (!awardDate) throw Error('Select the session date.');

            let pts = getCategoryPoints(effectiveProgram, awardCat);
            if (awardCat === 'other') {
                pts = Number(awardManualPts);
                if (!awardManualPts || Number.isNaN(pts) || pts === 0) {
                    throw Error('Enter non-zero points for manual entry.');
                }
                if (pts < -500 || pts > 500) {
                    throw Error('Manual points must be between -500 and 500.');
                }
            }

            const rows = awardPlayers.map(playerId => ({
                tournament_id: tourId,
                player_id: playerId,
                category: awardCat,
                points: pts,
                occurred_on: awardDate,
                note: awardNote.trim(),
                created_by: user.id
            }));

            const { error } = await sb.from('training_point_logs').insert(rows);
            if (error) throw error;

            await loadAll();
            const catLabel = CATEGORIES.find(c => c.key === awardCat)?.short || 'Training';
            setOk(`Added ${pts > 0 ? '+' : ''}${formatPts(pts)} pts (${catLabel}) for ${awardPlayers.length} player${awardPlayers.length > 1 ? 's' : ''}.`);
            setAwardPlayers([]);
            setAwardNote('');
            if (awardCat === 'other') setAwardManualPts('');
        } catch (e2) {
            setErr(errorText(e2));
        } finally {
            setBusy(false);
        }
    }

    async function recalculateVotes() {
        if (!core || !tourId || !sb) return;
        setRecalculating(true);
        setErr('');
        setOk('');
        try {
            const { data, error } = await sb.rpc('core_recalculate_whatsapp_votes', {
                p_tournament_id: tourId
            });
            if (error) {
                const msg = `${error.message || ''}`.toLowerCase();
                if (msg.includes('could not find') || msg.includes('does not exist') || error.code === 'PGRST202' || error.code === '42883') {
                    throw Error('Run supabase/upgrade-whatsapp-recalc-rpc.sql once in your Supabase SQL Editor to enable manual vote recalculation.');
                }
                throw error;
            }
            await loadAll();
            const inserted = Number(data?.inserted) || 0;
            const updated = Number(data?.updated) || 0;
            const removed = Number(data?.removed) || 0;
            const replayed = Number(data?.replayed_unmatched) || 0;
            setOk(
                `Recalculated WhatsApp votes for ${currentTournament?.name || 'tournament'}: ` +
                `${inserted} added, ${updated} updated, ${removed} removed` +
                (replayed ? `, ${replayed} unmatched option(s) linked.` : '.')
            );
        } catch (e2) {
            setErr(errorText(e2));
        } finally {
            setRecalculating(false);
        }
    }

    async function deleteLog(log) {
        if (!core || !log) return;
        const playerName = pMap[log.player_id]?.full_name || 'this player';
        const okConfirm = await confirm({
            title: 'Remove Point Entry',
            message: `Remove ${log.points > 0 ? '+' : ''}${formatPts(log.points)} pts from ${playerName} (${date(log.occurred_on)})?`,
            confirmText: 'REMOVE ENTRY',
            danger: true
        });
        if (!okConfirm) return;

        setBusy(true);
        setErr('');
        setOk('');
        try {
            const { error } = await sb.from('training_point_logs').delete().eq('id', log.id);
            if (error) throw error;
            await loadAll();
            setOk(`Removed point entry for ${playerName}.`);
        } catch (e2) {
            setErr(errorText(e2));
        } finally {
            setBusy(false);
        }
    }

    if (setupMissing) {
        return (
            <>
                <HeadingPlaceholder />
                <div className="dash-panel">
                    <h3>Database setup required</h3>
                    <p className="small-note" style={{ marginTop: 8, lineHeight: 1.6 }}>
                        Run <code>supabase/upgrade-training-points.sql</code> once in your Supabase SQL Editor to activate the Tournament Training Points System and Leaderboard.
                    </p>
                </div>
            </>
        );
    }

    const rewardTarget = Number(effectiveProgram.reward_threshold ?? 200);
    const minTarget = Number(effectiveProgram.min_expected_points ?? 104);
    const warnTarget = Number(effectiveProgram.warning_threshold ?? 100);
    const maxBarScale = Math.max(rewardTarget + 20, leaderboard[0]?.total || 0, 220);

    return (
        <>
            <div className="dash-heading">
                <span className="eyebrow">// ACCOUNTABILITY &amp; CONSISTENCY</span>
                <h1>TRAINING POINTS &amp; LEADERBOARD</h1>
                <p>
                    {core
                        ? 'Configure tournament training cycles, record Sunday & extra sessions, and track squad readiness.'
                        : 'Track your tournament training points, consistency milestones, and live squad leaderboard.'}
                </p>
            </div>

            {!tournaments.length ? (
                <div className="dash-panel">
                    <Empty
                        icon={Trophy}
                        title="No tournaments created yet"
                        text={core ? 'Create a tournament under the Tournaments tab first to set up its training point system.' : 'Council members will create a tournament and start tracking training points here.'}
                    />
                </div>
            ) : (
                <>
                    {/* Tournament Selector + Cycle Rules */}
                    <section className="dash-panel tp-program-panel">
                        <div className="tp-toolbar">
                            <div className="tp-tourney-select">
                                <label className="field">
                                    Tournament training cycle
                                    <select value={tourId} onChange={e => setTourId(e.target.value)}>
                                        {tournaments.map(t => {
                                            const hasProg = programs.some(p => p.tournament_id === t.id);
                                            return (
                                                <option key={t.id} value={t.id}>
                                                    {t.name} ({t.status}){hasProg ? ' · Points Active' : ''}
                                                </option>
                                            );
                                        })}
                                    </select>
                                </label>
                            </div>
                            {core && (
                                <button
                                    type="button"
                                    className="small-btn"
                                    onClick={() => setShowConfig(s => !s)}
                                >
                                    <Settings size={14} />
                                    {showConfig ? 'HIDE POINT SETTINGS' : savedProgram ? 'EDIT POINT SETTINGS' : 'CONFIGURE POINT SYSTEM'}
                                </button>
                            )}
                        </div>

                        {savedProgram ? (
                            <div className="tp-cycle-summary">
                                <div className="tp-window-pill">
                                    <Calendar size={16} />
                                    <div>
                                        <strong>
                                            {date(savedProgram.starts_on)} → {date(savedProgram.ends_on)}
                                        </strong>
                                        <small>
                                            Target: {savedProgram.total_sundays} Sundays
                                            {programSundayCount > 0 ? ` (${programSundayCount} Sundays in date range)` : ''}
                                        </small>
                                    </div>
                                </div>

                                <div className="tp-rules-strip">
                                    <div className="tp-rule-chip">
                                        <b>+{formatPts(savedProgram.sunday_points)} pts</b>
                                        <span>Sunday Team Practice</span>
                                    </div>
                                    <div className="tp-rule-chip">
                                        <b>+{formatPts(savedProgram.throwset_points)} pts</b>
                                        <span>Throwsets (Buddy / Team)</span>
                                    </div>
                                    <div className="tp-rule-chip">
                                        <b>+{formatPts(savedProgram.personal_points)} pts</b>
                                        <span>Personal / Gym / Run</span>
                                    </div>
                                    <div className="tp-rule-chip">
                                        <b>Manual</b>
                                        <span>Another (Council Added)</span>
                                    </div>
                                </div>

                                <div className="tp-milestones-grid">
                                    <div className="tp-milestone info">
                                        <ShieldCheck size={17} />
                                        <div>
                                            <b>{formatPts(minTarget)} pts minimum expected</b>
                                            <span>Attained by attending all {savedProgram.total_sundays} Sunday sessions ({savedProgram.total_sundays} × {formatPts(savedProgram.sunday_points)} = {formatPts(savedProgram.total_sundays * savedProgram.sunday_points)}).</span>
                                        </div>
                                    </div>
                                    <div className="tp-milestone risk">
                                        <AlertTriangle size={17} />
                                        <div>
                                            <b>Less than {formatPts(warnTarget)} points</b>
                                            <span>Your game time MIGHT be affected.</span>
                                        </div>
                                    </div>
                                    <div className="tp-milestone reward">
                                        <Droplets size={17} />
                                        <div>
                                            <b>More than {formatPts(rewardTarget)} points</b>
                                            <span>You won&apos;t have to fill water bottles / mix electrolytes etc.</span>
                                        </div>
                                    </div>
                                </div>

                                {savedProgram.notes && (
                                    <p className="small-note" style={{ marginTop: 10 }}>
                                        Council note: {savedProgram.notes}
                                    </p>
                                )}
                            </div>
                        ) : (
                            <div className="tp-unconfigured-note">
                                <Clock size={18} />
                                <div>
                                    <b>Point system not configured yet for {currentTournament?.name}</b>
                                    <p className="small-note">
                                        {core
                                            ? 'Set the start date, end date, and point values below to start this tournament’s 13-Sunday cycle.'
                                            : 'Council members have not configured the training window for this tournament yet. Default rules (8 / 3 / 2 pts, 104 min) are shown.'}
                                    </p>
                                </div>
                            </div>
                        )}
                    </section>

                    <Flash error={err} success={ok} />

                    {/* Council-Only: Configure Point System */}
                    {core && showConfig && (
                        <section className="dash-panel tp-config-panel">
                            <div className="dash-panel-head">
                                <div>
                                    <h3>{savedProgram ? 'Training window & settings' : 'Quick setup — 13-Sunday point system'}</h3>
                                    <p>Just pick the start date for {currentTournament?.name}; the 13-Sunday end date and standard point rules are filled automatically.</p>
                                </div>
                            </div>
                            <form className="form-stack" onSubmit={saveProgram}>
                                <div className="tp-config-grid">
                                    <label className="field">
                                        Start date
                                        <input
                                            type="date"
                                            required
                                            value={cfg.starts_on}
                                            onChange={e => {
                                                const start = e.target.value;
                                                setCfg(prev => ({
                                                    ...prev,
                                                    starts_on: start,
                                                    ends_on: start ? computeEndAfterSundays(start, prev.total_sundays || 13) : prev.ends_on
                                                }));
                                            }}
                                        />
                                    </label>
                                    <label className="field">
                                        End date (auto-set to {cfg.total_sundays || 13}th Sunday)
                                        <input
                                            type="date"
                                            required
                                            min={cfg.starts_on}
                                            value={cfg.ends_on}
                                            onChange={e => setCfg(prev => ({ ...prev, ends_on: e.target.value }))}
                                        />
                                    </label>
                                    <div className="tp-sunday-helper">
                                        <span className="tp-sunday-count-pill">
                                            <Calendar size={14} /> {configSundayCount} Sunday{configSundayCount === 1 ? '' : 's'} in range
                                        </span>
                                    </div>
                                </div>

                                <div className="tp-standard-note">
                                    <b>Standard rules applied:</b> {cfg.total_sundays} Sundays · Sunday Practice <b>+{formatPts(cfg.sunday_points)}</b> · Throwsets <b>+{formatPts(cfg.throwset_points)}</b> · Personal <b>+{formatPts(cfg.personal_points)}</b> · Min <b>{formatPts(cfg.min_expected_points)}</b> · Risk <b>&lt;{formatPts(cfg.warning_threshold)}</b> · Exempt <b>&gt;{formatPts(cfg.reward_threshold)}</b>
                                </div>

                                <div className="actions">
                                    <button type="submit" className="btn btn-primary" disabled={busy}>
                                        <Check size={16} /> {busy ? 'SAVING…' : savedProgram ? 'SAVE CHANGES' : 'START POINT SYSTEM'}
                                    </button>
                                    <button
                                        type="button"
                                        className="inline-button"
                                        onClick={() => setShowAdvancedCfg(s => !s)}
                                    >
                                        {showAdvancedCfg ? 'Hide custom point values' : 'Customize point values / notes (optional)'}
                                        {showAdvancedCfg ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
                                    </button>
                                </div>

                                {showAdvancedCfg && (
                                    <>
                                        <div className="tp-config-grid">
                                            <label className="field">
                                                Total Sundays
                                                <input
                                                    type="number"
                                                    min="1"
                                                    max="52"
                                                    required
                                                    value={cfg.total_sundays}
                                                    onChange={e => {
                                                        const sundays = Number(e.target.value) || 13;
                                                        setCfg(prev => ({
                                                            ...prev,
                                                            total_sundays: sundays,
                                                            ends_on: prev.starts_on ? computeEndAfterSundays(prev.starts_on, sundays) : prev.ends_on,
                                                            min_expected_points: sundays * (Number(prev.sunday_points) || 8)
                                                        }));
                                                    }}
                                                />
                                            </label>
                                            <label className="field">
                                                Sunday Team Practice (pts)
                                                <input
                                                    type="number"
                                                    step="0.5"
                                                    min="0"
                                                    required
                                                    value={cfg.sunday_points}
                                                    onChange={e => {
                                                        const sp = Number(e.target.value) || 0;
                                                        setCfg(prev => ({
                                                            ...prev,
                                                            sunday_points: sp,
                                                            min_expected_points: (Number(prev.total_sundays) || 13) * sp
                                                        }));
                                                    }}
                                                />
                                            </label>
                                            <label className="field">
                                                Throwsets w/ Buddy/Team (pts)
                                                <input
                                                    type="number"
                                                    step="0.5"
                                                    min="0"
                                                    required
                                                    value={cfg.throwset_points}
                                                    onChange={e => setCfg(prev => ({ ...prev, throwset_points: e.target.value }))}
                                                />
                                            </label>
                                            <label className="field">
                                                Personal / Gym / Run (pts)
                                                <input
                                                    type="number"
                                                    step="0.5"
                                                    min="0"
                                                    required
                                                    value={cfg.personal_points}
                                                    onChange={e => setCfg(prev => ({ ...prev, personal_points: e.target.value }))}
                                                />
                                            </label>
                                        </div>

                                        <div className="tp-config-grid">
                                            <label className="field">
                                                Minimum expected points
                                                <input
                                                    type="number"
                                                    step="0.5"
                                                    min="0"
                                                    required
                                                    value={cfg.min_expected_points}
                                                    onChange={e => setCfg(prev => ({ ...prev, min_expected_points: e.target.value }))}
                                                />
                                            </label>
                                            <label className="field">
                                                Game time risk below (&lt;)
                                                <input
                                                    type="number"
                                                    step="0.5"
                                                    min="0"
                                                    required
                                                    value={cfg.warning_threshold}
                                                    onChange={e => setCfg(prev => ({ ...prev, warning_threshold: e.target.value }))}
                                                />
                                            </label>
                                            <label className="field">
                                                Water / electrolyte exempt (&gt;)
                                                <input
                                                    type="number"
                                                    step="0.5"
                                                    min="0"
                                                    required
                                                    value={cfg.reward_threshold}
                                                    onChange={e => setCfg(prev => ({ ...prev, reward_threshold: e.target.value }))}
                                                />
                                            </label>
                                        </div>

                                        <label className="field">
                                            Council instructions / notes (optional)
                                            <textarea
                                                rows={2}
                                                maxLength={500}
                                                placeholder="e.g. Log buddy throwsets with photo proof in team chat for council approval."
                                                value={cfg.notes}
                                                onChange={e => setCfg(prev => ({ ...prev, notes: e.target.value }))}
                                            />
                                        </label>
                                    </>
                                )}
                            </form>
                        </section>
                    )}

                    {/* Current Player Standing Banner */}
                    {myStanding && (
                        <section className={`dash-panel tp-my-standing tone-${myStanding.status.tone}`}>
                            <div className="tp-my-top">
                                <div>
                                    <span className="eyebrow">// YOUR STANDING</span>
                                    <h2>
                                        RANK #{myStanding.rank} · {formatPts(myStanding.total)} PTS
                                    </h2>
                                    <p className="tp-status-msg">{myStanding.status.label}</p>
                                </div>
                                <div className="tp-my-breakdown">
                                    <span>Sunday: <b>{formatPts(myStanding.totals.sunday_practice)}</b> ({myStanding.counts.sunday_practice}×)</span>
                                    <span>Throwsets: <b>{formatPts(myStanding.totals.throwset)}</b> ({myStanding.counts.throwset}×)</span>
                                    <span>Personal: <b>{formatPts(myStanding.totals.personal)}</b> ({myStanding.counts.personal}×)</span>
                                    <span>Other: <b>{formatPts(myStanding.totals.other)}</b></span>
                                </div>
                            </div>
                            <div className="tp-progress-wrap" aria-label="Points progress">
                                <div className="tp-progress-track">
                                    <div
                                        className={`tp-progress-fill tone-${myStanding.status.tone}`}
                                        style={{ width: `${Math.min(100, Math.max(0, (myStanding.total / maxBarScale) * 100))}%` }}
                                    />
                                    <span className="tp-marker" style={{ left: `${(warnTarget / maxBarScale) * 100}%` }} title={`${formatPts(warnTarget)} pts`} />
                                    <span className="tp-marker min" style={{ left: `${(minTarget / maxBarScale) * 100}%` }} title={`${formatPts(minTarget)} pts min`} />
                                    <span className="tp-marker reward" style={{ left: `${(rewardTarget / maxBarScale) * 100}%` }} title={`${formatPts(rewardTarget)} pts reward`} />
                                </div>
                                <div className="tp-progress-legend">
                                    <span>0</span>
                                    <span>{formatPts(warnTarget)} Risk line</span>
                                    <span>{formatPts(minTarget)} Min</span>
                                    <span>{formatPts(rewardTarget)}+ Exempt</span>
                                </div>
                            </div>
                        </section>
                    )}

                    {/* Summary Stats */}
                    <div className="dash-stats">
                        <div>
                            <Users />
                            <span>TRACKED PLAYERS</span>
                            <strong>{stats.totalPlayers}</strong>
                        </div>
                        <div>
                            <Check />
                            <span>{formatPts(minTarget)}+ MIN ATTAINED</span>
                            <strong>{stats.reachedMin}</strong>
                        </div>
                        <div>
                            <Droplets />
                            <span>{formatPts(rewardTarget)}+ WATER EXEMPT</span>
                            <strong>{stats.exemptCount}</strong>
                        </div>
                        <div>
                            <AlertTriangle />
                            <span>BELOW {formatPts(warnTarget)} (AT RISK)</span>
                            <strong>{stats.riskCount}</strong>
                        </div>
                    </div>

                    {/* Council Award Points + Leaderboard */}
                    <div className={core ? 'dash-two unequal' : ''}>
                        {core && (
                            <section className="dash-panel">
                                <div className="dash-panel-head">
                                    <div>
                                        <h3>Add points (Council)</h3>
                                        <p>Select activity, date, and one or more players to award points.</p>
                                    </div>
                                </div>
                                <form className="form-stack" onSubmit={awardPoints}>
                                    <div className="tp-cat-grid">
                                        {CATEGORIES.map(cat => {
                                            const Icon = cat.icon;
                                            const pts = getCategoryPoints(effectiveProgram, cat.key);
                                            return (
                                                <button
                                                    key={cat.key}
                                                    type="button"
                                                    className={`tp-cat-btn ${awardCat === cat.key ? 'active' : ''}`}
                                                    onClick={() => setAwardCat(cat.key)}
                                                >
                                                    <Icon size={15} />
                                                    <div>
                                                        <b>{cat.short}</b>
                                                        <small>{cat.key === 'other' ? 'Manual pts' : `+${formatPts(pts)} pts`}</small>
                                                    </div>
                                                </button>
                                            );
                                        })}
                                    </div>

                                    <div className="form-grid">
                                        <label className="field">
                                            Session date
                                            <input
                                                type="date"
                                                required
                                                value={awardDate}
                                                onChange={e => setAwardDate(e.target.value)}
                                            />
                                        </label>
                                        {awardCat === 'other' ? (
                                            <label className="field">
                                                Manual points (+ or −)
                                                <input
                                                    type="number"
                                                    step="0.5"
                                                    min="-500"
                                                    max="500"
                                                    required
                                                    placeholder="e.g. 5 or -3"
                                                    value={awardManualPts}
                                                    onChange={e => setAwardManualPts(e.target.value)}
                                                />
                                            </label>
                                        ) : (
                                            <label className="field">
                                                Points per player
                                                <input
                                                    readOnly
                                                    value={`+${formatPts(getCategoryPoints(effectiveProgram, awardCat))} pts`}
                                                />
                                            </label>
                                        )}
                                    </div>

                                    {dateOutsideWindow && (
                                        <p className="small-note tp-warn-note">
                                            Note: {date(awardDate)} is outside this tournament&apos;s configured training window ({date(savedProgram.starts_on)} – {date(savedProgram.ends_on)}).
                                        </p>
                                    )}

                                    <label className="field">
                                        Note / reason {awardCat === 'other' ? '(recommended)' : '(optional)'}
                                        <input
                                            maxLength={200}
                                            placeholder={awardCat === 'other' ? 'e.g. Extra cone setup / tournament prep bonus' : 'e.g. Morning track session / Sunday scrimmage'}
                                            value={awardNote}
                                            onChange={e => setAwardNote(e.target.value)}
                                        />
                                    </label>

                                    <div className="tp-picker-head">
                                        <label className="field" style={{ flex: 1 }}>
                                            Tournament players ({awardPlayers.length} selected)
                                        </label>
                                    </div>

                                    <div className="tp-picker-actions">
                                        <div className="squad-search" style={{ flex: 1 }}>
                                            <Search size={16} />
                                            <input
                                                aria-label="Filter players to award"
                                                placeholder="Search player..."
                                                value={awardSearch}
                                                onChange={e => setAwardSearch(e.target.value)}
                                            />
                                        </div>
                                        <button
                                            type="button"
                                            className="small-btn"
                                            onClick={() => setAwardPlayers(prev => [...new Set([...prev, ...awardCandidates.map(c => c.id)])])}
                                        >
                                            SELECT ALL
                                        </button>
                                        <button
                                            type="button"
                                            className="small-btn"
                                            onClick={() => setAwardPlayers([])}
                                        >
                                            CLEAR
                                        </button>
                                    </div>

                                    <div className="roster-picker tp-player-picker">
                                        {awardCandidates.map(p => (
                                            <label key={p.id}>
                                                <input
                                                    type="checkbox"
                                                    checked={awardPlayers.includes(p.id)}
                                                    onChange={e =>
                                                        setAwardPlayers(prev =>
                                                            e.target.checked
                                                                ? [...prev, p.id]
                                                                : prev.filter(id => id !== p.id)
                                                        )
                                                    }
                                                />
                                                <span>{p.full_name}</span>
                                                <small>{formatPts(p.currentPoints)} pts</small>
                                            </label>
                                        ))}
                                        {!awardCandidates.length && (
                                            <p className="small-note">
                                                {rosterIds.size === 0
                                                    ? `No players added to ${currentTournament?.name || 'this tournament'} yet. Add players in Tournaments → Squad selection.`
                                                    : 'No matching tournament players found.'}
                                            </p>
                                        )}
                                    </div>

                                    <button
                                        type="submit"
                                        className="btn btn-primary"
                                        disabled={busy || !awardPlayers.length}
                                    >
                                        <Award size={16} />
                                        {busy
                                            ? 'SAVING POINTS…'
                                            : `AWARD POINTS TO ${awardPlayers.length || 0} PLAYER${awardPlayers.length === 1 ? '' : 'S'}`}
                                    </button>
                                </form>
                            </section>
                        )}

                        {/* Leaderboard Panel (Read-only for players) */}
                        <section className="dash-panel">
                            <div className="dash-panel-head">
                                <div>
                                    <h3>Points leaderboard</h3>
                                    <p>
                                        {currentTournament?.name || 'Tournament'} standings · Click any player to view their dated point log.
                                    </p>
                                </div>
                            </div>

                            <div className="tp-lb-filters">
                                <div className="squad-search" style={{ flex: 1 }}>
                                    <Search size={16} />
                                    <input
                                        aria-label="Search leaderboard"
                                        placeholder="Search player..."
                                        value={search}
                                        onChange={e => setSearch(e.target.value)}
                                    />
                                </div>
                                <select aria-label="Filter by point tier" value={tierFilter} onChange={e => setTierFilter(e.target.value)}>
                                    <option value="all">All tiers</option>
                                    <option value="exempt">&gt;{formatPts(rewardTarget)} (Exempt)</option>
                                    <option value="target">{formatPts(minTarget)}+ (Min Met)</option>
                                    <option value="risk">&lt;{formatPts(warnTarget)} (Game Time Risk)</option>
                                </select>
                            </div>

                            {loading ? (
                                <p className="small-note">Loading leaderboard…</p>
                            ) : !filteredLeaderboard.length ? (
                                <Empty
                                    icon={Trophy}
                                    title={rosterIds.size === 0 ? 'No players in this tournament yet' : 'No players match filter'}
                                    text={
                                        rosterIds.size === 0
                                            ? (core
                                                ? 'Add players to this tournament squad under the Tournaments tab to track their training points.'
                                                : 'Once council adds the tournament squad, the points leaderboard will appear here.')
                                            : 'Try a different name or tier filter.'
                                    }
                                />
                            ) : (
                                <div className="tp-lb-list">
                                    {filteredLeaderboard.map(row => {
                                        const isExpanded = expandedPlayer === row.player.id;
                                        const isSelf = row.player.id === user?.id;
                                        return (
                                            <div
                                                key={row.player.id}
                                                className={`tp-lb-card tone-${row.status.tone} ${isSelf ? 'is-self' : ''}`}
                                            >
                                                <div
                                                    className="tp-lb-row"
                                                    role="button"
                                                    tabIndex={0}
                                                    onClick={() => setExpandedPlayer(isExpanded ? null : row.player.id)}
                                                    onKeyDown={e => {
                                                        if (e.key === 'Enter' || e.key === ' ') {
                                                            e.preventDefault();
                                                            setExpandedPlayer(isExpanded ? null : row.player.id);
                                                        }
                                                    }}
                                                >
                                                    <div className={`tp-rank ${row.rank <= 3 ? `top-${row.rank}` : ''}`}>
                                                        #{row.rank}
                                                    </div>
                                                    <div className="mini-avatar">
                                                        {row.player.avatar_path ? (
                                                            <img src={fileUrl('club-media', row.player.avatar_path)} alt="" />
                                                        ) : (
                                                            (row.player.full_name || 'P').charAt(0)
                                                        )}
                                                    </div>
                                                    <div className="tp-lb-main">
                                                        <div className="tp-lb-name">
                                                            <b>
                                                                {row.player.full_name}
                                                                {isSelf ? ' (You)' : ''}
                                                            </b>
                                                            <span className={`tp-tier-badge tone-${row.status.tone}`}>
                                                                {row.status.short}
                                                            </span>
                                                        </div>
                                                        <small>
                                                            Sun: {formatPts(row.totals.sunday_practice)} ({row.counts.sunday_practice}) ·
                                                            Throw: {formatPts(row.totals.throwset)} ({row.counts.throwset}) ·
                                                            Personal: {formatPts(row.totals.personal)} ({row.counts.personal}) ·
                                                            Other: {formatPts(row.totals.other)}
                                                        </small>
                                                    </div>
                                                    <div className="tp-lb-score">
                                                        <strong>{formatPts(row.total)}</strong>
                                                        <small>PTS</small>
                                                    </div>
                                                    <span className="tp-expand-ico" aria-hidden="true">
                                                        {isExpanded ? <ChevronUp size={16} /> : <ChevronDown size={16} />}
                                                    </span>
                                                </div>

                                                {isExpanded && (
                                                    <div className="tp-lb-detail">
                                                        <div className="tp-lb-detail-head">
                                                            <span>{row.status.label}</span>
                                                            <Link to={`/profile/${row.player.id}`} className="inline-button">
                                                                View profile
                                                            </Link>
                                                        </div>
                                                        {row.logs.length ? (
                                                            <div className="tp-log-list">
                                                                {row.logs.map(log => {
                                                                    const catMeta = CATEGORIES.find(c => c.key === log.category);
                                                                    return (
                                                                        <div key={log.id} className="tp-log-row">
                                                                            <div>
                                                                                <b>
                                                                                    {catMeta?.label || log.category}
                                                                                    {' · '}
                                                                                    <span className={Number(log.points) < 0 ? 'neg' : 'pos'}>
                                                                                        {Number(log.points) > 0 ? '+' : ''}
                                                                                        {formatPts(log.points)} pts
                                                                                    </span>
                                                                                </b>
                                                                                <small>
                                                                                    {date(log.occurred_on)}
                                                                                    {log.note ? ` · ${log.note}` : ''}
                                                                                    {log.created_by && pMap[log.created_by]
                                                                                        ? ` · Added by ${pMap[log.created_by].full_name}`
                                                                                        : ''}
                                                                                </small>
                                                                            </div>
                                                                            {core && (
                                                                                <button
                                                                                    type="button"
                                                                                    className="small-btn danger"
                                                                                    title="Remove point entry"
                                                                                    disabled={busy}
                                                                                    onClick={() => deleteLog(log)}
                                                                                >
                                                                                    <Trash2 size={13} />
                                                                                </button>
                                                                            )}
                                                                        </div>
                                                                    );
                                                                })}
                                                            </div>
                                                        ) : (
                                                            <p className="small-note">No points logged yet for this tournament.</p>
                                                        )}
                                                    </div>
                                                )}
                                            </div>
                                        );
                                    })}
                                </div>
                            )}
                        </section>
                    </div>

                    {/* Council-Only: WhatsApp Vote & Unvote Activity Log */}
                    {core && (
                        <section className="dash-panel" style={{ marginTop: 20 }}>
                            <div className="dash-panel-head">
                                <div>
                                    <h3>WhatsApp vote &amp; unvote log</h3>
                                    <p>
                                        Live history of every poll selection and deselection for {currentTournament?.name || 'this tournament'}.
                                    </p>
                                </div>
                                <button
                                    type="button"
                                    className="small-btn"
                                    onClick={recalculateVotes}
                                    disabled={recalculating || !tourId}
                                    title="Replay all WhatsApp vote/unvote events and link any pending unmatched votes"
                                >
                                    <RefreshCw size={14} />
                                    {recalculating ? 'RECALCULATING…' : 'RECALCULATE VOTES'}
                                </button>
                            </div>

                            {voteLogMissing ? (
                                <p className="small-note" style={{ lineHeight: 1.6 }}>
                                    Run <code>supabase/upgrade-whatsapp-vote-history.sql</code> once in your Supabase SQL Editor to enable the WhatsApp vote &amp; unvote history log.
                                </p>
                            ) : (
                                <>
                                    <div className="tp-lb-filters">
                                        <select
                                            aria-label="Filter vote log by player"
                                            value={voteLogPlayer}
                                            onChange={e => setVoteLogPlayer(e.target.value)}
                                        >
                                            <option value="all">All players ({voteLogPlayerOptions.length})</option>
                                            {voteLogPlayerOptions.map(p => (
                                                <option key={p.id} value={p.id}>
                                                    {p.full_name}
                                                </option>
                                            ))}
                                        </select>
                                        <select
                                            aria-label="Filter vote log by action"
                                            value={voteLogAction}
                                            onChange={e => setVoteLogAction(e.target.value)}
                                        >
                                            <option value="all">All actions (voted &amp; unvoted)</option>
                                            <option value="voted">Voted only</option>
                                            <option value="unvoted">Unvoted only</option>
                                        </select>
                                    </div>

                                    {!filteredVoteEvents.length ? (
                                        <Empty
                                            icon={History}
                                            title="No vote activity yet"
                                            text={
                                                tourVoteEvents.length
                                                    ? 'No vote or unvote events match the selected player/action filter.'
                                                    : 'When players check or uncheck options in the WhatsApp poll, each action will show up here live.'
                                            }
                                        />
                                    ) : (
                                        <div className="tp-log-list" style={{ maxHeight: 420, overflowY: 'auto' }}>
                                            {filteredVoteEvents.map(ev => {
                                                const playerName = pMap[ev.player_id]?.full_name || 'Unknown player';
                                                const catLabel = CATEGORIES.find(c => c.key === ev.category)?.short || ev.category;
                                                const isVoted = ev.action === 'voted';
                                                const delta = Number(ev.points_delta) || 0;
                                                return (
                                                    <div key={ev.id} className="tp-log-row">
                                                        <div>
                                                            <b>
                                                                {playerName}{' '}
                                                                <span className={`tp-tier-badge ${isVoted ? 'tone-good' : 'tone-risk'}`} style={{ marginLeft: 4 }}>
                                                                    {isVoted ? 'VOTED' : 'UNVOTED'}
                                                                </span>{' '}
                                                                <span className={delta < 0 ? 'neg' : 'pos'}>
                                                                    {delta > 0 ? '+' : ''}
                                                                    {formatPts(delta)} pts
                                                                </span>
                                                            </b>
                                                            <small>
                                                                {ev.option_label || catLabel} · Poll: {date(ev.poll_date)} · {date(ev.created_at)} at {time(ev.created_at)}
                                                            </small>
                                                        </div>
                                                    </div>
                                                );
                                            })}
                                        </div>
                                    )}
                                </>
                            )}
                        </section>
                    )}
                </>
            )}
        </>
    );
}

function HeadingPlaceholder() {
    return (
        <div className="dash-heading">
            <span className="eyebrow">// ACCOUNTABILITY &amp; CONSISTENCY</span>
            <h1>TRAINING POINTS &amp; LEADERBOARD</h1>
            <p>Track tournament training consistency and points awarded by council.</p>
        </div>
    );
}
