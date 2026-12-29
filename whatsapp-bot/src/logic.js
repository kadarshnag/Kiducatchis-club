export const DEFAULT_POINTS = {
  sunday_practice: 8,
  throwset: 3,
  personal: 2
};

export function formatPts(value) {
  const n = Number(value) || 0;
  return Number.isInteger(n) ? String(n) : n.toFixed(1).replace(/\.0$/, '');
}

export function normalizePhone(raw) {
  if (!raw) return '';
  return String(raw).replace(/\D/g, '');
}

export function phoneFromJid(jid) {
  if (!jid) return '';
  const str = String(jid);
  if (str.endsWith('@lid')) return '';
  const userPart = str.split('@')[0] || '';
  const base = userPart.split(':')[0] || '';
  return normalizePhone(base);
}

/**
 * Returns { isoDate: 'YYYY-MM-DD', weekday: 'Sunday'|..., isSunday: boolean, displayDate: 'Tue, 29 Dec' }
 * evaluated in the given IANA timezone (default Asia/Kolkata).
 */
export function getLocalDateInfo(date = new Date(), timeZone = 'Asia/Kolkata') {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    weekday: 'long'
  }).formatToParts(date);

  const map = Object.fromEntries(parts.map(p => [p.type, p.value]));
  const isoDate = `${map.year}-${map.month}-${map.day}`;
  const weekday = map.weekday || '';
  const isSunday = weekday.toLowerCase() === 'sunday';

  const displayDate = new Intl.DateTimeFormat('en-IN', {
    timeZone,
    weekday: 'short',
    day: 'numeric',
    month: 'short'
  }).format(date);

  return { isoDate, weekday, isSunday, displayDate };
}

/**
 * Builds today's poll title, option labels, and optionsMap (label -> { category, points }).
 * Sunday practice is ONLY included when dateInfo.isSunday === true.
 */
export function buildDailyPollSpec(program, dateInfo) {
  const sundayPts = Number(program?.sunday_points ?? DEFAULT_POINTS.sunday_practice);
  const throwsetPts = Number(program?.throwset_points ?? DEFAULT_POINTS.throwset);
  const personalPts = Number(program?.personal_points ?? DEFAULT_POINTS.personal);

  const entries = [];

  if (dateInfo.isSunday) {
    entries.push({
      label: `Sunday practice (${formatPts(sundayPts)} pts)`,
      category: 'sunday_practice',
      points: sundayPts
    });
  }

  entries.push({
    label: `Throw sets (${formatPts(throwsetPts)} pts)`,
    category: 'throwset',
    points: throwsetPts
  });

  entries.push({
    label: `Personal training / gym / run / game at LA (${formatPts(personalPts)} pts)`,
    category: 'personal',
    points: personalPts
  });

  const optionsMap = {};
  for (const e of entries) {
    optionsMap[e.label] = {
      category: e.category,
      points: e.points
    };
  }

  const question = dateInfo.isSunday
    ? `Sunday Training Check-in · ${dateInfo.displayDate} (Select all you did today)`
    : `Training Check-in · ${dateInfo.displayDate} (Select all you did today)`;

  return {
    question,
    values: entries.map(e => e.label),
    optionsMap,
    selectableCount: 0 // 0 = allow multiple selections
  };
}

/**
 * Maps selected poll option strings to unique desired { category, points } items.
 */
export function mapSelectedOptionsToCategories(selectedOptions, optionsMap) {
  const byCategory = new Map();
  if (!Array.isArray(selectedOptions) || !optionsMap) return [];

  for (const optName of selectedOptions) {
    const meta = optionsMap[optName];
    if (!meta || !meta.category) continue;
    const pts = Number(meta.points);
    if (!pts || Number.isNaN(pts)) continue;
    byCategory.set(meta.category, {
      category: meta.category,
      points: pts,
      label: optName
    });
  }

  return [...byCategory.values()];
}

/**
 * Computes which categories to upsert vs delete for a single (poll_id, player_id).
 */
