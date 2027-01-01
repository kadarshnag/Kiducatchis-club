import 'dotenv/config';
import makeWASocket, {
  DisconnectReason,
  decryptPollVote,
  fetchLatestBaileysVersion,
  getAggregateVotesInPollMessage,
  getKeyAuthor,
  jidNormalizedUser,
  normalizeMessageContent,
  sha256,
  updateMessageWithPollUpdate,
  useMultiFileAuthState
} from '@whiskeysockets/baileys';
import cron from 'node-cron';
import pino from 'pino';
import qrcode from 'qrcode-terminal';
import { createDb } from './db.js';
import {
  buildDailyPollSpec,
  formatFriendlyLeaderboard,
  getLocalDateInfo,
  normalizePhone,
  phoneFromJid
} from './logic.js';

const {
  SUPABASE_URL,
  SUPABASE_SERVICE_ROLE_KEY,
  TOURNAMENT_ID = '',
  WHATSAPP_GROUP_JID = '',
  ADMIN_PHONES = '',
  TIMEZONE = 'Asia/Kolkata',
  POLL_CRON = '0 10 * * *',
  LEADERBOARD_CRON = '0 20 * * 0',
  AUTH_DIR = './auth_info',
  ALLOW_SELF_VOTES = 'false'
} = process.env;

const allowSelfVotes = String(ALLOW_SELF_VOTES).toLowerCase() === 'true';

const adminPhones = new Set(
  ADMIN_PHONES.split(',')
    .map(normalizePhone)
    .filter(Boolean)
);

const db = createDb(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);
const logger = pino({ level: 'silent' });

// In-memory cache of active poll messages: wa_message_id -> { pollRow, waMessage }
const pollCache = new Map();
// Cached group participant mappings: lid/jid -> { phone, lid }
const lidToPhone = new Map();

let activeSocket = null;
let cronStarted = false;

function getMessageText(msg) {
  const m = msg?.message;
  if (!m) return '';
  return (
    m.conversation ||
    m.extendedTextMessage?.text ||
    m.ephemeralMessage?.message?.extendedTextMessage?.text ||
    m.ephemeralMessage?.message?.conversation ||
    ''
  ).trim();
}

function getVoterJidFromPollUpdate(pollUpdate, meId) {
  const key = pollUpdate?.pollUpdateMessageKey;
  if (!key) return '';
  if (key.fromMe) return meId ? jidNormalizedUser(meId) : '';
  return jidNormalizedUser(key.participant || key.remoteJid || '');
}

async function resolveVoterIdentity(sock, groupJid, voterJid) {
  const normalized = jidNormalizedUser(voterJid || '');
  if (!normalized) return { voterJid: '', phone: '', lid: '' };

  if (!normalized.endsWith('@lid')) {
    return { voterJid: normalized, phone: phoneFromJid(normalized), lid: '' };
  }

  // Try cached LID -> phone mapping first
  const cachedPhone = lidToPhone.get(normalized);
  if (cachedPhone) {
    return { voterJid: normalized, phone: cachedPhone, lid: normalized };
  }

  // Refresh group metadata to resolve privacy @lid IDs to phone numbers
  if (sock && groupJid && groupJid.endsWith('@g.us')) {
    try {
      const meta = await sock.groupMetadata(groupJid);
      for (const p of meta.participants || []) {
        const pId = p.id ? jidNormalizedUser(p.id) : '';
        const pLid = p.lid ? jidNormalizedUser(p.lid) : '';
        const pPhone = phoneFromJid(pId) || (p.phoneNumber ? normalizePhone(p.phoneNumber) : '');
        if (pLid && pPhone) lidToPhone.set(pLid, pPhone);
      }
    } catch (err) {
      console.warn('[bot] Could not fetch groupMetadata for LID resolution:', err.message);
    }
  }

  return {
    voterJid: normalized,
    phone: lidToPhone.get(normalized) || '',
    lid: normalized
  };
}

async function loadPollRecord(waMessageId) {
  if (pollCache.has(waMessageId)) return pollCache.get(waMessageId);

  const row = await db.getPollByWaMessageId(waMessageId);
  if (!row || !row.decodedMessage) return null;

  const entry = { pollRow: row, waMessage: row.decodedMessage };
  pollCache.set(waMessageId, entry);
  return entry;
}

