import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildDailyPollSpec,
  buildVoteEventRows,
  diffPollCategories,
  formatFriendlyLeaderboard,
  getLocalDateInfo,
  mapSelectedOptionsToCategories,
  phoneFromJid
} from './logic.js';

test('poll omits Sunday practice on weekdays', () => {
  const tue = getLocalDateInfo(new Date('2026-12-29T04:30:00Z'), 'Asia/Kolkata'); // 10:00 AM IST Tuesday
  assert.equal(tue.isSunday, false);
  const spec = buildDailyPollSpec({ sunday_points: 8, throwset_points: 3, personal_points: 2 }, tue);
  assert.equal(spec.selectableCount, 0);
  assert.equal(spec.values.length, 2);
  assert.ok(spec.values.every(v => !v.toLowerCase().includes('sunday')));
});

test('poll includes Sunday practice on Sundays (8 / 3 / 2 pts)', () => {
  const sun = getLocalDateInfo(new Date('2026-12-27T04:30:00Z'), 'Asia/Kolkata'); // 10:00 AM IST Sunday
  assert.equal(sun.isSunday, true);
  const spec = buildDailyPollSpec(null, sun);
  assert.equal(spec.values.length, 3);
  assert.equal(spec.optionsMap['Sunday practice (8 pts)'].category, 'sunday_practice');
  assert.equal(spec.optionsMap['Sunday practice (8 pts)'].points, 8);
  assert.equal(spec.optionsMap['Throw sets (3 pts)'].points, 3);
  assert.equal(spec.optionsMap['Personal training / gym / run / game at LA (2 pts)'].points, 2);
});

test('reconciliation adds checked options and removes unchecked options', () => {
  const sun = getLocalDateInfo(new Date('2026-12-27T04:30:00Z'), 'Asia/Kolkata');
  const spec = buildDailyPollSpec(null, sun);

  // Player originally had sunday_practice + throwset, then unchecks sunday_practice and checks personal
  const desired = mapSelectedOptionsToCategories(
    ['Throw sets (3 pts)', 'Personal training / gym / run / game at LA (2 pts)'],
    spec.optionsMap
  );
  const { toUpsert, toDelete } = diffPollCategories(['sunday_practice', 'throwset'], desired);
  assert.deepEqual(toUpsert.map(i => i.category).sort(), ['personal', 'throwset']);
  assert.deepEqual(toDelete, ['sunday_practice']);

  // Player unchecks everything -> all bot rows removed
  const cleared = diffPollCategories(['throwset'], mapSelectedOptionsToCategories([], spec.optionsMap));
  assert.deepEqual(cleared.toUpsert, []);
  assert.deepEqual(cleared.toDelete, ['throwset']);
});

test('friendly leaderboard shows only names and points (no duty or warning text)', () => {
  const msg = formatFriendlyLeaderboard(
    [
      { name: 'Arjun', total: 210 },
      { name: 'Karthik', total: 184 },
      { name: 'Rohan', total: 165 },
      { name: 'Meera', total: 95 }
    ],
    { tournamentName: 'Winter Cup', displayDate: 'Sun, 27 Dec' }
  );
  assert.match(msg, /🥇 \*_Arjun_\*/);
  assert.match(msg, /`210 pts`/);
  assert.match(msg, /🥈 \*_Karthik_\*/);
  assert.match(msg, /🥉 \*_Rohan_\*/);
  assert.match(msg, /\*4\.\* Meera — \*`95 pts`\*/);
  assert.doesNotMatch(msg, /water|electrolyte|game time|risk|exempt/i);
});

test('buildVoteEventRows logs only genuine voted/unvoted transitions', () => {
  const poll = {
    id: 'poll-1',
    tournament_id: 'tour-1',
    poll_date: '2026-12-29',
    options_map: {
      'Throw sets (3 pts)': { category: 'throwset', points: 3 },
      'Personal training / gym / run / game at LA (2 pts)': { category: 'personal', points: 2 }
    }
  };

  // Check personal, uncheck throwset
  const events = buildVoteEventRows({
    poll,
    playerId: 'player-1',
    existingRows: [{ category: 'throwset', points: 3 }],
    desiredItems: [
      { category: 'personal', points: 2, label: 'Personal training / gym / run / game at LA (2 pts)' }
    ]
  });
  assert.equal(events.length, 2);
  assert.deepEqual(
    events.find(e => e.action === 'voted'),
    {
      poll_id: 'poll-1',
      tournament_id: 'tour-1',
      player_id: 'player-1',
      action: 'voted',
      category: 'personal',
      option_label: 'Personal training / gym / run / game at LA (2 pts)',
      points_delta: 2,
      poll_date: '2026-12-29'
    }
  );
  assert.deepEqual(
    events.find(e => e.action === 'unvoted'),
    {
      poll_id: 'poll-1',
      tournament_id: 'tour-1',
      player_id: 'player-1',
      action: 'unvoted',
      category: 'throwset',
      option_label: 'Throw sets (3 pts)',
      points_delta: -3,
      poll_date: '2026-12-29'
    }
  );

  // Duplicate unchanged vote emits no audit events
  const none = buildVoteEventRows({
    poll,
    playerId: 'player-1',
    existingRows: [{ category: 'throwset', points: 3 }],
    desiredItems: [{ category: 'throwset', points: 3, label: 'Throw sets (3 pts)' }]
  });
  assert.deepEqual(none, []);
});

test('phoneFromJid ignores privacy @lid JIDs and strips device suffix', () => {
  assert.equal(phoneFromJid('919876543210:12@s.whatsapp.net'), '919876543210');
  assert.equal(phoneFromJid('1234567890@lid'), '');
});