export function diffPollCategories(existingCategories, desiredItems) {
  const existingSet = new Set(existingCategories || []);
  const desiredSet = new Set(desiredItems.map(i => i.category));

  const toUpsert = desiredItems;
  const toDelete = [...existingSet].filter(cat => !desiredSet.has(cat));

  return { toUpsert, toDelete };
}

/**
 * Computes audit log rows for genuine vote / unvote transitions only.
 * Duplicate unchanged selections return [].
 */
export function buildVoteEventRows({ poll, playerId, existingRows, desiredItems }) {
  const existingByCat = new Map((existingRows || []).map(r => [r.category, r]));
  const desiredByCat = new Map((desiredItems || []).map(i => [i.category, i]));

  const labelByCat = new Map();
  for (const [label, meta] of Object.entries(poll?.options_map || {})) {
    if (meta?.category && !labelByCat.has(meta.category)) {
      labelByCat.set(meta.category, label);
    }
  }

  const events = [];

  for (const [category, item] of desiredByCat.entries()) {
    if (!existingByCat.has(category)) {
      events.push({
        poll_id: poll.id,
        tournament_id: poll.tournament_id,
        player_id: playerId,
        action: 'voted',
        category,
        option_label: item.label || labelByCat.get(category) || category,
        points_delta: Number(item.points) || 0,
        poll_date: poll.poll_date
      });
    }
  }

  for (const [category, row] of existingByCat.entries()) {
    if (!desiredByCat.has(category)) {
      const removedPts = Number(row.points) || 0;
      events.push({
        poll_id: poll.id,
        tournament_id: poll.tournament_id,
        player_id: playerId,
        action: 'unvoted',
        category,
        option_label: labelByCat.get(category) || category,
        points_delta: -Math.abs(removedPts),
        poll_date: poll.poll_date
      });
    }
  }

  return events;
}

/**
 * Formats the WhatsApp leaderboard message with bold, italic, and monospace styling
 * in a friendly, points-only tone.
 * Intentionally omits any duty exemptions, warnings, or eligibility messages.
 */
export function formatFriendlyLeaderboard(rows, { tournamentName, displayDate }) {
  const subtitle = tournamentName ? `${tournamentName} · ${displayDate}` : `Updated: ${displayDate}`;
  const header = [
    '╔══════════════════╗',
    '   🏆 *KIDUCATCHIS* 🏆',
    '   *_TRAINING LEADERBOARD_*',
    '╚══════════════════╝',
    '',
    `> _${subtitle}_`,
    '*━━━━━━━━━━━━━━━━━━*'
  ];

  if (!rows.length) {
    return [
      ...header,
      '',
      '*_No points on the board yet!_*',
      '_Vote in the training poll to kick things off!_ 💪🔥',
      '*━━━━━━━━━━━━━━━━━━*'
    ].join('\n');
  }

  const topLines = [];
  const restLines = [];

  rows.forEach((row, idx) => {
    const rank = idx + 1;
    const pts = `${formatPts(row.total)} pts`;
    if (rank === 1) {
      topLines.push(`🥇 *_${row.name}_*\n      \`${pts}\` 🔥`);
    } else if (rank === 2) {
      topLines.push(`🥈 *_${row.name}_*\n      \`${pts}\` ✨`);
    } else if (rank === 3) {
      topLines.push(`🥉 *_${row.name}_*\n      \`${pts}\` ⚡`);
    } else {
      restLines.push(`*${rank}.* ${row.name} — *\`${pts}\`*`);
    }
  });

  const sections = [...header, ''];
  if (topLines.length) sections.push(topLines.join('\n\n'));
  if (topLines.length && restLines.length) sections.push('', '*┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄*');
  if (restLines.length) sections.push(restLines.join('\n'));

  sections.push(
    '',
    '*━━━━━━━━━━━━━━━━━━*',
    '*_Amazing consistency, team!_*',
    '_Keep showing up, keep throwing, keep having fun!_ 💪🚀'
  );

  return sections.join('\n');
}