function mergePollUpdateIntoMessage(waMessage, pollUpdate) {
  if (!waMessage.pollUpdates) waMessage.pollUpdates = [];
  if (typeof updateMessageWithPollUpdate === 'function') {
    updateMessageWithPollUpdate(waMessage, pollUpdate);
    return;
  }
  const keyId = pollUpdate?.pollUpdateMessageKey?.id;
  const idx = keyId
    ? waMessage.pollUpdates.findIndex(p => p?.pollUpdateMessageKey?.id === keyId)
    : -1;
  if (idx >= 0) waMessage.pollUpdates[idx] = pollUpdate;
  else waMessage.pollUpdates.push(pollUpdate);
}

async function sendDailyPoll(sock) {
  const targetGroup = WHATSAPP_GROUP_JID.trim();
  if (!targetGroup) {
    console.warn('[poll] WHATSAPP_GROUP_JID not set. Run !groups to find your group JID.');
    return;
  }

  const dateInfo = getLocalDateInfo(new Date(), TIMEZONE);
  const { tournament, program } = await db.getActiveTournamentAndProgram(TOURNAMENT_ID);
  const spec = buildDailyPollSpec(program, dateInfo);

  const sent = await sock.sendMessage(targetGroup, {
    poll: {
      name: spec.question,
      values: spec.values,
      selectableCount: spec.selectableCount
    }
  });

  if (!sent?.key?.id) {
    throw new Error('WhatsApp did not return a message ID for the sent poll.');
  }

  const pollRow = await db.saveSentPoll({
    tournamentId: tournament.id,
    groupJid: targetGroup,
    waMessageId: sent.key.id,
    pollDate: dateInfo.isoDate,
    optionsMap: spec.optionsMap,
    pollMessage: sent
  });

  pollCache.set(sent.key.id, { pollRow, waMessage: sent });
  console.log(
    `[poll] Sent daily poll (${dateInfo.isoDate}${dateInfo.isSunday ? ', SUNDAY' : ''}) ` +
    `for "${tournament.name}" with ${spec.values.length} options (id=${sent.key.id}).`
  );
}

async function sendLeaderboard(sock, destinationJid = '') {
  const targetGroup = (destinationJid || WHATSAPP_GROUP_JID).trim();
  if (!targetGroup) {
    console.warn('[board] WHATSAPP_GROUP_JID not set. Run !groups to find your group JID.');
    return;
  }

  const dateInfo = getLocalDateInfo(new Date(), TIMEZONE);
  const { tournament } = await db.getActiveTournamentAndProgram(TOURNAMENT_ID);
  const rows = await db.getLeaderboardRows(tournament.id);
  const text = formatFriendlyLeaderboard(rows, {
    tournamentName: tournament.name,
    displayDate: dateInfo.displayDate
  });

  await sock.sendMessage(targetGroup, { text });
  console.log(`[board] Sent leaderboard for "${tournament.name}" (${rows.length} players) to ${targetGroup}.`);
}

function toBytes(value) {
  if (!value) return null;
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Uint8Array) return Buffer.from(value);
  if (typeof value === 'string') return Buffer.from(value, 'base64');
  if (value.type === 'Buffer' && Array.isArray(value.data)) return Buffer.from(value.data);
  if (Array.isArray(value)) return Buffer.from(value);
  return null;
}

function getPollMessageSecret(waMessage) {
  const m = waMessage?.message || {};
  const raw =
    m.messageContextInfo?.messageSecret ||
    m.pollCreationMessage?.messageContextInfo?.messageSecret ||
    m.pollCreationMessageV2?.messageContextInfo?.messageSecret ||
    m.pollCreationMessageV3?.messageContextInfo?.messageSecret ||
    null;
  return toBytes(raw);
}

function getPollOptionNamesFromMessage(waMessage) {
  const m = waMessage?.message || {};
  const opts =
    m.pollCreationMessage?.options ||
    m.pollCreationMessageV2?.options ||
    m.pollCreationMessageV3?.options ||
    [];
  return opts.map(o => o.optionName || '').filter(Boolean);
}

function mapOptionHashesToNames(selectedOptions, optionNames) {
  if (!Array.isArray(selectedOptions) || !selectedOptions.length) return [];
  const byHash = new Map();
  for (const name of optionNames) {
    byHash.set(sha256(Buffer.from(name)).toString('hex'), name);
  }
  const names = [];
  for (const opt of selectedOptions) {
    const bytes = toBytes(opt);
    if (!bytes) continue;
    const match = byHash.get(Buffer.from(bytes).toString('hex'));
    if (match) names.push(match);
  }
  return names;
}

async function applyVoterSelection(sock, pollRow, voterJid, selectedOptions) {
  const meId = sock.user?.id ? jidNormalizedUser(sock.user.id) : '';
  const meLid = sock.user?.lid ? jidNormalizedUser(sock.user.lid) : '';
  const normVoter = jidNormalizedUser(voterJid || '');
  if (!normVoter) return;

  const isSelfVote = (meId && normVoter === meId) || (meLid && normVoter === meLid);
  if (isSelfVote && !allowSelfVotes) {
    console.log(`[poll-sync] Ignoring self-vote (${normVoter}) because ALLOW_SELF_VOTES=false.`);
    return;
  }

  const identity = await resolveVoterIdentity(sock, pollRow.group_jid, normVoter);
  const player = await db.findProfileByWhatsApp({
    phone: identity.phone,
    lid: identity.lid
  });

  if (!player) {
    await db.recordUnmatchedVote({
      pollId: pollRow.id,
      voterJid: identity.voterJid,
      phone: identity.phone,
      lid: identity.lid,
      selectedOptions
    });
    console.log(
      `[poll-sync] Unlinked voter ${identity.phone || identity.lid || identity.voterJid} ` +
      `selected: ${selectedOptions.length ? selectedOptions.join(', ') : '(cleared)'}`
    );
    return;
  }

  if (!player.is_active) return;

  const res = await db.syncPlayerPollVote({
    poll: pollRow,
    player,
    selectedOptions
  });
  console.log(
    `[poll-sync] ${player.full_name}: active=[${res.addedOrKept.join(', ') || 'none'}]` +
    (res.removed.length ? ` removed=[${res.removed.join(', ')}]` : '')
  );
}

/**
 * Baileys 6.7.x comments out internal pollUpdateMessage decryption inside process-message.js,
 * so votes arrive in messages.upsert as encrypted pollUpdateMessage payloads.
 * We decrypt them directly here (trying PN + LID creator/voter combinations).
 */
async function handlePollUpdateMessage(sock, msg) {
  const content = normalizeMessageContent(msg?.message);
  const pollUpdateMsg = content?.pollUpdateMessage;
  if (!pollUpdateMsg) return false;

  const creationMsgKey = pollUpdateMsg.pollCreationMessageKey;
  if (!creationMsgKey?.id) return true;

  const entry = await loadPollRecord(creationMsgKey.id);
  if (!entry) {
    console.log(`[poll-raw] Vote for untracked poll id=${creationMsgKey.id}`);
    return true;
  }

  const { pollRow, waMessage } = entry;
  const pollEncKey = getPollMessageSecret(waMessage);
  if (!pollEncKey) {
    console.error(`[poll-raw] Missing messageSecret for poll id=${creationMsgKey.id}. Send a fresh !poll.`);
    return true;
  }

  const encPayload = toBytes(pollUpdateMsg.vote?.encPayload);
  const encIv = toBytes(pollUpdateMsg.vote?.encIv);
  if (!encPayload || !encIv) {
    console.warn(`[poll-raw] Empty encPayload/encIv for poll id=${creationMsgKey.id}`);
    return true;
  }

  const meId = sock.user?.id ? jidNormalizedUser(sock.user.id) : '';
  const meLid = sock.user?.lid ? jidNormalizedUser(sock.user.lid) : '';
  const rawCreator = getKeyAuthor(creationMsgKey, meId);
  const rawVoter = getKeyAuthor(msg.key, meId);

  const voterIdentity = await resolveVoterIdentity(sock, pollRow.group_jid, rawVoter);
  const creatorIdentity = await resolveVoterIdentity(sock, pollRow.group_jid, rawCreator);

  const creatorCandidates = [
    ...new Set(
      [
        rawCreator,
        creatorIdentity.phone ? `${creatorIdentity.phone}@s.whatsapp.net` : '',
        creatorIdentity.lid,
        meId,
        meLid
      ]
        .filter(Boolean)
        .map(jidNormalizedUser)
    )
  ];

  const voterCandidates = [
    ...new Set(
      [
        rawVoter,
        msg.key?.participant || '',
        msg.key?.participantAlt || '',
        voterIdentity.phone ? `${voterIdentity.phone}@s.whatsapp.net` : '',
        voterIdentity.lid,
        msg.key?.fromMe ? meId : '',
        msg.key?.fromMe ? meLid : ''
      ]
        .filter(Boolean)
        .map(jidNormalizedUser)
    )
  ];

  let voteMsg = null;
  let lastErr = null;
  let matchedVoter = rawVoter;

  outer: for (const pollCreatorJid of creatorCandidates) {
    for (const voterJid of voterCandidates) {
      try {
        voteMsg = decryptPollVote(
          { encPayload, encIv },
          {
            pollEncKey,
            pollCreatorJid,
            pollMsgId: creationMsgKey.id,
            voterJid
          }
        );
        matchedVoter = voterJid;
        break outer;
      } catch (err) {
        lastErr = err;
      }
    }
  }

  if (!voteMsg) {
    console.error(
      `[poll-raw] Failed to decrypt vote for poll ${creationMsgKey.id} ` +
      `(creators=${creatorCandidates.join(',')}, voters=${voterCandidates.join(',')}):`,
      lastErr?.message || lastErr
    );
    return true;
  }

  const optionNames = getPollOptionNamesFromMessage(waMessage);
  const selectedOptions = mapOptionHashesToNames(voteMsg.selectedOptions, optionNames);
  console.log(
    `[poll-raw] Decrypted vote from ${matchedVoter}: [${selectedOptions.join(', ') || 'cleared'}]`
  );

  // Use rawVoter (resolved via groupMetadata if LID) for profile lookup
  await applyVoterSelection(sock, pollRow, rawVoter || matchedVoter, selectedOptions);
  return true;
}

async function handlePollUpdates(sock, updates) {
  const meId = sock.user?.id ? jidNormalizedUser(sock.user.id) : '';

  for (const { key, update } of updates) {
    if (!update?.pollUpdates?.length || !key?.id) continue;

    const entry = await loadPollRecord(key.id);
    if (!entry) continue;

    const { pollRow, waMessage } = entry;
    const touchedVoters = new Set();

    for (const pu of update.pollUpdates) {
      mergePollUpdateIntoMessage(waMessage, pu);
      const vJid = getVoterJidFromPollUpdate(pu, meId);
      if (vJid) touchedVoters.add(vJid);
    }

    if (!touchedVoters.size) continue;

    // Persist updated poll message snapshot so unvotes/edits remain accurate after restarts
    try {
      await db.updatePollMessageSnapshot(pollRow.id, waMessage);
    } catch (err) {
      console.error('[poll-sync] Failed to persist poll snapshot:', err.message);
    }

    const aggregated = getAggregateVotesInPollMessage(
      { message: waMessage.message, pollUpdates: waMessage.pollUpdates },
      meId
    );

    const optionsByVoter = new Map();
    for (const opt of aggregated || []) {
      for (const voter of opt.voters || []) {
        const norm = jidNormalizedUser(voter);
        if (!optionsByVoter.has(norm)) optionsByVoter.set(norm, []);
        optionsByVoter.get(norm).push(opt.name);
      }
    }

    for (const voterJid of touchedVoters) {
      const selectedOptions = optionsByVoter.get(voterJid) || [];
      await applyVoterSelection(sock, pollRow, voterJid, selectedOptions);
    }
  }
}

async function handleAdminCommand(sock, msg) {
  const text = getMessageText(msg);
  if (!text.startsWith('!')) return;

  const remoteJid = msg.key.remoteJid || '';
  const senderJid = jidNormalizedUser(msg.key.fromMe ? sock.user?.id : msg.key.participant || remoteJid);
  const identity = await resolveVoterIdentity(sock, remoteJid, senderJid);

  const [cmd, ...rest] = text.split(/\s+/);
  const command = cmd.toLowerCase();

  const isBotSelf = Boolean(msg.key.fromMe);
  const isAllowedAdmin = isBotSelf || (identity.phone && adminPhones.has(identity.phone));
  const isConfiguredGroup = Boolean(WHATSAPP_GROUP_JID && remoteJid === WHATSAPP_GROUP_JID.trim());

  // Anyone in the configured club group (or any admin) can request !leaderboard / !board
  if (command === '!leaderboard' || command === '!board') {
    if (!isAllowedAdmin && !isConfiguredGroup) return;
    try {
      const target = isConfiguredGroup ? remoteJid : WHATSAPP_GROUP_JID.trim() || remoteJid;
      await sendLeaderboard(sock, target);
      if (target !== remoteJid) {
        await sock.sendMessage(remoteJid, { text: 'Leaderboard posted.' }, { quoted: msg });
      }
    } catch (err) {
      console.error(`[cmd ${command}]`, err);
      await sock.sendMessage(remoteJid, { text: `Error: ${err.message}` }, { quoted: msg });
    }
    return;
  }

  if (!isAllowedAdmin) return;

  const reply = content => sock.sendMessage(remoteJid, { text: content }, { quoted: msg });

  try {
    if (command === '!groups') {
      const groups = await sock.groupFetchAllParticipating();
      const list = Object.values(groups || {}).map(g => `• ${g.subject}\n  ${g.id}`);
      await reply(list.length ? `Groups:\n\n${list.join('\n\n')}` : 'No groups found.');
    } else if (command === '!poll') {
      await sendDailyPoll(sock);
      await reply('Daily poll posted.');
    } else if (command === '!players') {
      const { tournament } = await db.getActiveTournamentAndProgram(TOURNAMENT_ID);
      const players = await db.listPlayers(tournament.id);
      if (!players.length) {
        await reply(`No active players found on ${tournament.name}'s roster.`);
        return;
      }
      const lines = players.map(p => {
        const tag = p.whatsapp_phone ? `✅ ${p.whatsapp_phone}` : p.whatsapp_lid ? '✅ LID linked' : '— unlinked';
        return `• ${p.full_name}\n  ID: ${p.id.slice(0, 8)}  |  ${tag}`;
      });
      await reply(
        `*${tournament.name} Players (${players.length})*\n\n${lines.join('\n')}\n\nLink with:\n!link <phone> <ID>`
      );
    } else if (command === '!link') {
      const phone = rest[0];
      const target = rest.slice(1).join(' ');
      if (!phone || !target) {
        await reply(
          'Usage: !link <phoneWithCountryCode> <playerId>\n' +
          'Send !players to copy each player’s 8-char ID.\n' +
          'Example: !link 919876543210 a1b2c3d4'
        );
        return;
      }
      const { player, phone: savedPhone, replayed } = await db.linkPlayerPhone(phone, target);
      await reply(
        `Linked ${player.full_name} (${player.id.slice(0, 8)}) → ${savedPhone}` +
        (replayed ? `\nApplied ${replayed} pending poll vote(s).` : '')
      );
    } else if (command === '!unlink') {
      const target = rest.join(' ');
      if (!target) {
        await reply('Usage:\n• !unlink all\n• !unlink <phone>\n• !unlink <playerId>');
        return;
      }
      const { unlinked } = await db.unlinkPlayers(target);
      if (!unlinked.length) {
        await reply('No linked players found to unlink.');
        return;
      }
      await reply(
        `Unlinked ${unlinked.length} player(s):\n` +
        unlinked.map(p => `• ${p.full_name} (${p.id.slice(0, 8)})`).join('\n')
      );
    } else if (command === '!recalc') {
      const { tournament } = await db.getActiveTournamentAndProgram(TOURNAMENT_ID);
      const res = await db.recalculateVotes(tournament.id);
      await reply(
        `Recalculated WhatsApp votes for *${tournament.name}*:\n` +
        `• Added: ${res.inserted || 0}\n` +
        `• Updated: ${res.updated || 0}\n` +
        `• Removed: ${res.removed || 0}\n` +
        `• Unmatched linked: ${res.replayed_unmatched || 0}`
      );
    } else if (command === '!status') {
      const { tournament, program } = await db.getActiveTournamentAndProgram(TOURNAMENT_ID);
      const linkedCount = await db.getLinkedPlayerCount();
      await reply(
        [
          `Bot status: Online`,
          `Tournament: ${tournament.name}`,
          `Points: Sun ${program?.sunday_points ?? 8} / Throw ${program?.throwset_points ?? 3} / Personal ${program?.personal_points ?? 2}`,
          `Linked players: ${linkedCount}`,
          `Poll cron: ${POLL_CRON} (${TIMEZONE})`,
          `Board cron: ${LEADERBOARD_CRON} (${TIMEZONE})`,
          `Allow self votes: ${allowSelfVotes ? 'yes (test mode)' : 'no'}`,
          `Group JID: ${WHATSAPP_GROUP_JID || '(not set)'}`
        ].join('\n')
      );
    }
  } catch (err) {
    console.error(`[cmd ${command}]`, err);
    await reply(`Error: ${err.message}`);
  }
}

function startSchedulers() {
  if (cronStarted) return;
  cronStarted = true;

  if (!cron.validate(POLL_CRON)) throw new Error(`Invalid POLL_CRON: ${POLL_CRON}`);
  if (!cron.validate(LEADERBOARD_CRON)) throw new Error(`Invalid LEADERBOARD_CRON: ${LEADERBOARD_CRON}`);

  cron.schedule(
    POLL_CRON,
    async () => {
      if (!activeSocket) return;
      try {
        await sendDailyPoll(activeSocket);
      } catch (err) {
        console.error('[cron poll]', err);
      }
    },
    { timezone: TIMEZONE }
  );

  cron.schedule(
    LEADERBOARD_CRON,
    async () => {
      if (!activeSocket) return;
      try {
        await sendLeaderboard(activeSocket);
      } catch (err) {
        console.error('[cron board]', err);
      }
    },
    { timezone: TIMEZONE }
  );

  console.log(`[cron] Scheduled poll (${POLL_CRON}) and leaderboard (${LEADERBOARD_CRON}) in ${TIMEZONE}.`);
}

async function startBot() {
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  const { version } = await fetchLatestBaileysVersion();

  const sock = makeWASocket({
    version,
    logger,
    auth: state,
    markOnlineOnConnect: false,
    syncFullHistory: false,
    getMessage: async key => {
      if (!key?.id) return undefined;
      const entry = await loadPollRecord(key.id);
      return entry?.waMessage?.message || undefined;
    }
  });

  activeSocket = sock;
  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', update => {
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      console.log('\nScan this QR code with your dedicated club WhatsApp number (Linked Devices):\n');
      qrcode.generate(qr, { small: true });
    }

    if (connection === 'open') {
      console.log('[bot] Connected to WhatsApp!');
      startSchedulers();
    }

    if (connection === 'close') {
      const code = lastDisconnect?.error?.output?.statusCode;
      const loggedOut = code === DisconnectReason.loggedOut;
      console.warn(`[bot] Connection closed (code=${code}).`, loggedOut ? 'Logged out — re-scan QR.' : 'Reconnecting in 3s...');
      if (!loggedOut) {
        setTimeout(() => {
          startBot().catch(err => console.error('[bot] Reconnect error:', err));
        }, 3000);
      }
    }
  });

  sock.ev.on('messages.update', async updates => {
    try {
      await handlePollUpdates(sock, updates);
    } catch (err) {
      console.error('[messages.update]', err);
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    for (const msg of messages) {
      if (!msg?.message) continue;
      try {
        const wasPollVote = await handlePollUpdateMessage(sock, msg);
        if (wasPollVote) continue;
      } catch (err) {
        console.error('[pollUpdateMessage]', err);
      }
      if (type !== 'notify') continue;
      try {
        await handleAdminCommand(sock, msg);
      } catch (err) {
        console.error('[adminCommand]', err);
      }
    }
  });
}

// Baileys' internal socket pipeline (e.g. sendRetryRequest during a message
// that failed to decrypt) can reject without a handler. Node 24 exits the
// whole process on that, so keep the bot alive and log it instead.
process.on('unhandledRejection', err => {
  console.error('[unhandledRejection]', err);
});

startBot().catch(err => {
  console.error('[fatal]', err);
  process.exit(1);
});
