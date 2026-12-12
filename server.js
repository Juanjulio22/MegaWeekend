'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { promisify } = require('node:util');
const mysql = require('mysql2/promise');

const scrypt = promisify(crypto.scrypt);
const ROOT = __dirname;
const SESSION_COOKIE = 'torneoenvivo_session';
const SESSION_TTL_MS = 8 * 60 * 60 * 1000;
const MAX_REFEREES = 200;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_FAILURES = 10;
const TOURNAMENT_ID = Number(process.env.TOURNAMENT_ID || 1);
const TEST_MODE_HOST = process.env.HOST || '127.0.0.1';
const TEST_MODE_DB_HOST = (process.env.MYSQL_HOST || '127.0.0.1').toLowerCase();
const LOCAL_TEST_MODE = process.env.TEST_MODE === '1'
  && process.env.NODE_ENV !== 'production'
  && ['127.0.0.1', 'localhost', '::1'].includes(TEST_MODE_HOST)
  && ['127.0.0.1', 'localhost', '::1'].includes(TEST_MODE_DB_HOST);
const mysqlHost = process.env.MYSQL_HOST || '127.0.0.1';
const localMySQLHosts = new Set(['127.0.0.1', 'localhost', '::1']);
const mysqlSslOverride = process.env.MYSQL_SSL?.trim().toLowerCase();
const mysqlSslEnabled = mysqlSslOverride === 'true'
  || (mysqlSslOverride !== 'false' && !localMySQLHosts.has(mysqlHost.trim().toLowerCase()));
const mysqlSslCA = process.env.MYSQL_SSL_CA?.replace(/\\n/g, '\n').trim();
const mysqlSsl = mysqlSslEnabled ? (mysqlSslCA ? { ca: mysqlSslCA } : {}) : undefined;
const pool = mysql.createPool({
  host: mysqlHost,
  port: Number(process.env.MYSQL_PORT || 3306),
  user: process.env.MYSQL_USER,
  password: process.env.MYSQL_PASSWORD,
  database: process.env.MYSQL_DATABASE || 'mega_weekend',
  waitForConnections: true,
  // Suficiente para 15 árbitros simultáneos; puede ajustarse al límite real de MySQL.
  connectionLimit: Number(process.env.MYSQL_CONNECTION_LIMIT || 15),
  queueLimit: 0,
  charset: 'utf8mb4',
  dateStrings: true,
  ssl: mysqlSsl
});
const sessions = new Map();
const subscribers = new Set();
const scoreRequestsInProgress = new Set();
const failedAttempts = new Map();
const organizerEmailChallenges = new Map();
const organizerCodeRequests = new Map();
const DEFAULT_RANKING_CRITERIA = ['performance', 'points', 'sets'];
const VALID_RANKING_CRITERIA = new Set(DEFAULT_RANKING_CRITERIA);
let data = { setupComplete: false, teams: [], matches: [], groups: [], groupConfigs: [], brackets: [], tournamentName: '', tournamentSettings: { branches: [], ageCategories: [], days: [], setsCount: 3, pointsPerSet: [25, 25, 15, 25, 25], pointsPerSetWon: 1, pointsPerSetLost: 0, bracketSettings: { qualifiersPerGroup: 2, rankingCriteria: DEFAULT_RANKING_CRITERIA } } };
const testUsers = { admin: null, referee: null };

async function hashPassword(password, salt = crypto.randomBytes(16)) {
  const key = await scrypt(password, salt, 64);
  return { salt: salt.toString('base64'), hash: key.toString('base64') };
}

async function verifyPassword(password, record) {
  const key = await scrypt(password, Buffer.from(record.salt, 'base64'), 64);
  const expected = Buffer.from(record.hash, 'base64');
  return key.length === expected.length && crypto.timingSafeEqual(key, expected);
}

// Se usa cuando el correo no existe, para que el tiempo de respuesta no revele qué cuentas hay.
const dummyRecord = { salt: crypto.randomBytes(16).toString('base64'), hash: crypto.randomBytes(64).toString('base64') };
const VALID_CATEGORIES = new Set([
  ...['mini', 'infantil', 'menores', 'juvenil', 'mayores'].flatMap(age => ['femenino', 'masculino', 'mixto'].map(branch => `${age}_${branch}`)),
  'femenino', 'masculino', 'mixto'
]);
const VALID_AGE_CATEGORIES = new Set(['mini', 'infantil', 'menores', 'juvenil', 'mayores']);
const VALID_BRANCHES = new Set(['masculino', 'femenino', 'mixto']);

function tournamentCategorySet() {
  const branches = data.tournamentSettings?.branches || [];
  const ages = data.tournamentSettings?.ageCategories || [];
  if (!branches.length || !ages.length) return VALID_CATEGORIES;
  return new Set(ages.flatMap(age => branches.map(branch => `${age}_${branch}`)));
}

function jsonIds(value) {
  try {
    const parsed = Array.isArray(value) ? value : JSON.parse(Buffer.isBuffer(value) ? value.toString('utf8') : String(value || '[]'));
    return Array.isArray(parsed) ? [...new Set(parsed.map(String))] : [];
  } catch (_) { return []; }
}

function parseJSONValue(value, fallback = null) {
  try {
    if (value && typeof value === 'object' && !Buffer.isBuffer(value)) return value;
    return JSON.parse(Buffer.isBuffer(value) ? value.toString('utf8') : String(value || 'null')) ?? fallback;
  } catch (_) { return fallback; }
}

function normalizeRankingCriteria(value) {
  const criteria = Array.isArray(value) ? value.map(String) : [];
  if (criteria.length !== DEFAULT_RANKING_CRITERIA.length
    || new Set(criteria).size !== DEFAULT_RANKING_CRITERIA.length
    || criteria.some(item => !VALID_RANKING_CRITERIA.has(item))) return [...DEFAULT_RANKING_CRITERIA];
  return criteria;
}

function normalizeBracketSettings(value) {
  const parsed = parseJSONValue(value, {}) || {};
  const qualifiersPerGroup = Number(parsed.qualifiersPerGroup || 2);
  return {
    qualifiersPerGroup: Number.isInteger(qualifiersPerGroup) && qualifiersPerGroup >= 1 && qualifiersPerGroup <= 8 ? qualifiersPerGroup : 2,
    rankingCriteria: normalizeRankingCriteria(parsed.rankingCriteria)
  };
}

function parseBracketJSON(value) {
  try {
    const parsed = typeof value === 'object' && !Buffer.isBuffer(value)
      ? value : JSON.parse(Buffer.isBuffer(value) ? value.toString('utf8') : String(value || '{}'));
    return parsed && typeof parsed === 'object' && Array.isArray(parsed.rounds) ? parsed : null;
  } catch (_) { return null; }
}

async function readTournamentData(connection = pool) {
  const [[tournament]] = await connection.execute(
    `SELECT name, setup_complete AS setupComplete, selected_branches AS branches,
            age_categories AS ageCategories, tournament_days AS days, sets_count AS setsCount,
            schedule_mode AS scheduleMode, home_and_away AS homeAndAway, sudden_death AS suddenDeath,
            bracket_settings AS bracketSettings, points_per_set_won AS pointsPerSetWon,
            points_per_set_lost AS pointsPerSetLost,
            points_set_1 AS pointsSet1, points_set_2 AS pointsSet2, points_set_3 AS pointsSet3,
            points_set_4 AS pointsSet4, points_set_5 AS pointsSet5
       FROM tournaments WHERE id = ?`, [TOURNAMENT_ID]
  );
  const tournamentSettings = {
    branches: jsonIds(tournament?.branches), ageCategories: jsonIds(tournament?.ageCategories),
    days: jsonIds(tournament?.days), setsCount: Number(tournament?.setsCount || 3),
    scheduleMode: tournament?.scheduleMode || 'continuous', homeAndAway: Boolean(tournament?.homeAndAway), suddenDeath: Boolean(tournament?.suddenDeath),
    pointsPerSetWon: Number(tournament?.pointsPerSetWon ?? 1), pointsPerSetLost: Number(tournament?.pointsPerSetLost ?? 0),
    pointsPerSet: [Number(tournament?.pointsSet1 || 25), Number(tournament?.pointsSet2 || 25), Number(tournament?.pointsSet3 || 15), Number(tournament?.pointsSet4 || 25), Number(tournament?.pointsSet5 || 25)],
    bracketSettings: normalizeBracketSettings(tournament?.bracketSettings)
  };
  if (!Boolean(tournament?.setupComplete)) {
    return { setupComplete: false, teams: [], matches: [], groups: [], groupConfigs: [], brackets: [], tournamentName: '', tournamentSettings };
  }
  const [teamRows] = await connection.execute(
    'SELECT id, name, category, image_data AS imageData FROM teams WHERE tournament_id = ? ORDER BY category, name, id',
    [TOURNAMENT_ID]
  );
  const [matchRows] = await connection.execute(
    `SELECT m.id, m.team_a_id AS teamA, m.team_b_id AS teamB, m.court,
            ta.category, DATE_FORMAT(m.scheduled_date, '%Y-%m-%d') AS matchDate,
            TIME_FORMAT(m.scheduled_time, '%H:%i') AS matchTime, m.status,
            m.status_override AS statusOverride, m.sudden_death AS suddenDeath, m.is_walkover AS isWalkover,
             m.walkover_winner_team_id AS walkoverWinnerTeamId, m.round, m.duration_minutes AS durationMinutes,
            m.sets_count AS setsCount, m.points_set_1 AS pointsSet1, m.points_set_2 AS pointsSet2,
            m.points_set_3 AS pointsSet3, m.points_set_4 AS pointsSet4, m.points_set_5 AS pointsSet5
       FROM matches m
       JOIN teams ta ON ta.id = m.team_a_id
       JOIN teams tb ON tb.id = m.team_b_id AND tb.category = ta.category
      WHERE m.tournament_id = ?
      ORDER BY m.scheduled_date IS NULL, m.scheduled_date, m.scheduled_time, m.id`,
    [TOURNAMENT_ID]
  );
  const [setRows] = await connection.execute(
    `SELECT ms.match_id AS matchId, ms.points_a AS pointsA, ms.points_b AS pointsB
       FROM match_sets ms JOIN matches m ON m.id = ms.match_id
      WHERE m.tournament_id = ? ORDER BY ms.match_id, ms.set_number`,
    [TOURNAMENT_ID]
  );
  const [undoRows] = await connection.execute(
    `SELECT DISTINCT e.match_id
       FROM score_events e JOIN matches m ON m.id = e.match_id
      WHERE m.tournament_id = ? AND e.event_type IN ('add', 'subtract', 'manual')
        AND NOT EXISTS (SELECT 1 FROM score_events u WHERE u.reversed_event_id = e.id)`,
    [TOURNAMENT_ID]
  );
  const [groupRows] = await connection.execute(
    `SELECT a.category, a.group_name AS groupName, t.id AS teamId, t.name AS teamName,
            t.image_data AS imageData
       FROM tournament_group_assignments a
       JOIN teams t ON t.id = a.team_id AND t.tournament_id = a.tournament_id
      WHERE a.tournament_id = ? AND a.publication_state = 'published'
      ORDER BY a.category, a.group_name, t.name, t.id`,
    [TOURNAMENT_ID]
  );
  const [groupConfigRows] = await connection.execute(
    `SELECT category, tournament_name AS tournamentName, session_name AS sessionName,
            DATE_FORMAT(session_date, '%Y-%m-%d') AS sessionDate, team_ids AS teamIds,
            group_count AS groupCount, sets_count AS setsCount,
            points_set_1 AS pointsSet1, points_set_2 AS pointsSet2, points_set_3 AS pointsSet3,
            points_set_4 AS pointsSet4, points_set_5 AS pointsSet5
       FROM tournament_group_configurations
      WHERE tournament_id = ? AND publication_state = 'published'
      ORDER BY category`,
    [TOURNAMENT_ID]
  );
  const [bracketRows] = await connection.execute(
    'SELECT category, bracket_json AS bracketJson FROM tournament_brackets WHERE tournament_id = ? ORDER BY category',
    [TOURNAMENT_ID]
  );
  if (!tournamentSettings.branches.length) {
    tournamentSettings.branches = [...new Set(teamRows.map(team => String(team.category).split('_').at(-1)).filter(branch => ['femenino', 'masculino', 'mixto'].includes(branch)))];
  }
  if (!tournamentSettings.ageCategories.length) {
    tournamentSettings.ageCategories = [...new Set(teamRows.map(team => String(team.category).split('_')[0]).filter(age => ['mini', 'infantil', 'menores', 'juvenil', 'mayores'].includes(age)))];
  }
  if (!tournamentSettings.days.length) {
    tournamentSettings.days = [...new Set([
      ...matchRows.map(match => match.matchDate).filter(Boolean),
      ...groupConfigRows.map(config => config.sessionDate).filter(Boolean)
    ])].sort();
  }
  const undoAvailable = new Set(undoRows.map(row => String(row.match_id)));
  const setsByMatch = new Map();
  for (const row of setRows) {
    const sets = setsByMatch.get(row.matchId) || [];
    sets.push([Number(row.pointsA), Number(row.pointsB)]);
    setsByMatch.set(row.matchId, sets);
  }
  return {
    setupComplete: true,
    teams: teamRows.map(team => ({ id: String(team.id), name: team.name, category: team.category, imageData: team.imageData || '' })),
    matches: matchRows.map(match => ({
      id: String(match.id), teamA: String(match.teamA), teamB: String(match.teamB),
      category: match.category, court: match.court, date: match.matchDate || '', time: match.matchTime,
      status: match.status, statusOverride: Boolean(match.statusOverride), suddenDeath: Boolean(match.suddenDeath), isWalkover: Boolean(match.isWalkover), walkoverWinnerTeamId: String(match.walkoverWinnerTeamId || ''), round: match.round,
      durationMinutes: Number(match.durationMinutes),
      setsCount: Number(match.setsCount || 3),
      pointsPerSet: [Number(match.pointsSet1), Number(match.pointsSet2), Number(match.pointsSet3), Number(match.pointsSet4 || 25), Number(match.pointsSet5 || 25)],
      sets: setsByMatch.get(match.id) || [], undoAvailable: undoAvailable.has(String(match.id))
    })),
    groups: groupRows.reduce((groups, row) => {
      const key = `${row.category}\u0000${row.groupName}`;
      let group = groups.find(item => item.key === key);
      if (!group) { group = { key, category: row.category, name: row.groupName, teams: [] }; groups.push(group); }
      group.teams.push({ id: String(row.teamId), name: row.teamName, imageData: row.imageData || '' });
      return groups;
    }, []).map(({ key, ...group }) => group),
    groupConfigs: groupConfigRows.map(config => ({
      category: config.category,
      tournamentName: config.tournamentName || tournament?.name || 'TorneoEnVivo',
      sessionName: config.sessionName || '', sessionDate: config.sessionDate || '',
      teamIds: jsonIds(config.teamIds),
      groupCount: Number(config.groupCount), setsCount: Number(config.setsCount),
      pointsPerSet: [config.pointsSet1, config.pointsSet2, config.pointsSet3, config.pointsSet4, config.pointsSet5].map(Number)
    })),
    brackets: bracketRows.map(row => parseBracketJSON(row.bracketJson)).filter(Boolean),
    tournamentName: tournament?.name || 'TorneoEnVivo', tournamentSettings
  };
}

function compareRatioDescending(aWon, aLost, bWon, bLost) {
  const aValue = aLost === 0 ? (aWon > 0 ? Infinity : 0) : aWon / aLost;
  const bValue = bLost === 0 ? (bWon > 0 ? Infinity : 0) : bWon / bLost;
  if (aValue === bValue) return 0;
  return aValue > bValue ? -1 : 1;
}

function compareRankingRows(a, b, criteria = DEFAULT_RANKING_CRITERIA) {
  for (const criterion of normalizeRankingCriteria(criteria)) {
    let result = 0;
    if (criterion === 'performance') {
      const aValue = a.played ? a.points / a.played : 0;
      const bValue = b.played ? b.points / b.played : 0;
      result = bValue - aValue;
    } else if (criterion === 'sets') {
      result = compareRatioDescending(a.setsWon, a.setsLost, b.setsWon, b.setsLost);
    } else if (criterion === 'points') {
      result = compareRatioDescending(a.ralliesWon, a.ralliesLost, b.ralliesWon, b.ralliesLost);
    }
    if (result) return result;
  }
  return String(a.name || '').localeCompare(String(b.name || ''), 'es');
}

function groupTable(group, criteria = DEFAULT_RANKING_CRITERIA) {
  const ids = new Set(group.teams.map(team => String(team.id)));
  const rows = new Map(group.teams.map(team => [String(team.id), { ...team, played: 0, wins: 0, losses: 0, points: 0, setsWon: 0, setsLost: 0, ralliesWon: 0, ralliesLost: 0 }]));
  const pointsPerSetWon = Number(data.tournamentSettings?.pointsPerSetWon ?? 1);
  const pointsPerSetLost = Number(data.tournamentSettings?.pointsPerSetLost ?? 0);
  const matches = data.matches.filter(item => item.round === 'group' && item.category === group.category
    && item.status === 'final' && ids.has(String(item.teamA)) && ids.has(String(item.teamB))
    && (item.isWalkover ? Boolean(item.walkoverWinnerTeamId) : item.sets?.length));
  for (const match of matches) {
    const a = rows.get(String(match.teamA)), b = rows.get(String(match.teamB));
    if (!a || !b) continue;
    a.played++; b.played++;
    if (match.isWalkover) {
      const winnerId = String(match.walkoverWinnerTeamId);
      const winner = winnerId === String(match.teamA) ? a : winnerId === String(match.teamB) ? b : null;
      if (!winner) continue;
      const loser = winner === a ? b : a;
      const requiredSets = Math.floor(Number(match.setsCount || 3) / 2) + 1;
      winner.wins++; loser.losses++;
      winner.points += requiredSets * pointsPerSetWon + (requiredSets - 1) * pointsPerSetLost;
      continue;
    }
    const wonA = match.sets.filter(set => Number(set[0]) > Number(set[1])).length;
    const wonB = match.sets.filter(set => Number(set[1]) > Number(set[0])).length;
    if (wonA === wonB) continue;
    const ralliesA = match.sets.reduce((sum, set) => sum + Number(set[0]), 0);
    const ralliesB = match.sets.reduce((sum, set) => sum + Number(set[1]), 0);
    a.setsWon += wonA; a.setsLost += wonB; b.setsWon += wonB; b.setsLost += wonA;
    a.ralliesWon += ralliesA; a.ralliesLost += ralliesB; b.ralliesWon += ralliesB; b.ralliesLost += ralliesA;
    a.points += wonA * pointsPerSetWon + wonB * pointsPerSetLost;
    b.points += wonB * pointsPerSetWon + wonA * pointsPerSetLost;
    if (wonA > wonB) { a.wins++; b.losses++; }
    else { b.wins++; a.losses++; }
  }
  return [...rows.values()].sort((a, b) => compareRankingRows(a, b, criteria));
}

function compareAcrossGroups(a, b, criteria = DEFAULT_RANKING_CRITERIA) {
  return compareRankingRows(a, b, criteria)
    || String(a.groupName || '').localeCompare(String(b.groupName || ''), 'es');
}

function bracketSeedOrder(size) {
  let order = [1, 2];
  while (order.length < size) {
    const nextSize = order.length * 2;
    order = order.flatMap(seed => [seed, nextSize + 1 - seed]);
  }
  return order;
}

function bracketRoundKey(size) {
  return ({ 2: 'final', 4: 'semifinal', 8: 'quarterfinal', 16: 'round_of_16', 32: 'round_of_32' })[size] || 'quarterfinal';
}

function bracketRoundLabel(key) {
  return ({ play_in: 'Ronda preliminar', quarterfinal: 'Cuartos de final', semifinal: 'Semifinal', final: 'Final', round_of_16: 'Octavos de final', round_of_32: 'Dieciseisavos de final' })[key] || 'Ronda';
}

function groupStageIsComplete(category, groups) {
  const hasWinnerResult = match => {
    if (match.status !== 'final') return false;
    if (match.isWalkover) return [String(match.teamA), String(match.teamB)].includes(String(match.walkoverWinnerTeamId || ''));
    if (!Array.isArray(match.sets) || !match.sets.length) return false;
    const winsA = match.sets.filter(set => Number(set[0]) > Number(set[1])).length;
    const winsB = match.sets.filter(set => Number(set[1]) > Number(set[0])).length;
    return winsA !== winsB;
  };
  for (const group of groups) {
    if (group.teams.length < 2) return false;
    const ids = group.teams.map(team => String(team.id));
    for (let left = 0; left < ids.length; left++) {
      for (let right = left + 1; right < ids.length; right++) {
        const complete = data.matches.some(item => item.round === 'group' && item.category === category && hasWinnerResult(item)
          && ((String(item.teamA) === ids[left] && String(item.teamB) === ids[right]) || (String(item.teamA) === ids[right] && String(item.teamB) === ids[left])));
        if (!complete) return false;
      }
    }
  }
  return true;
}

function bracketParticipants(category, qualifiersPerGroup, rankingCriteria = DEFAULT_RANKING_CRITERIA) {
  const groups = data.groups.filter(group => group.category === category);
  if (!groups.length) return { error: 'Publica primero los grupos de esta categoría.' };
  if (!groupStageIsComplete(category, groups)) return { error: 'Cada partido de grupos debe estar finalizado con sets y ganador registrados antes de crear las llaves.' };
  const criteria = normalizeRankingCriteria(rankingCriteria);
  const ranked = groups.map(group => ({ group, table: groupTable(group, criteria) }));
  const qualified = [];
  for (let place = 0; place < qualifiersPerGroup; place++) {
    const atPlace = ranked.map(({ group, table }) => {
      const row = table[place];
      return row ? { ...row, groupName: group.name, groupPlace: place + 1 } : null;
    }).filter(Boolean).sort((a, b) => compareAcrossGroups(a, b, criteria));
    qualified.push(...atPlace);
  }
  return { qualified };
}

function buildBracket(category, qualifiers, settings) {
  const count = qualifiers.length;
  let base = 1;
  while (base * 2 <= count) base *= 2;
  const extra = count - base;
  const rounds = [];
  const nodes = new Map();
  const makeNode = (round, order, id, teamA = null, teamB = null) => {
    const node = { id, round, order, roundIndex: rounds.length, teamA, teamB, matchId: null, winnerTeamId: null, nextMatchId: null, nextSlot: null };
    nodes.set(id, node);
    return node;
  };
  if (extra > 0) {
    const key = base === 4 ? 'quarterfinal' : base === 2 ? 'semifinal' : 'play_in';
    const prelim = { key, label: bracketRoundLabel(key), matches: [] };
    rounds.push(prelim);
    for (let index = 0; index < extra; index++) {
      const targetSeed = base - index;
      const lowerSeed = count - index;
      const node = makeNode(key, index + 1, `pre-${index + 1}`, qualifiers[targetSeed - 1].teamId, qualifiers[lowerSeed - 1].teamId);
      node.nextSeed = targetSeed;
      prelim.matches.push(node);
    }
  }
  const firstKey = bracketRoundKey(base);
  const mainRound = { key: firstKey, label: bracketRoundLabel(firstKey), matches: [] };
  rounds.push(mainRound);
  const seedTeams = new Map();
  const incoming = new Map();
  for (let seed = 1; seed <= base; seed++) {
    if (seed <= base - extra) seedTeams.set(seed, qualifiers[seed - 1].teamId);
    else incoming.set(seed, `pre-${base - seed + 1}`);
  }
  const seedOrder = bracketSeedOrder(base);
  for (let index = 0; index < seedOrder.length; index += 2) {
    const matchIndex = index / 2 + 1;
    const id = `r1-${matchIndex}`;
    const node = makeNode(firstKey, matchIndex, id, seedTeams.get(seedOrder[index]) || null, seedTeams.get(seedOrder[index + 1]) || null);
    node.seedA = seedOrder[index]; node.seedB = seedOrder[index + 1];
    node.sourceA = incoming.get(seedOrder[index]) || null;
    node.sourceB = incoming.get(seedOrder[index + 1]) || null;
    mainRound.matches.push(node);
    for (const side of ['A', 'B']) {
      const source = node[`source${side}`];
      if (source) { const parent = nodes.get(source); parent.nextMatchId = node.id; parent.nextSlot = side; }
    }
  }
  let previous = mainRound;
  while (previous.matches.length > 1) {
    const key = bracketRoundKey(previous.matches.length);
    const round = { key, label: bracketRoundLabel(key), matches: [] };
    rounds.push(round);
    for (let index = 0; index < previous.matches.length; index += 2) {
      const node = makeNode(key, index / 2 + 1, `r${rounds.length}-m${index / 2 + 1}`);
      round.matches.push(node);
      for (const [side, child] of [['A', previous.matches[index]], ['B', previous.matches[index + 1]]]) {
        child.nextMatchId = node.id; child.nextSlot = side;
      }
    }
    previous = round;
  }
  return {
    category, generatedAt: new Date().toISOString(), qualifiersPerGroup: settings.qualifiersPerGroup,
    rankingCriteria: normalizeRankingCriteria(settings.rankingCriteria),
    qualified: qualifiers.map((team, index) => ({ seed: index + 1, teamId: team.teamId, teamName: team.name, groupName: team.groupName, groupPlace: team.groupPlace, pointsPerMatch: team.played ? Number((team.points / team.played).toFixed(3)) : 0 })),
    schedule: settings, rounds
  };
}

function addMinutesToTime(time, minutes) {
  const [hours, mins] = String(time || '09:00').split(':').map(Number);
  const total = (hours * 60 + mins + minutes) % (24 * 60);
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
}

async function syncBracketMatches(connection, bracket) {
  const duration = Number(bracket.schedule.durationMinutes || 120);
  let previousMatches = 0;
  for (let roundIndex = 0; roundIndex < bracket.rounds.length; roundIndex++) {
    const round = bracket.rounds[roundIndex];
    for (const node of round.matches) {
      if (!node.teamA || !node.teamB || node.teamA === node.teamB) continue;
      const matchId = `br-${bracket.category}-${node.id}`;
      const time = addMinutesToTime(bracket.schedule.time, (previousMatches + node.order - 1) * duration);
      const format = bracket.schedule;
      await connection.execute(
        `INSERT INTO matches (id, tournament_id, team_a_id, team_b_id, court, scheduled_date, scheduled_time,
           status, status_override, round, duration_minutes, sets_count, points_set_1, points_set_2, points_set_3, points_set_4, points_set_5)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'scheduled', FALSE, ?, ?, ?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE team_a_id = IF(status = 'scheduled', VALUES(team_a_id), team_a_id),
           team_b_id = IF(status = 'scheduled', VALUES(team_b_id), team_b_id)`,
        [matchId, TOURNAMENT_ID, node.teamA, node.teamB, format.court, format.date || null, `${time}:00`, node.round,
          duration, format.setsCount, ...[25, 25, 15, 25, 25].map((fallback, index) => Number(format.pointsPerSet?.[index] || fallback))]
      );
      node.matchId = matchId;
    }
    previousMatches += round.matches.filter(node => !node.bye).length;
  }
}

async function saveBracketDocument(connection, bracket) {
  await connection.execute(
    `INSERT INTO tournament_brackets (tournament_id, category, bracket_json) VALUES (?, ?, ?)
     ON DUPLICATE KEY UPDATE bracket_json = VALUES(bracket_json)`,
    [TOURNAMENT_ID, bracket.category, JSON.stringify(bracket)]
  );
}

async function advanceBracketMatch(matchId) {
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const [bracketRows] = await connection.execute('SELECT category, bracket_json AS bracketJson FROM tournament_brackets WHERE tournament_id = ? FOR UPDATE', [TOURNAMENT_ID]);
    let changed = false;
    for (const row of bracketRows) {
      const bracket = parseBracketJSON(row.bracketJson);
      if (!bracket) continue;
      const node = bracket.rounds.flatMap(round => round.matches).find(item => item.matchId === String(matchId));
      if (!node) continue;
      const [matches] = await connection.execute('SELECT status, team_a_id AS teamA, team_b_id AS teamB, is_walkover AS isWalkover, walkover_winner_team_id AS walkoverWinnerTeamId FROM matches WHERE id = ? AND tournament_id = ?', [matchId, TOURNAMENT_ID]);
      if (matches[0]?.status !== 'final') continue;
      let winnerTeamId = '';
      if (matches[0].isWalkover) winnerTeamId = String(matches[0].walkoverWinnerTeamId || '');
      else {
        const [setRows] = await connection.execute('SELECT points_a, points_b FROM match_sets WHERE match_id = ? ORDER BY set_number', [matchId]);
        const wonA = setRows.filter(set => Number(set.points_a) > Number(set.points_b)).length;
        const wonB = setRows.filter(set => Number(set.points_b) > Number(set.points_a)).length;
        if (wonA !== wonB) winnerTeamId = String(wonA > wonB ? matches[0].teamA : matches[0].teamB);
      }
      if (!winnerTeamId || ![String(matches[0].teamA), String(matches[0].teamB)].includes(winnerTeamId)) continue;
      if (node.winnerTeamId === winnerTeamId) continue;
      node.winnerTeamId = winnerTeamId;
      if (node.nextMatchId) {
        const next = bracket.rounds.flatMap(round => round.matches).find(item => item.id === node.nextMatchId);
        if (next) next[`team${node.nextSlot}`] = node.winnerTeamId;
      }
      await syncBracketMatches(connection, bracket);
      await saveBracketDocument(connection, bracket);
      changed = true;
    }
    await connection.commit();
    if (changed) data = await readTournamentData();
    return changed;
  } catch (error) { await connection.rollback(); throw error; }
  finally { connection.release(); }
}

function bogotaLocalMinute() {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'America/Bogota', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
  }).formatToParts(new Date());
  const part = type => parts.find(item => item.type === type)?.value || '';
  return `${part('year')}-${part('month')}-${part('day')} ${part('hour')}:${part('minute')}`;
}

async function refreshAutomaticMatchStatuses({ publishChanges = true, notifyFinished = true } = {}) {
  if (!data.setupComplete) return false;
  const nowInBogota = bogotaLocalMinute();
  const scheduledState = `CASE
    WHEN CONCAT(DATE_FORMAT(scheduled_date, '%Y-%m-%d'), ' ', TIME_FORMAT(scheduled_time, '%H:%i')) > ? THEN 'scheduled'
    WHEN DATE_ADD(TIMESTAMP(scheduled_date, scheduled_time), INTERVAL duration_minutes MINUTE) > ? THEN 'live'
    ELSE 'final' END`;
  let newlyFinishedIds = [];
  if (notifyFinished) {
    const [finishedRows] = await pool.execute(
      `SELECT id FROM matches WHERE tournament_id = ? AND scheduled_date IS NOT NULL
        AND status <> 'final' AND status_override = FALSE AND (${scheduledState}) = 'final'`,
      [TOURNAMENT_ID, nowInBogota, nowInBogota]
    );
    newlyFinishedIds = finishedRows.map(row => String(row.id));
  }
  const [result] = await pool.execute(
    `UPDATE matches SET status = ${scheduledState}
      WHERE tournament_id = ? AND scheduled_date IS NOT NULL AND status_override = FALSE AND status <> ${scheduledState}`,
    [nowInBogota, nowInBogota, TOURNAMENT_ID, nowInBogota, nowInBogota]
  );
  if (!result.affectedRows) return false;
  for (const matchId of newlyFinishedIds) {
    try { await advanceBracketMatch(matchId); }
    catch (error) { console.error(`No se pudo avanzar el ganador de la llave ${matchId}: ${error.message}`); }
  }
  data = await readTournamentData();
  if (publishChanges) publish();
  for (const matchId of newlyFinishedIds) setImmediate(() => notifyOrganizerMatchFinished(matchId).catch(error => console.error(`No se pudo preparar el aviso del partido ${matchId}: ${error.message}`)));
  return true;
}

async function refreshAutomaticMatchStatus(matchId) {
  if (!data.setupComplete) return false;
  const nowInBogota = bogotaLocalMinute();
  const scheduledState = `CASE
    WHEN CONCAT(DATE_FORMAT(scheduled_date, '%Y-%m-%d'), ' ', TIME_FORMAT(scheduled_time, '%H:%i')) > ? THEN 'scheduled'
    WHEN DATE_ADD(TIMESTAMP(scheduled_date, scheduled_time), INTERVAL duration_minutes MINUTE) > ? THEN 'live'
    ELSE 'final' END`;
  const [finishedRows] = await pool.execute(
    `SELECT id FROM matches WHERE id = ? AND tournament_id = ? AND scheduled_date IS NOT NULL
       AND status <> 'final' AND status_override = FALSE AND (${scheduledState}) = 'final'`,
    [matchId, TOURNAMENT_ID, nowInBogota, nowInBogota]
  );
  const [result] = await pool.execute(
    `UPDATE matches SET status = ${scheduledState}
      WHERE id = ? AND tournament_id = ? AND scheduled_date IS NOT NULL
        AND status_override = FALSE AND status <> ${scheduledState}`,
    [nowInBogota, nowInBogota, matchId, TOURNAMENT_ID, nowInBogota, nowInBogota]
  );
  if (!result.affectedRows) return false;
  for (const row of finishedRows) {
    try { await advanceBracketMatch(row.id); }
    catch (error) { console.error(`No se pudo avanzar el ganador de la llave ${row.id}: ${error.message}`); }
  }
  data = await readTournamentData();
  publish();
  for (const row of finishedRows) setImmediate(() => notifyOrganizerMatchFinished(row.id).catch(error => console.error(`No se pudo preparar el aviso del partido ${row.id}: ${error.message}`)));
  return true;
}

async function writeTournamentData(next) {
  const previouslyFinal = new Set(data.matches.filter(match => match.status === 'final').map(match => String(match.id)));
  const newlyFinalizedIds = next.matches.filter(match => match.status === 'final' && !previouslyFinal.has(String(match.id))).map(match => String(match.id));
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    for (const team of next.teams) {
      await connection.execute(
        `INSERT INTO teams (id, tournament_id, name, category, image_data) VALUES (?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE tournament_id = VALUES(tournament_id), name = VALUES(name),
           category = VALUES(category), image_data = VALUES(image_data)`,
        [team.id, TOURNAMENT_ID, team.name.trim(), team.category, team.imageData || null]
      );
      await connection.execute(
        'UPDATE tournament_group_assignments SET category = ? WHERE tournament_id = ? AND team_id = ?',
        [team.category, TOURNAMENT_ID, team.id]
      );
    }
    for (const match of next.matches) {
      const points = [25, 25, 15, 25, 25].map((fallback, index) => Number(match.pointsPerSet?.[index] ?? fallback));
      await connection.execute(
        `INSERT INTO matches (id, tournament_id, team_a_id, team_b_id, court, scheduled_date, scheduled_time,
           status, status_override, sudden_death, is_walkover, round, duration_minutes, sets_count, points_set_1, points_set_2, points_set_3,
           points_set_4, points_set_5)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE team_a_id = VALUES(team_a_id), team_b_id = VALUES(team_b_id),
           court = VALUES(court), scheduled_date = VALUES(scheduled_date), scheduled_time = VALUES(scheduled_time),
           status = VALUES(status), status_override = VALUES(status_override), sudden_death = VALUES(sudden_death), is_walkover = VALUES(is_walkover), round = VALUES(round),
           duration_minutes = VALUES(duration_minutes), sets_count = VALUES(sets_count),
           points_set_1 = VALUES(points_set_1), points_set_2 = VALUES(points_set_2), points_set_3 = VALUES(points_set_3),
           points_set_4 = VALUES(points_set_4), points_set_5 = VALUES(points_set_5)`,
        [match.id, TOURNAMENT_ID, match.teamA, match.teamB, match.court.trim(), match.date || null,
          `${match.time}:00`, match.status, Boolean(match.statusOverride), Boolean(match.suddenDeath), Boolean(match.isWalkover), match.round || 'group',
          Number(match.durationMinutes || 120), Number(match.setsCount || 3), ...points]
      );
    }
    if (next.matches.length) {
      const placeholders = next.matches.map(() => '?').join(', ');
      await connection.execute(
        `DELETE FROM matches WHERE tournament_id = ? AND id NOT IN (${placeholders})`,
        [TOURNAMENT_ID, ...next.matches.map(match => match.id)]
      );
    } else {
      await connection.execute('DELETE FROM matches WHERE tournament_id = ?', [TOURNAMENT_ID]);
    }
    if (next.teams.length) {
      const placeholders = next.teams.map(() => '?').join(', ');
      await connection.execute(
        `DELETE FROM teams WHERE tournament_id = ? AND id NOT IN (${placeholders})`,
        [TOURNAMENT_ID, ...next.teams.map(team => team.id)]
      );
    } else {
      await connection.execute('DELETE FROM teams WHERE tournament_id = ?', [TOURNAMENT_ID]);
    }
    await connection.commit();
    await refreshAutomaticMatchStatuses({ publishChanges: false });
    for (const matchId of newlyFinalizedIds) {
      try { await advanceBracketMatch(matchId); }
      catch (error) { console.error(`No se pudo avanzar el ganador de la llave ${matchId}: ${error.message}`); }
    }
    data = await readTournamentData();
    publish();
    for (const matchId of newlyFinalizedIds) setImmediate(() => notifyOrganizerMatchFinished(matchId).catch(error => console.error(`No se pudo preparar el aviso del partido ${matchId}: ${error.message}`)));
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

function sendJSON(response, status, body, headers = {}) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
  response.end(JSON.stringify(body));
}

async function readJSON(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 16 * 1024 * 1024) throw Object.assign(new Error('El envío de datos supera el límite permitido.'), { statusCode: 413 });
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); }
  catch (_) { throw Object.assign(new Error('Request body must be valid JSON.'), { statusCode: 400 }); }
}

function sessionToken(request) {
  const cookie = request.headers.cookie || '';
  return cookie.split(';').map(part => part.trim()).find(part => part.startsWith(`${SESSION_COOKIE}=`))?.slice(SESSION_COOKIE.length + 1);
}

function requestSession(request) {
  const token = sessionToken(request);
  if (!token) return null;
  const session = sessions.get(token);
  if (!session || session.expiresAt < Date.now()) { sessions.delete(token); return null; }
  session.expiresAt = Date.now() + SESSION_TTL_MS;
  return session;
}

function requireRole(request, roles) {
  const session = requestSession(request);
  return session && roles.includes(session.role) ? session.role : null;
}

// Compara sin filtrar la longitud ni el contenido por tiempo de respuesta.
function constantTimeEqual(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string') return false;
  const left = crypto.createHash('sha256').update(provided).digest();
  const right = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(left, right);
}

function startSession(role, name, secureCookie, userId) {
  const token = crypto.randomBytes(32).toString('base64url');
  sessions.set(token, { role, name, userId, expiresAt: Date.now() + SESSION_TTL_MS });
  return `${SESSION_COOKIE}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=28800${secureCookie}`;
}

async function ensureOrganizerAccount() {
  const [rows] = await pool.execute("SELECT id FROM users WHERE role = 'organizer' ORDER BY id LIMIT 1");
  let organizerId = rows[0]?.id;
  if (!organizerId) {
    const username = (process.env.ORGANIZER_USER || (LOCAL_TEST_MODE ? `organizador_pruebas_${TOURNAMENT_ID}` : 'organizador')).trim();
    const password = process.env.ORGANIZER_PASSWORD || process.env.ADMIN_PASSWORD || (LOCAL_TEST_MODE ? crypto.randomBytes(32).toString('hex') : '');
    if (username.length < 3 || username.length > 64 || password.length < 8 || password.length > 128) {
      console.warn('No existe cuenta de organizador. Define ORGANIZER_USER y ORGANIZER_PASSWORD (clave de 8 a 128 caracteres) en el primer inicio.');
      return;
    }
    const credentials = await hashPassword(password);
    const [result] = await pool.execute(
      `INSERT INTO users (role, username, display_name, password_algorithm, password_salt, password_hash)
       VALUES ('organizer', ?, 'Organizador', 'scrypt', ?, ?)`,
      [username, credentials.salt, credentials.hash]
    );
    organizerId = result.insertId;
    console.log(`Cuenta inicial de organizador creada: ${username}`);
  }
  testUsers.admin = { id: Number(organizerId), name: 'Organizador de pruebas' };
  await pool.execute(
    'UPDATE tournaments SET owner_user_id = COALESCE(owner_user_id, ?) WHERE id = ?',
    [organizerId, TOURNAMENT_ID]
  );
}

async function ensureTestReferee() {
  const [active] = await pool.execute("SELECT id, display_name AS name FROM users WHERE role = 'referee' AND is_active = TRUE ORDER BY id LIMIT 1");
  if (active[0]) {
    testUsers.referee = { id: Number(active[0].id), name: active[0].name || 'Árbitro de pruebas' };
    return;
  }
  const email = `arbitro-pruebas-${TOURNAMENT_ID}@local.test`;
  const [existing] = await pool.execute("SELECT id FROM users WHERE role = 'referee' AND email = ? LIMIT 1", [email]);
  if (existing[0]) {
    await pool.execute('UPDATE users SET is_active = TRUE WHERE id = ?', [existing[0].id]);
    testUsers.referee = { id: Number(existing[0].id), name: 'Árbitro de pruebas' };
    return;
  }
  const credentials = await hashPassword(crypto.randomBytes(32).toString('hex'));
  const [result] = await pool.execute(
    `INSERT INTO users (role, email, display_name, password_algorithm, password_salt, password_hash)
     VALUES ('referee', ?, 'Árbitro de pruebas', 'scrypt', ?, ?)`,
    [email, credentials.salt, credentials.hash]
  );
  testUsers.referee = { id: Number(result.insertId), name: 'Árbitro de pruebas' };
}

async function initializeDatabase() {
  if (!process.env.MYSQL_USER || typeof process.env.MYSQL_PASSWORD === 'undefined') {
    throw new Error('Define MYSQL_USER y MYSQL_PASSWORD antes de iniciar el servidor.');
  }
  if (!Number.isInteger(TOURNAMENT_ID) || TOURNAMENT_ID < 1) throw new Error('TOURNAMENT_ID debe ser un entero positivo.');
  await pool.query('SELECT 1');
  const [tournaments] = await pool.execute('SELECT id FROM tournaments WHERE id = ?', [TOURNAMENT_ID]);
  if (!tournaments.length) throw new Error(`No existe el torneo ${TOURNAMENT_ID}. Ejecuta schema.mysql.sql primero.`);
  await ensureOrganizerAccount();
  if (LOCAL_TEST_MODE) await ensureTestReferee();
  data = await readTournamentData();
}

function clientAddress(request) {
  if (process.env.TRUST_PROXY === '1') {
    const forwarded = String(request.headers['x-forwarded-for'] || '').split(',')[0].trim();
    if (forwarded) return forwarded;
  }
  return request.socket.remoteAddress || 'unknown';
}

// Limita los intentos fallidos por dirección + cuenta para frenar la adivinación de claves.
function attemptKey(request, scope, identifier) {
  return `${scope}|${clientAddress(request)}|${String(identifier || '').toLowerCase().slice(0, 120)}`;
}
function isBlocked(key) {
  const entry = failedAttempts.get(key);
  if (!entry) return false;
  if (entry.resetAt < Date.now()) { failedAttempts.delete(key); return false; }
  return entry.count >= LOGIN_MAX_FAILURES;
}
function registerFailure(key) {
  const entry = failedAttempts.get(key);
  if (!entry || entry.resetAt < Date.now()) failedAttempts.set(key, { count: 1, resetAt: Date.now() + LOGIN_WINDOW_MS });
  else entry.count++;
}
setInterval(() => {
  const now = Date.now();
  for (const [key, entry] of failedAttempts) if (entry.resetAt < now) failedAttempts.delete(key);
  for (const [token, session] of sessions) if (session.expiresAt < now) sessions.delete(token);
  for (const [userId, challenge] of organizerEmailChallenges) if (challenge.expiresAt < now) organizerEmailChallenges.delete(userId);
  for (const [key, requestedAt] of organizerCodeRequests) if (requestedAt + 10 * 60 * 1000 < now) organizerCodeRequests.delete(key);
}, 10 * 60 * 1000).unref();

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function emailProviderReady() {
  return Boolean(process.env.RESEND_API_KEY && process.env.EMAIL_FROM);
}

async function sendEmail({ to, subject, text }) {
  if (!emailProviderReady()) {
    throw Object.assign(new Error('Configura RESEND_API_KEY y EMAIL_FROM para activar los correos.'), { statusCode: 503 });
  }
  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: process.env.EMAIL_FROM, to: [to], subject, text })
  });
  if (!response.ok) throw Object.assign(new Error('El servicio de correo no pudo enviar el mensaje.'), { statusCode: 503 });
}

function maskEmail(email) {
  const [name, domain] = String(email || '').split('@');
  return name && domain ? `${name.slice(0, 1)}${'*'.repeat(Math.max(2, Math.min(name.length - 1, 8)))}@${domain}` : '';
}

function newEmailCode() {
  return String(crypto.randomInt(0, 1000000)).padStart(6, '0');
}

function hashEmailCode(code) {
  return crypto.createHash('sha256').update(String(code)).digest('hex');
}

async function emailOrganizerCode(challenge, destination, purpose) {
  const code = newEmailCode();
  await sendEmail({
    to: destination,
    subject: 'Confirma un cambio de seguridad en TorneoEnVivo',
    text: `Código de confirmación: ${code}\n\n${purpose}\n\nEl código vence en 10 minutos. Si no solicitaste este cambio, ignora este mensaje.`
  });
  challenge.codeHash = hashEmailCode(code);
  challenge.expiresAt = Date.now() + 10 * 60 * 1000;
  challenge.attempts = 0;
}

async function notifyOrganizerMatchFinished(matchId) {
  if (!emailProviderReady()) return;
  const [[organizer]] = await pool.execute(
    `SELECT id, email FROM users WHERE role = 'organizer' AND is_active = TRUE ORDER BY id LIMIT 1`
  );
  if (!organizer?.email) return;
  const [claimed] = await pool.execute(
    `UPDATE matches SET finished_notified_at = CURRENT_TIMESTAMP
      WHERE id = ? AND status = 'final' AND finished_notified_at IS NULL`, [matchId]
  );
  if (!claimed.affectedRows) return;
  try {
    const [[match]] = await pool.execute(
      `SELECT m.id, m.category, m.round, m.court, ta.name AS teamA, tb.name AS teamB
         FROM matches m JOIN teams ta ON ta.id = m.team_a_id JOIN teams tb ON tb.id = m.team_b_id
        WHERE m.id = ? AND m.tournament_id = ?`, [matchId, TOURNAMENT_ID]
    );
    if (!match) return;
    const [sets] = await pool.execute(
      'SELECT points_a AS pointsA, points_b AS pointsB FROM match_sets WHERE match_id = ? ORDER BY set_number', [matchId]
    );
    const winsA = sets.filter(set => Number(set.pointsA) > Number(set.pointsB)).length;
    const winsB = sets.filter(set => Number(set.pointsB) > Number(set.pointsA)).length;
    const setResult = sets.map(set => `${set.pointsA}-${set.pointsB}`).join(', ') || 'Sin parciales registrados';
    await sendEmail({
      to: organizer.email,
      subject: `Partido finalizado: ${match.teamA} vs ${match.teamB}`,
      text: `El partido terminó.\n\n${match.teamA} ${winsA} - ${winsB} ${match.teamB}\nSets: ${setResult}\nCategoría: ${match.category}\nEtapa: ${match.round}\nCancha: ${match.court}\n\nTorneoEnVivo`
    });
  } catch (error) {
    await pool.execute('UPDATE matches SET finished_notified_at = NULL WHERE id = ?', [matchId]).catch(() => {});
    console.error(`No se pudo enviar el aviso de partido ${matchId}: ${error.message}`);
  }
}

function validateData(candidate) {
  if (!data.setupComplete) return 'Primero crea el torneo desde el panel del organizador.';
  if (!candidate || !Array.isArray(candidate.teams) || !Array.isArray(candidate.matches)) return 'Faltan equipos o partidos.';
  if (candidate.teams.length > 100 || candidate.matches.length > 500) return 'Se superó el límite de registros.';
  const ids = new Set();
  const categoriesByTeam = new Map();
  const imagePattern = /^data:image\/(?:webp|png|jpeg);base64,[A-Za-z0-9+/]+={0,2}$/;
  for (const team of candidate.teams) {
    if (!team || typeof team.id !== 'string' || !/^[\w-]{1,80}$/.test(team.id) || ids.has(team.id)) return 'Hay un equipo con identificador inválido.';
    if (typeof team.name !== 'string' || !team.name.trim() || team.name.trim().length > 40) return 'Cada equipo debe tener un nombre de hasta 40 caracteres.';
    if (!tournamentCategorySet().has(team.category)) return 'Selecciona una categoría y rama configuradas para este torneo.';
    if (team.imageData && (typeof team.imageData !== 'string' || team.imageData.length > 125000 || !imagePattern.test(team.imageData))) return 'La imagen de un equipo no es válida o supera el tamaño permitido.';
    ids.add(team.id);
    categoriesByTeam.set(team.id, team.category);
  }
  const matchIds = new Set();
  for (const match of candidate.matches) {
    if (!match || typeof match.id !== 'string' || !/^[\w-]{1,80}$/.test(match.id) || matchIds.has(match.id)) return 'Hay un partido con identificador inválido.';
    if (!ids.has(match.teamA) || !ids.has(match.teamB) || match.teamA === match.teamB) return 'Cada partido debe enfrentar a dos equipos distintos.';
    if (categoriesByTeam.get(match.teamA) !== categoriesByTeam.get(match.teamB)) return 'Un partido debe enfrentar equipos de la misma categoría.';
    if (typeof match.court !== 'string' || !match.court.trim() || match.court.trim().length > 45) return 'Cada partido debe tener una cancha válida.';
    if (typeof match.time !== 'string' || !/^\d{2}:\d{2}$/.test(match.time)) return 'Cada partido debe tener una hora válida.';
    if (match.date && (typeof match.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(match.date))) return 'La fecha de un partido no es válida.';
    if (!['live', 'scheduled', 'final'].includes(match.status)) return 'El estado de un partido no es válido.';
    if (match.statusOverride !== undefined && typeof match.statusOverride !== 'boolean') return 'El modo de estado de un partido no es válido.';
    if (!['group', 'play_in', 'round_of_32', 'round_of_16', 'quarterfinal', 'semifinal', 'third_place', 'final'].includes(match.round || 'group')) return 'La etapa de un partido no es válida.';
    if (match.isWalkover && ![String(match.teamA), String(match.teamB)].includes(String(match.walkoverWinnerTeamId || ''))) return 'Un partido marcado W debe identificar al equipo ganador.';
    if (match.durationMinutes !== undefined && (!Number.isInteger(Number(match.durationMinutes)) || Number(match.durationMinutes) < 15 || Number(match.durationMinutes) > 600)) return 'La duración automática debe estar entre 15 y 600 minutos.';
    const tournamentDays = data.tournamentSettings?.days || [];
    if (!tournamentDays.includes(match.date)) return 'La fecha del partido debe ser uno de los días configurados para el torneo.';
    const setsCount = Number(match.setsCount || 3);
    if (![1, 3, 5].includes(setsCount)) return 'El formato debe ser de 1, 3 o 5 sets.';
    if (match.pointsPerSet !== undefined && (!Array.isArray(match.pointsPerSet) || match.pointsPerSet.length < setsCount || match.pointsPerSet.length > 5 || match.pointsPerSet.slice(0, setsCount).some(points => !Number.isInteger(Number(points)) || Number(points) < 1 || Number(points) > 97))) return 'Configura un puntaje válido (entre 1 y 97) para cada set.';
    if (!Array.isArray(match.sets) || match.sets.length > setsCount || match.sets.some(set => !Array.isArray(set) || set.length !== 2 || set.some(score => !Number.isInteger(score) || score < 0 || score > 99))) return 'El marcador de un partido no es válido.';
    matchIds.add(match.id);
  }
  return null;
}

function publish(payload = { data }) {
  const message = `data: ${JSON.stringify(payload)}\n\n`;
  for (const response of subscribers) response.write(message);
}

function handleEvents(request, response) {
  response.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no'
  });
  response.write(`data: ${JSON.stringify({ data })}\n\n`);
  subscribers.add(response);
  const heartbeat = setInterval(() => response.write(': keep-alive\n\n'), 25000);
  request.on('close', () => { clearInterval(heartbeat); subscribers.delete(response); });
}

function validSetScore(pointsA, pointsB, target, suddenDeath) {
  const high = Math.max(pointsA, pointsB), low = Math.min(pointsA, pointsB);
  if (suddenDeath) return high < target || (high === target && low < target);
  return high <= target || (high > target && low >= target - 1 && high - low <= 2);
}

async function recordPoint(matchId, side, refereeUserId, action = 'add', manualScore = null) {
  if (!['add', 'subtract', 'undo', 'manual'].includes(action)) return { status: 400, error: 'La acción de marcador no es válida.' };
  if (action !== 'undo' && action !== 'manual' && !Number.isInteger(side)) return { status: 400, error: 'El equipo seleccionado no es válido.' };
  if (action !== 'undo' && action !== 'manual' && side !== 0 && side !== 1) return { status: 400, error: 'El equipo seleccionado no es válido.' };
  if (action === 'manual' && (!manualScore || !Number.isInteger(manualScore.pointsA) || !Number.isInteger(manualScore.pointsB) || manualScore.pointsA < 0 || manualScore.pointsB < 0 || manualScore.pointsA > 99 || manualScore.pointsB > 99)) {
    return { status: 400, error: 'Escribe puntos enteros entre 0 y 99 para ambos equipos.' };
  }
  const connection = await pool.getConnection();
  let transactionOpen = false;
  let matchFinished = false;
  try {
    await connection.beginTransaction();
    transactionOpen = true;
    const [matchRows] = await connection.execute(
      `SELECT id, status, sets_count AS setsCount,
              points_set_1 AS pointsSet1, points_set_2 AS pointsSet2, points_set_3 AS pointsSet3,
              points_set_4 AS pointsSet4, points_set_5 AS pointsSet5, sudden_death AS suddenDeath
         FROM matches WHERE id = ? AND tournament_id = ? FOR UPDATE`,
      [matchId, TOURNAMENT_ID]
    );
    const match = matchRows[0];
    if (!match) { await connection.rollback(); transactionOpen = false; return { status: 404, error: 'No se encontró el partido.' }; }
    if (match.status === 'final' && action !== 'undo') { await connection.rollback(); transactionOpen = false; return { status: 409, error: 'El partido finalizó. El marcador ya está cerrado y no admite cambios.' }; }
    if (action === 'undo') {
      const [eventRows] = await connection.execute(
        `SELECT e.id, e.set_number, e.scoring_side
           FROM score_events e
      WHERE e.match_id = ? AND e.event_type IN ('add', 'subtract', 'manual')
            AND NOT EXISTS (SELECT 1 FROM score_events u WHERE u.reversed_event_id = e.id)
          ORDER BY e.id DESC LIMIT 1 FOR UPDATE`,
        [matchId]
      );
      const lastEvent = eventRows[0];
      if (!lastEvent) { await connection.rollback(); transactionOpen = false; return { status: 409, error: 'No hay un punto reciente para deshacer.' }; }
      const setNumber = Number(lastEvent.set_number);
      const [previousRows] = await connection.execute(
        `SELECT points_a_after, points_b_after FROM score_events
          WHERE match_id = ? AND set_number = ? AND id < ?
          ORDER BY id DESC LIMIT 1`,
        [matchId, setNumber, lastEvent.id]
      );
      const previous = previousRows[0]
        ? [Number(previousRows[0].points_a_after), Number(previousRows[0].points_b_after)]
        : [0, 0];
      await connection.execute('UPDATE match_sets SET is_current = FALSE WHERE match_id = ?', [matchId]);
      await connection.execute('DELETE FROM match_sets WHERE match_id = ? AND set_number > ?', [matchId, setNumber]);
      await connection.execute(
        'UPDATE match_sets SET points_a = ?, points_b = ?, is_current = TRUE WHERE match_id = ? AND set_number = ?',
        [previous[0], previous[1], matchId, setNumber]
      );
      await connection.execute('UPDATE matches SET status = ?, status_override = TRUE WHERE id = ?', ['live', matchId]);
      await connection.execute(
        `INSERT INTO score_events
           (match_id, referee_user_id, set_number, event_type, scoring_side, points_a_after, points_b_after, reversed_event_id)
         VALUES (?, ?, ?, 'undo', ?, ?, ?, ?)`,
        [matchId, refereeUserId, setNumber, lastEvent.scoring_side, previous[0], previous[1], lastEvent.id]
      );
    } else {
      if (action === 'add' && match.status !== 'live') { await connection.rollback(); transactionOpen = false; return { status: 409, error: 'Solo se pueden sumar puntos en partidos en vivo.' }; }
      if (action === 'subtract' && match.status !== 'live') { await connection.rollback(); transactionOpen = false; return { status: 409, error: 'Solo se pueden quitar puntos de un partido en vivo.' }; }
      if (action === 'manual' && match.status !== 'live') { await connection.rollback(); transactionOpen = false; return { status: 409, error: 'Solo se puede escribir el marcador de un partido en vivo.' }; }
    const [setRows] = await connection.execute(
      'SELECT set_number, points_a, points_b FROM match_sets WHERE match_id = ? ORDER BY set_number FOR UPDATE',
      [matchId]
    );
    if (!setRows.length && action === 'subtract') { await connection.rollback(); transactionOpen = false; return { status: 409, error: 'No hay puntos para quitar.' }; }
    if (!setRows.length) {
      await connection.execute(
        'INSERT INTO match_sets (match_id, set_number, points_a, points_b, is_current) VALUES (?, 1, 0, 0, TRUE)',
        [matchId]
      );
      setRows.push({ set_number: 1, points_a: 0, points_b: 0 });
    }
    const setNumber = Number(setRows.at(-1).set_number);
    const current = [Number(setRows.at(-1).points_a), Number(setRows.at(-1).points_b)];
    if (action === 'manual') {
      const target = Number(match[`pointsSet${setNumber}`] || (setNumber === 3 ? 15 : 25));
      if (!validSetScore(manualScore.pointsA, manualScore.pointsB, target, Boolean(match.suddenDeath))) {
        await connection.rollback(); transactionOpen = false;
        return { status: 409, error: match.suddenDeath
          ? `Con punto muerte no se puede superar el objetivo de ${target} puntos.`
          : `Con objetivo de ${target}, solo se permite alargue desde ${target - 1} y se gana con diferencia de 2.` };
      }
    }
    let eventSide = side === 1 ? 'B' : 'A';
    if (action === 'subtract') {
      if (current[side] <= 0) { await connection.rollback(); transactionOpen = false; return { status: 409, error: 'Ese equipo no tiene puntos para quitar en el set actual.' }; }
      current[side]--;
      if (match.status === 'final') {
        await connection.execute('UPDATE matches SET status = ?, status_override = TRUE WHERE id = ?', ['live', matchId]);
        await connection.execute('UPDATE match_sets SET is_current = FALSE WHERE match_id = ?', [matchId]);
        await connection.execute('UPDATE match_sets SET is_current = TRUE WHERE match_id = ? AND set_number = ?', [matchId, setNumber]);
      }
    } else if (action === 'manual') {
      const previous = [...current];
      current[0] = manualScore.pointsA;
      current[1] = manualScore.pointsB;
      if (current[0] > previous[0] && current[1] <= previous[1]) eventSide = 'A';
      else if (current[1] > previous[1] && current[0] <= previous[0]) eventSide = 'B';
      const target = Number(match[`pointsSet${setNumber}`] || (setNumber === 3 ? 15 : 25));
      const setWonSide = current[0] >= target && (match.suddenDeath || current[0] - current[1] >= 2) ? 0
        : current[1] >= target && (match.suddenDeath || current[1] - current[0] >= 2) ? 1 : -1;
      if (setWonSide >= 0) {
        const previousSetWins = setRows.slice(0, -1).reduce((wins, row) => {
          const pointsA = Number(row.points_a), pointsB = Number(row.points_b);
          return [wins[0] + (pointsA > pointsB ? 1 : 0), wins[1] + (pointsB > pointsA ? 1 : 0)];
        }, [0, 0]);
        previousSetWins[setWonSide]++;
        await connection.execute('UPDATE match_sets SET is_current = FALSE WHERE match_id = ? AND set_number = ?', [matchId, setNumber]);
        if (previousSetWins[setWonSide] >= Math.floor(Number(match.setsCount || 3) / 2) + 1) {
          await connection.execute('UPDATE matches SET status = ?, status_override = TRUE WHERE id = ?', ['final', matchId]);
          matchFinished = true;
        } else if (setNumber < Number(match.setsCount || 3)) {
          await connection.execute(
            'INSERT INTO match_sets (match_id, set_number, points_a, points_b, is_current) VALUES (?, ?, 0, 0, TRUE)',
            [matchId, setNumber + 1]
          );
        }
      }
    } else {
      const target = Number(match[`pointsSet${setNumber}`] || (setNumber === 3 ? 15 : 25));
      const proposed = [...current]; proposed[side]++;
      if (!validSetScore(proposed[0], proposed[1], target, Boolean(match.suddenDeath))) {
        await connection.rollback(); transactionOpen = false;
        return { status: 409, error: match.suddenDeath
          ? `Con punto muerte no se puede superar el objetivo de ${target} puntos.`
          : `Ese punto supera el marcador válido para el objetivo de ${target}. El alargue solo permite terminar con 2 de diferencia.` };
      }
      current[side]++;
      const setWon = current[side] >= target && (match.suddenDeath || current[side] - current[1 - side] >= 2);
      if (setWon) {
        const previousSetWins = setRows.slice(0, -1).reduce((wins, row) => {
          const pointsA = Number(row.points_a), pointsB = Number(row.points_b);
          return [wins[0] + (pointsA > pointsB ? 1 : 0), wins[1] + (pointsB > pointsA ? 1 : 0)];
        }, [0, 0]);
        previousSetWins[side]++;
        await connection.execute('UPDATE match_sets SET is_current = FALSE WHERE match_id = ? AND set_number = ?', [matchId, setNumber]);
        if (previousSetWins[side] >= Math.floor(Number(match.setsCount || 3) / 2) + 1) {
          await connection.execute('UPDATE matches SET status = ?, status_override = TRUE WHERE id = ?', ['final', matchId]);
          matchFinished = true;
        } else if (setNumber < Number(match.setsCount || 3)) {
          await connection.execute(
            'INSERT INTO match_sets (match_id, set_number, points_a, points_b, is_current) VALUES (?, ?, 0, 0, TRUE)',
            [matchId, setNumber + 1]
          );
        }
      }
    }
    await connection.execute(
      'UPDATE match_sets SET points_a = ?, points_b = ? WHERE match_id = ? AND set_number = ?',
      [current[0], current[1], matchId, setNumber]
    );
    await connection.execute(
      `INSERT INTO score_events (match_id, referee_user_id, set_number, event_type, scoring_side, points_a_after, points_b_after)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [matchId, refereeUserId, setNumber, action, eventSide, current[0], current[1]]
    );
    }
    await connection.commit();
    transactionOpen = false;
    let bracketChanged = false;
    if (matchFinished) {
      try { bracketChanged = await advanceBracketMatch(matchId); }
      catch (error) { console.error(`No se pudo avanzar el ganador de la llave ${matchId}: ${error.message}`); }
    }
    const scoreUpdate = await readMatchScoreUpdate(matchId);
    if (!scoreUpdate || !applyCachedMatchScoreUpdate(scoreUpdate)) {
      data = await readTournamentData();
      publish();
    } else if (bracketChanged) publish();
    else publish({ type: 'score', scoreUpdate });
    if (matchFinished) setImmediate(() => notifyOrganizerMatchFinished(matchId).catch(error => console.error(`No se pudo preparar el aviso del partido ${matchId}: ${error.message}`)));
    return { status: 200, data: bracketChanged ? data : null, scoreUpdate, action };
  } catch (error) {
    if (transactionOpen) await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

async function readMatchScoreUpdate(matchId) {
  const [[match]] = await pool.execute(
    `SELECT m.id, m.status, m.status_override AS statusOverride,
            EXISTS (
              SELECT 1 FROM score_events e
               WHERE e.match_id = m.id AND e.event_type IN ('add', 'subtract', 'manual')
                 AND NOT EXISTS (SELECT 1 FROM score_events u WHERE u.reversed_event_id = e.id)
            ) AS undoAvailable
       FROM matches m WHERE m.id = ? AND m.tournament_id = ?`,
    [matchId, TOURNAMENT_ID]
  );
  if (!match) return null;
  const [setRows] = await pool.execute(
    'SELECT points_a AS pointsA, points_b AS pointsB FROM match_sets WHERE match_id = ? ORDER BY set_number',
    [matchId]
  );
  return {
    id: String(match.id), status: match.status, statusOverride: Boolean(match.statusOverride),
    undoAvailable: Boolean(match.undoAvailable), sets: setRows.map(row => [Number(row.pointsA), Number(row.pointsB)])
  };
}

function applyCachedMatchScoreUpdate(scoreUpdate) {
  const match = data.matches.find(item => item.id === String(scoreUpdate.id));
  if (!match) return false;
  Object.assign(match, scoreUpdate);
  return true;
}

async function readGroupDraftAssignments() {
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    await connection.execute(
      `INSERT IGNORE INTO tournament_group_configurations
         (tournament_id, publication_state, category, tournament_name, session_name, session_date,
          team_ids, group_count, sets_count, points_set_1, points_set_2, points_set_3, points_set_4, points_set_5)
       SELECT published.tournament_id, 'draft', published.category, published.tournament_name,
              published.session_name, published.session_date, published.team_ids, published.group_count,
              published.sets_count, published.points_set_1, published.points_set_2, published.points_set_3,
              published.points_set_4, published.points_set_5
         FROM tournament_group_configurations published
         LEFT JOIN tournament_group_configurations draft
           ON draft.tournament_id = published.tournament_id
          AND draft.publication_state = 'draft' AND draft.category = published.category
        WHERE published.tournament_id = ? AND published.publication_state = 'published'
          AND draft.category IS NULL`, [TOURNAMENT_ID]
    );
    await connection.execute(
      `INSERT IGNORE INTO tournament_group_assignments
         (tournament_id, publication_state, team_id, category, group_name)
       SELECT published.tournament_id, 'draft', published.team_id, published.category, published.group_name
         FROM tournament_group_assignments published
         JOIN tournament_group_configurations published_config
           ON published_config.tournament_id = published.tournament_id
          AND published_config.publication_state = 'published' AND published_config.category = published.category
         LEFT JOIN tournament_group_configurations draft
           ON draft.tournament_id = published.tournament_id
          AND draft.publication_state = 'draft' AND draft.category = published.category
        WHERE published.tournament_id = ? AND published.publication_state = 'published'
          AND draft.category IS NULL`, [TOURNAMENT_ID]
    );
    const [rows] = await connection.execute(
      `SELECT t.id AS teamId, t.name AS teamName, t.category, a.group_name AS groupName
         FROM teams t LEFT JOIN tournament_group_assignments a
           ON a.team_id = t.id AND a.tournament_id = t.tournament_id AND a.publication_state = 'draft'
        WHERE t.tournament_id = ? ORDER BY t.category, a.group_name, t.name, t.id`, [TOURNAMENT_ID]
    );
    await connection.commit();
    return rows.map(row => ({ teamId: String(row.teamId), teamName: row.teamName, category: row.category, groupName: row.groupName || '' }));
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally { connection.release(); }
}

async function readGroupDraftConfigurations(assignments = null) {
  const draftAssignments = assignments || await readGroupDraftAssignments();
  const [[tournament]] = await pool.execute('SELECT name FROM tournaments WHERE id = ?', [TOURNAMENT_ID]);
  const [rows] = await pool.execute(
    `SELECT category, tournament_name AS tournamentName, session_name AS sessionName,
            DATE_FORMAT(session_date, '%Y-%m-%d') AS sessionDate, team_ids AS teamIds,
            group_count AS groupCount, sets_count AS setsCount,
            points_set_1 AS pointsSet1, points_set_2 AS pointsSet2, points_set_3 AS pointsSet3,
            points_set_4 AS pointsSet4, points_set_5 AS pointsSet5
       FROM tournament_group_configurations
      WHERE tournament_id = ? AND publication_state = 'draft'`, [TOURNAMENT_ID]
  );
  const saved = new Map(rows.map(row => [row.category, {
    category: row.category, tournamentName: row.tournamentName || tournament.name || 'TorneoEnVivo',
    sessionName: row.sessionName || '', sessionDate: row.sessionDate || '',
    teamIds: jsonIds(row.teamIds), groupCount: Number(row.groupCount), setsCount: Number(row.setsCount),
    pointsPerSet: [row.pointsSet1, row.pointsSet2, row.pointsSet3, row.pointsSet4, row.pointsSet5].map(Number)
  }]));
  const categories = [...new Set([
    ...saved.keys(),
    ...draftAssignments.filter(item => item.groupName).map(item => item.category)
  ])];
  return categories.map(category => saved.get(category) || {
    category, tournamentName: tournament?.name || 'TorneoEnVivo', sessionName: '', sessionDate: '',
    teamIds: draftAssignments.filter(item => item.category === category).map(item => item.teamId),
    groupCount: Math.max(1, new Set(draftAssignments.filter(item => item.category === category && item.groupName).map(item => item.groupName)).size || 2),
    setsCount: Number(data.tournamentSettings?.setsCount || 3),
    pointsPerSet: data.tournamentSettings?.pointsPerSet || [25, 25, 15, 25, 25]
  });
}

async function saveGroupConfiguration(body) {
  const category = String(body?.category || '');
  if (!data.setupComplete) return { status: 409, error: 'Primero crea el torneo.' };
  if (!tournamentCategorySet().has(category)) return { status: 400, error: 'Selecciona una categoría y una rama configuradas para el torneo.' };
  const tournamentName = data.tournamentName;
  const sessionName = typeof body.sessionName === 'string' ? body.sessionName.trim() : '';
  const sessionDate = typeof body.sessionDate === 'string' && body.sessionDate ? body.sessionDate : null;
  const teamIds = Array.isArray(body.teamIds) ? body.teamIds.map(String) : [];
  const distinctTeamIds = new Set(teamIds);
  const groupCount = Number(body.groupCount);
  const setsCount = Number(data.tournamentSettings?.setsCount || 3);
  const pointsPerSet = data.tournamentSettings?.pointsPerSet || [25, 25, 15, 25, 25];
  if (!sessionName || sessionName.length > 140) return { status: 400, error: 'Escribe una descripción de jornada de hasta 140 caracteres.' };
  if (!sessionDate || !/^\d{4}-\d{2}-\d{2}$/.test(sessionDate) || !(data.tournamentSettings?.days || []).includes(sessionDate)) return { status: 400, error: 'Elige una de las fechas configuradas para el torneo.' };
  if (!teamIds.length || teamIds.length > 100) return { status: 400, error: 'Selecciona al menos un equipo participante.' };
  if (distinctTeamIds.size !== teamIds.length) return { status: 400, error: 'No puedes seleccionar un equipo más de una vez.' };
  if (!Number.isInteger(groupCount) || groupCount < 1 || groupCount > 16 || groupCount > teamIds.length) return { status: 400, error: 'La cantidad de grupos debe ser positiva y no superar la cantidad de equipos.' };
  const [teamRows] = await pool.execute('SELECT id FROM teams WHERE tournament_id = ? AND category = ?', [TOURNAMENT_ID, category]);
  const validIds = new Set(teamRows.map(team => String(team.id)));
  if (teamIds.some(id => !validIds.has(id))) return { status: 400, error: 'Uno o más equipos seleccionados ya no pertenecen a esta categoría.' };
  const targets = [25, 25, 15, 25, 25].map((fallback, index) => pointsPerSet[index] ?? fallback);
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    await connection.execute(
      `INSERT INTO tournament_group_configurations
         (tournament_id, publication_state, category, tournament_name, session_name, session_date, team_ids,
          group_count, sets_count, points_set_1, points_set_2, points_set_3, points_set_4, points_set_5)
       VALUES (?, 'draft', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE tournament_name = VALUES(tournament_name), session_name = VALUES(session_name),
         session_date = VALUES(session_date), team_ids = VALUES(team_ids), group_count = VALUES(group_count),
         sets_count = VALUES(sets_count), points_set_1 = VALUES(points_set_1), points_set_2 = VALUES(points_set_2),
         points_set_3 = VALUES(points_set_3), points_set_4 = VALUES(points_set_4), points_set_5 = VALUES(points_set_5)`,
      [TOURNAMENT_ID, category, tournamentName, sessionName, sessionDate, JSON.stringify(teamIds), groupCount, setsCount, ...targets]
    );
    const placeholders = teamIds.map(() => '?').join(',');
    await connection.execute(
      `DELETE FROM tournament_group_assignments
        WHERE tournament_id = ? AND publication_state = 'draft' AND category = ? AND team_id NOT IN (${placeholders})`,
      [TOURNAMENT_ID, category, ...teamIds]
    );
    await connection.commit();
    return { status: 200, configuration: { category, tournamentName, sessionName, sessionDate: sessionDate || '', teamIds, groupCount, setsCount, pointsPerSet: targets } };
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally { connection.release(); }
}

async function saveGroupDraftAssignments(category, assignments) {
  if (!VALID_CATEGORIES.has(category) || !Array.isArray(assignments) || assignments.length > 100) return { status: 400, error: 'La distribución de grupos no es válida.' };
  const [configRows] = await pool.execute(
    `SELECT team_ids AS teamIds FROM tournament_group_configurations
      WHERE tournament_id = ? AND publication_state = 'draft' AND category = ?`, [TOURNAMENT_ID, category]
  );
  const expected = new Set(jsonIds(configRows[0]?.teamIds));
  if (!expected.size) return { status: 409, error: 'Guarda primero los datos de la jornada y selecciona los equipos.' };
  const [teamRows] = await pool.execute('SELECT id, category FROM teams WHERE tournament_id = ? AND category = ?', [TOURNAMENT_ID, category]);
  const teamsById = new Map(teamRows.map(team => [String(team.id), team]));
  const seen = new Set();
  for (const assignment of assignments) {
    const id = String(assignment?.teamId || ''), team = teamsById.get(id);
    const groupName = typeof assignment?.groupName === 'string' ? assignment.groupName.trim() : '';
    if (!team || !expected.has(id) || seen.has(id) || groupName.length > 60) return { status: 400, error: 'Cada equipo participante debe aparecer una sola vez y con un grupo válido.' };
    seen.add(id);
  }
  if (seen.size !== expected.size || [...expected].some(id => !seen.has(id))) return { status: 400, error: 'La lista de asignaciones no coincide con los equipos elegidos.' };
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    await connection.execute("DELETE FROM tournament_group_assignments WHERE tournament_id = ? AND publication_state = 'draft' AND category = ?", [TOURNAMENT_ID, category]);
    for (const assignment of assignments) {
      const groupName = String(assignment.groupName || '').trim();
      if (!groupName) continue;
      await connection.execute(
        `INSERT INTO tournament_group_assignments (tournament_id, publication_state, team_id, category, group_name)
         VALUES (?, 'draft', ?, ?, ?)`, [TOURNAMENT_ID, assignment.teamId, category, groupName]
      );
    }
    await connection.commit();
    return { status: 200, assignments: await readGroupDraftAssignments() };
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally { connection.release(); }
}

async function generateRandomGroups(category, groupCount, participantIds) {
  if (!VALID_CATEGORIES.has(category)) return { status: 400, error: 'Selecciona una categoría y una rama válidas.' };
  const teamIds = Array.isArray(participantIds) ? participantIds.map(String) : [];
  if (new Set(teamIds).size !== teamIds.length) return { status: 400, error: 'No puedes seleccionar un equipo más de una vez.' };
  if (!Number.isInteger(groupCount) || groupCount < 1 || groupCount > 16) return { status: 400, error: 'La cantidad de grupos debe estar entre 1 y 16.' };
  const [allTeams] = await pool.execute('SELECT id, category FROM teams WHERE tournament_id = ? AND category = ? ORDER BY id', [TOURNAMENT_ID, category]);
  const selected = new Set(teamIds);
  const teams = allTeams.filter(team => selected.has(String(team.id)));
  if (!teams.length || teams.length !== selected.size) return { status: 409, error: 'Selecciona equipos registrados de la categoría elegida.' };
  if (groupCount > teams.length) return { status: 400, error: 'No puede haber más grupos que equipos.' };
  for (let index = teams.length - 1; index > 0; index--) {
    const swap = crypto.randomInt(index + 1);
    [teams[index], teams[swap]] = [teams[swap], teams[index]];
  }
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    await connection.execute("DELETE FROM tournament_group_assignments WHERE tournament_id = ? AND publication_state = 'draft' AND category = ?", [TOURNAMENT_ID, category]);
    for (let index = 0; index < teams.length; index++) {
      const groupName = `Grupo ${String.fromCharCode(65 + (index % groupCount))}`;
      await connection.execute(
        `INSERT INTO tournament_group_assignments (tournament_id, publication_state, team_id, category, group_name)
         VALUES (?, 'draft', ?, ?, ?)`, [TOURNAMENT_ID, teams[index].id, category, groupName]
      );
    }
    await connection.commit();
    return { status: 200, assignments: await readGroupDraftAssignments() };
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally { connection.release(); }
}

async function publishGroupDraft(category) {
  if (!VALID_CATEGORIES.has(category)) return { status: 400, error: 'Selecciona una categoría válida para publicar.' };
  const [[activeBracket]] = await pool.execute('SELECT category FROM tournament_brackets WHERE tournament_id = ? AND category = ? LIMIT 1', [TOURNAMENT_ID, category]);
  if (activeBracket) return { status: 409, error: `Retira primero las llaves de ${category}; los grupos de otras categorías se pueden publicar sin cambiarlas.` };
  const [[startedFixtures]] = await pool.execute(
    `SELECT COUNT(*) AS total FROM matches m JOIN teams t ON t.id = m.team_a_id
      WHERE m.tournament_id = ? AND m.id LIKE 'grp-%' AND m.round = 'group' AND t.category = ?
        AND (m.status <> 'scheduled' OR m.is_walkover = TRUE)`, [TOURNAMENT_ID, category]
  );
  if (Number(startedFixtures.total) > 0) return { status: 409, error: 'No puedes volver a publicar grupos después de iniciar o marcar un partido W.' };
  const config = (await readGroupDraftConfigurations()).find(item => item.category === category);
  if (!config) return { status: 409, error: 'Configura la jornada y elige sus equipos antes de publicar.' };
  {
    const expected = new Set(config.teamIds);
    const [rows] = await pool.execute(
      `SELECT team_id AS teamId, group_name AS groupName FROM tournament_group_assignments
        WHERE tournament_id = ? AND publication_state = 'draft' AND category = ?`, [TOURNAMENT_ID, config.category]
    );
    const assigned = rows.filter(row => expected.has(String(row.teamId)) && row.groupName);
    const groupNames = new Set(assigned.map(row => row.groupName));
    if (!expected.size || assigned.length !== expected.size || groupNames.size !== config.groupCount) {
      return { status: 409, error: `Completa los ${config.groupCount} grupos de ${config.category} y asigna cada equipo una sola vez antes de publicar.` };
    }
  }
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    await connection.execute("DELETE FROM tournament_group_assignments WHERE tournament_id = ? AND publication_state = 'published' AND category = ?", [TOURNAMENT_ID, category]);
    await connection.execute("DELETE FROM tournament_group_configurations WHERE tournament_id = ? AND publication_state = 'published' AND category = ?", [TOURNAMENT_ID, category]);
    await connection.execute(
      `INSERT INTO tournament_group_assignments (tournament_id, publication_state, team_id, category, group_name)
       SELECT tournament_id, 'published', team_id, category, group_name FROM tournament_group_assignments
        WHERE tournament_id = ? AND publication_state = 'draft' AND category = ?`, [TOURNAMENT_ID, category]
    );
    await connection.execute(
      `INSERT INTO tournament_group_configurations
         (tournament_id, publication_state, category, tournament_name, session_name, session_date, team_ids,
          group_count, sets_count, points_set_1, points_set_2, points_set_3, points_set_4, points_set_5)
       SELECT tournament_id, 'published', category, tournament_name, session_name, session_date, team_ids,
              group_count, sets_count, points_set_1, points_set_2, points_set_3, points_set_4, points_set_5
         FROM tournament_group_configurations WHERE tournament_id = ? AND publication_state = 'draft' AND category = ?`,
      [TOURNAMENT_ID, category]
    );
    await connection.execute(
      `DELETE m FROM matches m
        JOIN teams t ON t.id = m.team_a_id
        LEFT JOIN match_sets s ON s.match_id = m.id
       WHERE m.tournament_id = ? AND m.id LIKE 'grp-%' AND m.round = 'group' AND t.category = ?
         AND m.status = 'scheduled' AND m.is_walkover = FALSE AND s.match_id IS NULL`,
      [TOURNAMENT_ID, category]
    );
    const [publishedTeams] = await connection.execute(
      `SELECT team_id AS teamId, group_name AS groupName FROM tournament_group_assignments
        WHERE tournament_id = ? AND publication_state = 'published' AND category = ? ORDER BY group_name, team_id`,
      [TOURNAMENT_ID, category]
    );
    const byGroup = new Map();
    for (const row of publishedTeams) {
      const members = byGroup.get(row.groupName) || [];
      members.push(String(row.teamId));
      byGroup.set(row.groupName, members);
    }
    const scheduledDays = data.tournamentSettings?.days || [];
    const legs = data.tournamentSettings?.homeAndAway ? 2 : 1;
    let fixtureIndex = 0;
    for (const [groupName, members] of byGroup) {
      for (let first = 0; first < members.length; first++) {
        for (let second = first + 1; second < members.length; second++) {
          for (let leg = 0; leg < legs; leg++) {
            const home = leg === 0 ? members[first] : members[second];
            const away = leg === 0 ? members[second] : members[first];
            const id = `grp-${crypto.createHash('sha1').update(`${TOURNAMENT_ID}|${category}|${groupName}|${home}|${away}`).digest('hex').slice(0, 28)}`;
            const dayIndex = data.tournamentSettings?.scheduleMode === 'continuous' ? Math.floor(fixtureIndex / 5) : 0;
            const date = config.sessionDate || scheduledDays[Math.min(dayIndex, Math.max(0, scheduledDays.length - 1))] || null;
            const slot = data.tournamentSettings?.scheduleMode === 'continuous' ? fixtureIndex % 5 : 0;
            const time = `${String(8 + Math.floor(slot * 120 / 60)).padStart(2, '0')}:${String((slot * 120) % 60).padStart(2, '0')}:00`;
            const targets = [25, 25, 15, 25, 25].map((fallback, index) => Number(config.pointsPerSet?.[index] || fallback));
            await connection.execute(
              `INSERT IGNORE INTO matches
                (id, tournament_id, team_a_id, team_b_id, court, scheduled_date, scheduled_time, status, status_override,
                 sudden_death, is_walkover, round, duration_minutes, sets_count, points_set_1, points_set_2, points_set_3, points_set_4, points_set_5)
               VALUES (?, ?, ?, ?, 'Por asignar', ?, ?, 'scheduled', FALSE, ?, FALSE, 'group', 120, ?, ?, ?, ?, ?, ?)`,
              [id, TOURNAMENT_ID, home, away, date, time, Boolean(data.tournamentSettings?.suddenDeath), config.setsCount, ...targets]
            );
            fixtureIndex++;
          }
        }
      }
    }
    await connection.commit();
    data = await readTournamentData();
    publish();
    return { status: 200, data, assignments: await readGroupDraftAssignments() };
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally { connection.release(); }
}

function normalizeTournamentDays(values) {
  if (!Array.isArray(values)) return [];
  return [...new Set(values.map(value => String(value || '').trim()).filter(Boolean))];
}

function isCalendarDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

async function createTournament(body) {
  const name = typeof body?.name === 'string' ? body.name.trim() : '';
  const branches = Array.isArray(body?.branches) ? [...new Set(body.branches.map(String))] : [];
  const ageCategories = Array.isArray(body?.ageCategories) ? [...new Set(body.ageCategories.map(String))] : [];
  const days = normalizeTournamentDays(body?.days).sort();
  const setsCount = Number(body?.setsCount);
  const pointsPerSet = Array.isArray(body?.pointsPerSet) ? body.pointsPerSet.map(Number) : [];
  const pointsPerSetWon = body?.pointsPerSetWon === undefined ? 1 : Number(body.pointsPerSetWon);
  const pointsPerSetLost = body?.pointsPerSetLost === undefined ? 0 : Number(body.pointsPerSetLost);
  const bracketSettingsInput = body?.bracketSettings && typeof body.bracketSettings === 'object' ? body.bracketSettings : {};
  const scheduleMode = ['continuous', 'by_time'].includes(body?.scheduleMode) ? body.scheduleMode : 'continuous';
  const homeAndAway = Boolean(body?.homeAndAway);
  const suddenDeath = Boolean(Number(body?.suddenDeath));
  const qualifiersPerGroup = bracketSettingsInput.qualifiersPerGroup === undefined ? 2 : Number(bracketSettingsInput.qualifiersPerGroup);
  const rankingCriteria = normalizeRankingCriteria(bracketSettingsInput.rankingCriteria);
  if (!name || name.length > 100) return { status: 400, error: 'Escribe un nombre de torneo de hasta 100 caracteres.' };
  if (!branches.length || branches.some(branch => !VALID_BRANCHES.has(branch))) return { status: 400, error: 'Selecciona al menos una rama válida.' };
  if (!ageCategories.length || ageCategories.some(age => !VALID_AGE_CATEGORIES.has(age))) return { status: 400, error: 'Selecciona al menos una categoría por edad.' };
  if (!days.length || days.length > 100 || days.some(day => !isCalendarDate(day))) return { status: 400, error: 'Agrega al menos una fecha válida para el torneo.' };
  if (![1, 3, 5].includes(setsCount)) return { status: 400, error: 'El formato disponible es de 1, 3 o 5 sets.' };
  if (pointsPerSet.length !== setsCount || pointsPerSet.some(points => !Number.isInteger(points) || points < 1 || points > 97)) return { status: 400, error: 'Indica entre 1 y 97 puntos para cada set seleccionado.' };
  if (![pointsPerSetWon, pointsPerSetLost].every(points => Number.isInteger(points) && points >= 0 && points <= 99)) return { status: 400, error: 'Los puntos por set ganado y perdido deben ser enteros entre 0 y 99.' };
  if (!Number.isInteger(qualifiersPerGroup) || qualifiersPerGroup < 1 || qualifiersPerGroup > 8) return { status: 400, error: 'Elige entre 1 y 8 equipos clasificados por grupo.' };
  if (bracketSettingsInput.rankingCriteria !== undefined
    && (!Array.isArray(bracketSettingsInput.rankingCriteria)
      || bracketSettingsInput.rankingCriteria.length !== DEFAULT_RANKING_CRITERIA.length
      || new Set(bracketSettingsInput.rankingCriteria.map(String)).size !== DEFAULT_RANKING_CRITERIA.length
      || bracketSettingsInput.rankingCriteria.some(criterion => !VALID_RANKING_CRITERIA.has(String(criterion))))) {
    return { status: 400, error: 'Elige una sola vez cada criterio: rendimiento, cociente de tantos y coeficiente de sets.' };
  }
  const targets = [25, 25, 15, 25, 25].map((fallback, index) => pointsPerSet[index] ?? fallback);
  const slugBase = name.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 98) || 'torneo';
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    await connection.execute(
      `UPDATE tournaments SET name = ?, slug = ?, setup_complete = TRUE,
         selected_branches = ?, age_categories = ?, tournament_days = ?, bracket_settings = ?, points_per_set_won = ?, points_per_set_lost = ?, schedule_mode = ?, home_and_away = ?, sudden_death = ?, sets_count = ?,
         points_set_1 = ?, points_set_2 = ?, points_set_3 = ?, points_set_4 = ?, points_set_5 = ?, status = 'active'
       WHERE id = ?`,
      [name, `${slugBase}-${TOURNAMENT_ID}`, JSON.stringify(branches), JSON.stringify(ageCategories), JSON.stringify(days), JSON.stringify({ qualifiersPerGroup, rankingCriteria }), pointsPerSetWon, pointsPerSetLost, scheduleMode, homeAndAway, suddenDeath, setsCount, ...targets, TOURNAMENT_ID]
    );
    await connection.commit();
    data = await readTournamentData();
    publish();
    return { status: 200, data };
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally { connection.release(); }
}

async function resetTournament() {
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    await connection.execute(
      `DELETE FROM score_events WHERE match_id IN (SELECT id FROM matches WHERE tournament_id = ?)`, [TOURNAMENT_ID]
    );
    await connection.execute('DELETE FROM tournament_group_assignments WHERE tournament_id = ?', [TOURNAMENT_ID]);
    await connection.execute('DELETE FROM tournament_group_configurations WHERE tournament_id = ?', [TOURNAMENT_ID]);
    await connection.execute('DELETE FROM tournament_brackets WHERE tournament_id = ?', [TOURNAMENT_ID]);
    await connection.execute('DELETE FROM matches WHERE tournament_id = ?', [TOURNAMENT_ID]);
    await connection.execute('DELETE FROM teams WHERE tournament_id = ?', [TOURNAMENT_ID]);
    await connection.execute("DELETE FROM users WHERE role = 'referee' AND id NOT IN (SELECT referee_user_id FROM score_events)");
    await connection.execute(
      `UPDATE tournaments SET name = 'Torneo pendiente', slug = ?, description = NULL, setup_complete = FALSE,
         selected_branches = NULL, age_categories = NULL, tournament_days = NULL, schedule_mode = 'continuous',
         home_and_away = FALSE, sudden_death = FALSE, sets_count = 3,
         bracket_settings = JSON_OBJECT('qualifiersPerGroup', 2, 'rankingCriteria', JSON_ARRAY('performance', 'points', 'sets')),
         points_set_1 = 25, points_set_2 = 25, points_set_3 = 15, points_set_4 = 25, points_set_5 = 25,
         points_per_set_won = 1, points_per_set_lost = 0, status = 'planned' WHERE id = ?`, [`torneo-pendiente-${TOURNAMENT_ID}`, TOURNAMENT_ID]
    );
    await connection.commit();
    for (const [token, session] of sessions) if (session.role === 'referee') sessions.delete(token);
    testUsers.referee = null;
    if (LOCAL_TEST_MODE) await ensureTestReferee();
    data = await readTournamentData();
    publish();
    return data;
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally { connection.release(); }
}

async function generateBracketForCategory(body) {
  const category = String(body.category || '');
  if (!tournamentCategorySet().has(category)) return { status: 400, error: 'Selecciona una categoría válida del torneo.' };
  const defaultBracketSettings = data.tournamentSettings?.bracketSettings || normalizeBracketSettings(null);
  const qualifiersPerGroup = body.qualifiersPerGroup === undefined ? defaultBracketSettings.qualifiersPerGroup : Number(body.qualifiersPerGroup);
  if (!Number.isInteger(qualifiersPerGroup) || qualifiersPerGroup < 1 || qualifiersPerGroup > 8) return { status: 400, error: 'Elige entre 1 y 8 equipos clasificados por grupo.' };
  const rankingCriteria = body.rankingCriteria === undefined
    ? defaultBracketSettings.rankingCriteria : normalizeRankingCriteria(body.rankingCriteria);
  if (body.rankingCriteria !== undefined
    && (!Array.isArray(body.rankingCriteria)
      || body.rankingCriteria.length !== DEFAULT_RANKING_CRITERIA.length
      || new Set(body.rankingCriteria.map(String)).size !== DEFAULT_RANKING_CRITERIA.length
      || body.rankingCriteria.some(criterion => !VALID_RANKING_CRITERIA.has(String(criterion))))) {
    return { status: 400, error: 'Elige una sola vez cada criterio: rendimiento, cociente de tantos y coeficiente de sets.' };
  }
  const date = String(body.date || '');
  const time = String(body.time || '');
  const court = String(body.court || '').trim();
  const durationMinutes = Number(body.durationMinutes || 120);
  if (!data.tournamentSettings.days.includes(date)) return { status: 400, error: 'Selecciona uno de los días configurados para el torneo.' };
  if (!/^\d{2}:\d{2}$/.test(time) || Number(time.slice(0, 2)) > 23 || Number(time.slice(3)) > 59) return { status: 400, error: 'Escribe una hora válida.' };
  if (!court || court.length > 45) return { status: 400, error: 'Escribe el nombre de la cancha (máximo 45 caracteres).' };
  if (!Number.isInteger(durationMinutes) || durationMinutes < 15 || durationMinutes > 600) return { status: 400, error: 'La duración debe estar entre 15 y 600 minutos.' };
  const result = bracketParticipants(category, qualifiersPerGroup, rankingCriteria);
  if (result.error) return { status: 409, error: result.error };
  if (result.qualified.length < 2 || result.qualified.length > 32) return { status: 409, error: 'La llave necesita entre 2 y 32 clasificados. Ajusta cuántos avanzan por grupo.' };
  const groupConfig = data.groupConfigs.find(item => item.category === category) || {};
  const setsCount = Number(groupConfig.setsCount || data.tournamentSettings.setsCount || 3);
  const pointsPerSet = groupConfig.pointsPerSet || data.tournamentSettings.pointsPerSet || [25, 25, 15, 25, 25];
  const schedule = { qualifiersPerGroup, rankingCriteria, date, time, court, durationMinutes, setsCount, pointsPerSet };
  const bracket = buildBracket(category, result.qualified.map(team => ({ ...team, teamId: team.id })), schedule);
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const [oldRows] = await connection.execute('SELECT bracket_json AS bracketJson FROM tournament_brackets WHERE tournament_id = ? AND category = ? FOR UPDATE', [TOURNAMENT_ID, category]);
    const previous = parseBracketJSON(oldRows[0]?.bracketJson);
    if (previous) {
      const ids = previous.rounds.flatMap(round => round.matches).map(node => node.matchId).filter(Boolean);
      if (ids.length) {
        const placeholders = ids.map(() => '?').join(', ');
        const [played] = await connection.execute(`SELECT id, status FROM matches WHERE id IN (${placeholders})`, ids);
        if (played.some(match => match.status !== 'scheduled')) {
          await connection.rollback();
          return { status: 409, error: 'Esta llave ya tiene partidos en vivo o finalizados. No se puede reemplazar para conservar sus resultados.' };
        }
        await connection.execute(`DELETE FROM matches WHERE id IN (${placeholders})`, ids);
      }
    }
    await syncBracketMatches(connection, bracket);
    await saveBracketDocument(connection, bracket);
    await connection.commit();
    data = await readTournamentData();
    publish();
    return { status: 200, bracket };
  } catch (error) { await connection.rollback(); throw error; }
  finally { connection.release(); }
}

async function updateBracketQualifiers(category, body) {
  const requestedIds = Array.isArray(body?.teamIds) ? body.teamIds.map(String) : [];
  if (new Set(requestedIds).size !== requestedIds.length) return { status: 400, error: 'No puedes elegir al mismo equipo dos veces.' };
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const [rows] = await connection.execute(
      'SELECT bracket_json AS bracketJson FROM tournament_brackets WHERE tournament_id = ? AND category = ? FOR UPDATE',
      [TOURNAMENT_ID, category]
    );
    const previous = parseBracketJSON(rows[0]?.bracketJson);
    if (!previous) { await connection.rollback(); return { status: 404, error: 'Todavía no hay llaves creadas para esta categoría.' }; }
    const previousNodes = previous.rounds.flatMap(round => round.matches);
    const matchIds = previousNodes.map(node => node.matchId).filter(Boolean);
    if (matchIds.length) {
      const placeholders = matchIds.map(() => '?').join(', ');
      const [matches] = await connection.execute(`SELECT id, status FROM matches WHERE id IN (${placeholders}) FOR UPDATE`, matchIds);
      if (matches.some(match => match.status !== 'scheduled')) {
        await connection.rollback();
        return { status: 409, error: 'Solo puedes cambiar los clasificados antes de iniciar un partido de esta llave.' };
      }
      await connection.execute(`DELETE FROM matches WHERE id IN (${placeholders})`, matchIds);
    }
    const currentCount = (previous.qualified || []).length;
    if (requestedIds.length !== currentCount || requestedIds.length < 2 || requestedIds.length > 32) {
      await connection.rollback();
      return { status: 400, error: `Selecciona exactamente ${currentCount} equipos para conservar el tamaño de la llave.` };
    }
    const groups = data.groups.filter(group => group.category === category);
    const criteria = normalizeRankingCriteria(previous.rankingCriteria || previous.schedule?.rankingCriteria);
    const candidateRows = groups.flatMap(group => groupTable(group, criteria).map((team, index) => ({
      ...team, teamId: String(team.id), groupName: group.name, groupPlace: index + 1
    })));
    const candidateMap = new Map(candidateRows.map(team => [team.teamId, team]));
    const selected = requestedIds.map(id => candidateMap.get(id));
    if (selected.some(team => !team)) {
      await connection.rollback();
      return { status: 400, error: 'Los clasificados deben pertenecer a los grupos publicados de esta categoría.' };
    }
    const bracket = buildBracket(category, selected, {
      ...previous.schedule,
      qualifiersPerGroup: previous.qualifiersPerGroup,
      rankingCriteria: criteria
    });
    await syncBracketMatches(connection, bracket);
    await saveBracketDocument(connection, bracket);
    await connection.commit();
    data = await readTournamentData();
    publish();
    return { status: 200, bracket };
  } catch (error) { await connection.rollback(); throw error; }
  finally { connection.release(); }
}

async function editBracketMatch(category, nodeId, body) {
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const [rows] = await connection.execute('SELECT bracket_json AS bracketJson FROM tournament_brackets WHERE tournament_id = ? AND category = ? FOR UPDATE', [TOURNAMENT_ID, category]);
    const bracket = parseBracketJSON(rows[0]?.bracketJson);
    if (!bracket) { await connection.rollback(); return { status: 404, error: 'Todavía no hay llaves creadas para esta categoría.' }; }
    const round = bracket.rounds.find(item => item.matches.some(match => match.id === nodeId));
    const node = round?.matches.find(match => match.id === nodeId);
    if (!node) { await connection.rollback(); return { status: 404, error: 'No se encontró ese cruce.' }; }
    if (body.winnerTeamId !== undefined) {
      const winnerTeamId = String(body.winnerTeamId);
      if (![node.teamA, node.teamB].includes(winnerTeamId) || !node.matchId) { await connection.rollback(); return { status: 400, error: 'El ganador debe ser uno de los equipos del cruce.' }; }
      const [matchRows] = await connection.execute('SELECT status FROM matches WHERE id = ? AND tournament_id = ? FOR UPDATE', [node.matchId, TOURNAMENT_ID]);
      if (matchRows[0]?.status !== 'final') { await connection.rollback(); return { status: 409, error: 'La corrección manual se habilita después de finalizar el partido.' }; }
      const next = node.nextMatchId
        ? bracket.rounds.flatMap(item => item.matches).find(match => match.id === node.nextMatchId) : null;
      if (next?.matchId) {
        const [futureRows] = await connection.execute('SELECT status FROM matches WHERE id = ? FOR UPDATE', [next.matchId]);
        if (futureRows[0] && futureRows[0].status !== 'scheduled') { await connection.rollback(); return { status: 409, error: 'No se puede corregir este ganador porque el partido siguiente ya está en vivo o finalizado.' }; }
      }
      if (next) { next[`team${node.nextSlot}`] = winnerTeamId; next.winnerTeamId = null; }
      node.winnerTeamId = winnerTeamId;
    } else {
      const teamA = String(body.teamA || ''), teamB = String(body.teamB || '');
      if (!teamA || !teamB || teamA === teamB) { await connection.rollback(); return { status: 400, error: 'El cruce necesita dos equipos diferentes.' }; }
      const allowed = new Set((bracket.qualified || []).map(item => String(item.teamId)));
      if (!allowed.has(teamA) || !allowed.has(teamB)) { await connection.rollback(); return { status: 400, error: 'Solo puedes elegir equipos clasificados en esta llave.' }; }
      const teamCategoryRows = await connection.execute('SELECT id FROM teams WHERE tournament_id = ? AND category = ? AND id IN (?, ?)', [TOURNAMENT_ID, category, teamA, teamB]);
      if (teamCategoryRows[0].length !== 2) { await connection.rollback(); return { status: 400, error: 'Los equipos deben pertenecer a esta categoría.' }; }
      if (round.matches.some(other => other.id !== node.id && [other.teamA, other.teamB].some(id => id === teamA || id === teamB))) {
        await connection.rollback(); return { status: 409, error: 'Un equipo no puede aparecer en dos cruces de la misma ronda.' };
      }
      if (node.matchId) {
        const [matchRows] = await connection.execute('SELECT status FROM matches WHERE id = ? AND tournament_id = ? FOR UPDATE', [node.matchId, TOURNAMENT_ID]);
        if (matchRows[0]?.status !== 'scheduled') { await connection.rollback(); return { status: 409, error: 'Solo puedes editar el cruce antes de iniciar el partido.' }; }
      }
      node.teamA = teamA; node.teamB = teamB; node.winnerTeamId = null;
    }
    await syncBracketMatches(connection, bracket);
    await saveBracketDocument(connection, bracket);
    await connection.commit();
    data = await readTournamentData();
    publish();
    return { status: 200, bracket };
  } catch (error) { await connection.rollback(); throw error; }
  finally { connection.release(); }
}

async function deleteBracketCategory(category) {
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const [rows] = await connection.execute('SELECT bracket_json AS bracketJson FROM tournament_brackets WHERE tournament_id = ? AND category = ? FOR UPDATE', [TOURNAMENT_ID, category]);
    const bracket = parseBracketJSON(rows[0]?.bracketJson);
    if (!bracket) { await connection.rollback(); return { status: 404, error: 'No hay una llave para retirar en esa categoría.' }; }
    const ids = bracket.rounds.flatMap(round => round.matches).map(node => node.matchId).filter(Boolean);
    if (ids.length) {
      const placeholders = ids.map(() => '?').join(', ');
      const [matches] = await connection.execute(`SELECT id, status FROM matches WHERE id IN (${placeholders})`, ids);
      if (matches.some(match => match.status !== 'scheduled')) {
        await connection.rollback();
        return { status: 409, error: 'La llave tiene partidos en vivo o finalizados; no se puede retirar para conservar sus resultados.' };
      }
      await connection.execute(`DELETE FROM matches WHERE id IN (${placeholders})`, ids);
    }
    await connection.execute('DELETE FROM tournament_brackets WHERE tournament_id = ? AND category = ?', [TOURNAMENT_ID, category]);
    await connection.commit();
    data = await readTournamentData();
    publish();
    return { status: 200 };
  } catch (error) { await connection.rollback(); throw error; }
  finally { connection.release(); }
}

async function handleAPI(request, response, url) {
  if (url.pathname === '/api/config' && request.method === 'GET') return sendJSON(response, 200, { testMode: LOCAL_TEST_MODE });
  if (url.pathname === '/api/test-login' && request.method === 'POST') {
    const remoteAddress = request.socket.remoteAddress || '';
    const loopback = remoteAddress === '127.0.0.1' || remoteAddress === '::1' || remoteAddress.startsWith('::ffff:127.');
    if (!LOCAL_TEST_MODE || !loopback) return sendJSON(response, 404, { error: 'El acceso de pruebas no está disponible.' });
    const body = await readJSON(request);
    if (!['admin', 'referee'].includes(body.role)) return sendJSON(response, 400, { error: 'Selecciona un panel válido.' });
    if (body.role === 'referee' && !data.setupComplete) return sendJSON(response, 409, { error: 'La mesa de árbitros estará disponible cuando el organizador cree un torneo.' });
    const account = testUsers[body.role];
    if (!account) return sendJSON(response, 503, { error: 'No se pudo preparar el usuario de pruebas.' });
    const secureCookie = process.env.NODE_ENV === 'production' ? '; Secure' : '';
    return sendJSON(response, 200, { role: body.role, name: account.name }, { 'Set-Cookie': startSession(body.role, account.name, secureCookie, account.id) });
  }
  if (url.pathname === '/api/data' && request.method === 'GET') return sendJSON(response, 200, data);
  if (url.pathname === '/api/admin/brackets' && request.method === 'GET') {
    if (!requireRole(request, ['admin'])) return sendJSON(response, 403, { error: 'Se requiere acceso de organizador.' });
    if (!data.setupComplete) return sendJSON(response, 409, { error: 'Primero crea el torneo.' });
    return sendJSON(response, 200, { brackets: data.brackets || [] });
  }
  if (url.pathname === '/api/admin/brackets/generate' && request.method === 'POST') {
    if (!requireRole(request, ['admin'])) return sendJSON(response, 403, { error: 'Se requiere acceso de organizador.' });
    if (!data.setupComplete) return sendJSON(response, 409, { error: 'Primero crea el torneo.' });
    const result = await generateBracketForCategory(await readJSON(request));
    return sendJSON(response, result.status, result.error ? { error: result.error } : result);
  }
  const bracketQualifiersPath = url.pathname.match(/^\/api\/admin\/brackets\/([^/]+)\/qualifiers$/);
  if (bracketQualifiersPath && request.method === 'PUT') {
    if (!requireRole(request, ['admin'])) return sendJSON(response, 403, { error: 'Se requiere acceso de organizador.' });
    const result = await updateBracketQualifiers(decodeURIComponent(bracketQualifiersPath[1]), await readJSON(request));
    return sendJSON(response, result.status, result.error ? { error: result.error } : result);
  }
  const bracketMatchPath = url.pathname.match(/^\/api\/admin\/brackets\/([^/]+)\/matches\/([^/]+)$/);
  if (bracketMatchPath && request.method === 'PUT') {
    if (!requireRole(request, ['admin'])) return sendJSON(response, 403, { error: 'Se requiere acceso de organizador.' });
    const category = decodeURIComponent(bracketMatchPath[1]);
    const result = await editBracketMatch(category, decodeURIComponent(bracketMatchPath[2]), await readJSON(request));
    return sendJSON(response, result.status, result.error ? { error: result.error } : result);
  }
  const bracketPath = url.pathname.match(/^\/api\/admin\/brackets\/([^/]+)$/);
  if (bracketPath && request.method === 'DELETE') {
    if (!requireRole(request, ['admin'])) return sendJSON(response, 403, { error: 'Se requiere acceso de organizador.' });
    const result = await deleteBracketCategory(decodeURIComponent(bracketPath[1]));
    return sendJSON(response, result.status, result.error ? { error: result.error } : result);
  }
  if (url.pathname === '/api/events' && request.method === 'GET') return handleEvents(request, response);
  if (url.pathname === '/api/admin/tournament' && request.method === 'POST') {
    if (!requireRole(request, ['admin'])) return sendJSON(response, 403, { error: 'Se requiere acceso de organizador.' });
    if (data.setupComplete) return sendJSON(response, 409, { error: 'Ya hay un torneo creado. Elimínalo primero para iniciar otro.' });
    const result = await createTournament(await readJSON(request));
    return sendJSON(response, result.status, result.error ? { error: result.error } : result);
  }
  if (url.pathname === '/api/admin/tournament/days' && request.method === 'POST') {
    if (!requireRole(request, ['admin'])) return sendJSON(response, 403, { error: 'Se requiere acceso de organizador.' });
    if (!data.setupComplete) return sendJSON(response, 409, { error: 'Primero crea el torneo.' });
    const body = await readJSON(request);
    const day = String(body.day || '').trim();
    if (!isCalendarDate(day)) return sendJSON(response, 400, { error: 'Selecciona una fecha válida.' });
    const days = normalizeTournamentDays(data.tournamentSettings?.days || []);
    if (days.includes(day)) return sendJSON(response, 200, { data, added: false });
    if (days.length >= 100) return sendJSON(response, 400, { error: 'El torneo ya tiene el máximo de 100 fechas.' });
    days.push(day);
    days.sort();
    await pool.execute('UPDATE tournaments SET tournament_days = ? WHERE id = ?', [JSON.stringify(days), TOURNAMENT_ID]);
    data = await readTournamentData();
    publish();
    return sendJSON(response, 200, { data, added: true });
  }
  const deleteTournamentDay = url.pathname.match(/^\/api\/admin\/tournament\/days\/(\d{4}-\d{2}-\d{2})$/);
  if (deleteTournamentDay && request.method === 'DELETE') {
    if (!requireRole(request, ['admin'])) return sendJSON(response, 403, { error: 'Se requiere acceso de organizador.' });
    if (!data.setupComplete) return sendJSON(response, 409, { error: 'Primero crea el torneo.' });
    const day = decodeURIComponent(deleteTournamentDay[1]);
    if (!isCalendarDate(day)) return sendJSON(response, 400, { error: 'La fecha no es válida.' });
    const days = normalizeTournamentDays(data.tournamentSettings?.days || []);
    if (!days.includes(day)) return sendJSON(response, 404, { error: 'La fecha no está registrada en este torneo.' });
    if (days.length <= 1) return sendJSON(response, 409, { error: 'El torneo debe conservar al menos una fecha.' });
    const [[matchesUsingDay]] = await pool.execute(
      'SELECT COUNT(*) AS total FROM matches WHERE tournament_id = ? AND scheduled_date = ?',
      [TOURNAMENT_ID, day]
    );
    const [[sessionsUsingDay]] = await pool.execute(
      'SELECT COUNT(*) AS total FROM tournament_group_configurations WHERE tournament_id = ? AND session_date = ?',
      [TOURNAMENT_ID, day]
    );
    if (Number(matchesUsingDay.total) || Number(sessionsUsingDay.total)) {
      return sendJSON(response, 409, { error: 'Esta fecha está asignada a partidos o jornadas. Cambia primero esas fechas y vuelve a intentarlo.' });
    }
    const updatedDays = days.filter(item => item !== day);
    await pool.execute('UPDATE tournaments SET tournament_days = ? WHERE id = ?', [JSON.stringify(updatedDays), TOURNAMENT_ID]);
    data = await readTournamentData();
    publish();
    return sendJSON(response, 200, { data });
  }
  if (url.pathname === '/api/admin/tournament' && request.method === 'DELETE') {
    if (!requireRole(request, ['admin'])) return sendJSON(response, 403, { error: 'Se requiere acceso de organizador.' });
    if (!data.setupComplete) return sendJSON(response, 409, { error: 'No hay un torneo creado para eliminar.' });
    return sendJSON(response, 200, { data: await resetTournament() });
  }
  if (url.pathname === '/api/register' && request.method === 'POST' && !data.setupComplete) return sendJSON(response, 409, { error: 'Los árbitros podrán registrarse cuando el organizador cree un torneo.' });
  if (url.pathname === '/api/admin/groups/draft' && request.method === 'GET') {
    if (!requireRole(request, ['admin'])) return sendJSON(response, 403, { error: 'Se requiere acceso de organizador.' });
    if (!data.setupComplete) return sendJSON(response, 409, { error: 'Primero crea el torneo.' });
    const assignments = await readGroupDraftAssignments();
    const [tournamentRows] = await pool.execute('SELECT name FROM tournaments WHERE id = ?', [TOURNAMENT_ID]);
    return sendJSON(response, 200, { assignments, configurations: await readGroupDraftConfigurations(assignments), tournamentName: tournamentRows[0]?.name || 'TorneoEnVivo' });
  }
  if (url.pathname === '/api/admin/groups/config' && request.method === 'PUT') {
    if (!requireRole(request, ['admin'])) return sendJSON(response, 403, { error: 'Se requiere acceso de organizador.' });
    if (!data.setupComplete) return sendJSON(response, 409, { error: 'Primero crea el torneo.' });
    const result = await saveGroupConfiguration(await readJSON(request));
    return sendJSON(response, result.status, result.error ? { error: result.error } : result);
  }
  if (url.pathname === '/api/admin/groups/generate' && request.method === 'POST') {
    if (!requireRole(request, ['admin'])) return sendJSON(response, 403, { error: 'Se requiere acceso de organizador.' });
    if (!data.setupComplete) return sendJSON(response, 409, { error: 'Primero crea el torneo.' });
    const body = await readJSON(request);
    const result = await generateRandomGroups(body.category, Number(body.groupCount), body.teamIds);
    return sendJSON(response, result.status, result.error ? { error: result.error } : { assignments: result.assignments });
  }
  if (url.pathname === '/api/admin/groups/draft' && request.method === 'PUT') {
    if (!requireRole(request, ['admin'])) return sendJSON(response, 403, { error: 'Se requiere acceso de organizador.' });
    if (!data.setupComplete) return sendJSON(response, 409, { error: 'Primero crea el torneo.' });
    const body = await readJSON(request);
    const result = await saveGroupDraftAssignments(String(body.category || ''), body.assignments);
    return sendJSON(response, result.status, result.error ? { error: result.error } : { assignments: result.assignments });
  }
  if (url.pathname === '/api/admin/groups/publish' && request.method === 'POST') {
    if (!requireRole(request, ['admin'])) return sendJSON(response, 403, { error: 'Se requiere acceso de organizador.' });
    if (!data.setupComplete) return sendJSON(response, 409, { error: 'Primero crea el torneo.' });
    const body = await readJSON(request);
    const result = await publishGroupDraft(String(body.category || ''));
    return sendJSON(response, result.status, result.error ? { error: result.error } : { data: result.data, assignments: result.assignments });
  }
  const groupPublicationPath = url.pathname.match(/^\/api\/admin\/groups\/publication\/([^/]+)$/);
  if (groupPublicationPath && request.method === 'DELETE') {
    if (!requireRole(request, ['admin'])) return sendJSON(response, 403, { error: 'Se requiere acceso de organizador.' });
    if (!data.setupComplete) return sendJSON(response, 409, { error: 'Primero crea el torneo.' });
    const category = decodeURIComponent(groupPublicationPath[1]);
    if (!VALID_CATEGORIES.has(category)) return sendJSON(response, 400, { error: 'Selecciona una categoría válida.' });
    const [[activeBracket]] = await pool.execute('SELECT category FROM tournament_brackets WHERE tournament_id = ? AND category = ? LIMIT 1', [TOURNAMENT_ID, category]);
    if (activeBracket) return sendJSON(response, 409, { error: `Retira primero las llaves de ${category} para quitar sus grupos publicados.` });
    const [[startedFixtures]] = await pool.execute(`SELECT COUNT(*) AS total FROM matches m JOIN teams t ON t.id = m.team_a_id WHERE m.tournament_id = ? AND m.id LIKE 'grp-%' AND t.category = ? AND (m.status <> 'scheduled' OR m.is_walkover = TRUE)`, [TOURNAMENT_ID, category]);
    if (Number(startedFixtures.total) > 0) return sendJSON(response, 409, { error: 'No puedes retirar grupos después de iniciar o marcar un partido W.' });
    await pool.execute(`DELETE m FROM matches m JOIN teams t ON t.id = m.team_a_id LEFT JOIN match_sets s ON s.match_id = m.id WHERE m.tournament_id = ? AND m.id LIKE 'grp-%' AND t.category = ? AND m.status = 'scheduled' AND m.is_walkover = FALSE AND s.match_id IS NULL`, [TOURNAMENT_ID, category]);
    await pool.execute("DELETE FROM tournament_group_assignments WHERE tournament_id = ? AND publication_state = 'published' AND category = ?", [TOURNAMENT_ID, category]);
    await pool.execute("DELETE FROM tournament_group_configurations WHERE tournament_id = ? AND publication_state = 'published' AND category = ?", [TOURNAMENT_ID, category]);
    data = await readTournamentData();
    publish();
    return sendJSON(response, 200, { data, assignments: await readGroupDraftAssignments() });
  }
  if (url.pathname === '/api/admin/score-undo-requests' && request.method === 'GET') {
    if (!requireRole(request, ['admin'])) return sendJSON(response, 403, { error: 'Se requiere acceso de organizador.' });
    const [requests] = await pool.execute(
      `SELECT r.id, r.match_id AS matchId, r.referee_user_id AS refereeId, u.display_name AS refereeName,
              m.team_a_id AS teamA, m.team_b_id AS teamB, r.requested_at AS requestedAt
         FROM score_undo_requests r
         JOIN users u ON u.id = r.referee_user_id JOIN matches m ON m.id = r.match_id
        WHERE r.tournament_id = ? AND r.status = 'pending' ORDER BY r.requested_at, r.id`, [TOURNAMENT_ID]
    );
    return sendJSON(response, 200, { requests: requests.map(item => ({ ...item, id: String(item.id), matchId: String(item.matchId), refereeId: String(item.refereeId) })) });
  }
  const undoDecision = url.pathname.match(/^\/api\/admin\/score-undo-requests\/(\d+)\/(approve|reject)$/);
  if (undoDecision && request.method === 'POST') {
    const session = requestSession(request);
    if (!session || session.role !== 'admin') return sendJSON(response, 403, { error: 'Se requiere acceso de organizador.' });
    const [[requestRow]] = await pool.execute("SELECT id, match_id AS matchId, referee_user_id AS refereeId FROM score_undo_requests WHERE id = ? AND tournament_id = ? AND status = 'pending' LIMIT 1", [undoDecision[1], TOURNAMENT_ID]);
    if (!requestRow) return sendJSON(response, 404, { error: 'La solicitud ya fue atendida o no existe.' });
    if (undoDecision[2] === 'reject') {
      await pool.execute("UPDATE score_undo_requests SET status = 'rejected', responded_at = CURRENT_TIMESTAMP, responded_by = ? WHERE id = ? AND status = 'pending'", [session.userId, requestRow.id]);
      publish({ type: 'score-undo-response', matchId: String(requestRow.matchId), approved: false });
      return sendJSON(response, 200, { ok: true });
    }
    const undo = await recordPoint(String(requestRow.matchId), null, requestRow.refereeId, 'undo');
    if (undo.error) return sendJSON(response, undo.status, { error: undo.error });
    await pool.execute("UPDATE score_undo_requests SET status = 'approved', responded_at = CURRENT_TIMESTAMP, responded_by = ? WHERE id = ? AND status = 'pending'", [session.userId, requestRow.id]);
    publish({ type: 'score-undo-response', matchId: String(requestRow.matchId), approved: true });
    return sendJSON(response, 200, { ok: true, data });
  }
  if (url.pathname === '/api/admin/referees' && request.method === 'GET') {
    if (!requireRole(request, ['admin'])) return sendJSON(response, 403, { error: 'Se requiere acceso de organizador.' });
    if (!data.setupComplete) return sendJSON(response, 409, { error: 'Primero crea el torneo.' });
    const [referees] = await pool.execute(
      `SELECT u.id, u.email, u.display_name AS name, u.is_active AS isActive, u.created_at AS createdAt,
              COUNT(e.id) AS scoreEvents
         FROM users u LEFT JOIN score_events e ON e.referee_user_id = u.id
        WHERE u.role = 'referee' GROUP BY u.id, u.email, u.display_name, u.is_active, u.created_at
        ORDER BY u.is_active DESC, u.display_name, u.id`
    );
    return sendJSON(response, 200, { referees: referees.map(user => ({ ...user, id: String(user.id), isActive: Boolean(user.isActive), scoreEvents: Number(user.scoreEvents) })) });
  }
  if (url.pathname === '/api/admin/account' && request.method === 'GET') {
    const session = requestSession(request);
    if (session?.role !== 'admin') return sendJSON(response, 403, { error: 'Se requiere acceso de organizador.' });
    const [[organizer]] = await pool.execute(
      "SELECT username, email FROM users WHERE id = ? AND role = 'organizer' AND is_active = TRUE LIMIT 1", [session.userId]
    );
    if (!organizer) return sendJSON(response, 404, { error: 'No se encontró la cuenta del organizador.' });
    return sendJSON(response, 200, { username: organizer.username || '', email: organizer.email || '', emailConfigured: emailProviderReady() });
  }
  if (url.pathname === '/api/admin/account/request' && request.method === 'POST') {
    const session = requestSession(request);
    if (session?.role !== 'admin') return sendJSON(response, 403, { error: 'Se requiere acceso de organizador.' });
    const origin = request.headers.origin;
    try {
      if (!origin || new URL(origin).host.toLowerCase() !== String(request.headers.host || '').toLowerCase()) {
        return sendJSON(response, 403, { error: 'La solicitud debe originarse en esta misma página.' });
      }
    } catch (_) { return sendJSON(response, 403, { error: 'La solicitud debe originarse en esta misma página.' }); }
    const userId = Number(session.userId);
    const rateKey = `account-code|${userId}`;
    const lastRequestAt = organizerCodeRequests.get(rateKey) || 0;
    if (Date.now() - lastRequestAt < 60 * 1000) return sendJSON(response, 429, { error: 'Espera un minuto antes de solicitar otro código.' });
    if (!emailProviderReady()) return sendJSON(response, 503, { error: 'El envío de correo aún no está configurado. La organización debe configurar RESEND_API_KEY y EMAIL_FROM en Render.' });
    const body = await readJSON(request);
    const [[organizer]] = await pool.execute(
      `SELECT id, username, email, password_salt, password_hash
         FROM users WHERE id = ? AND role = 'organizer' AND is_active = TRUE LIMIT 1`, [userId]
    );
    if (!organizer) return sendJSON(response, 404, { error: 'No se encontró la cuenta del organizador.' });
    const currentPassword = typeof body.currentPassword === 'string' ? body.currentPassword : '';
    const currentValid = await verifyPassword(currentPassword, { salt: organizer.password_salt, hash: organizer.password_hash });
    if (!currentValid) return sendJSON(response, 401, { error: 'La contraseña actual no es correcta.' });
    const username = typeof body.username === 'string' ? body.username.trim() : '';
    const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
    const newPassword = typeof body.newPassword === 'string' ? body.newPassword : '';
    const confirmPassword = typeof body.confirmPassword === 'string' ? body.confirmPassword : '';
    if (username.length < 3 || username.length > 64) return sendJSON(response, 400, { error: 'El usuario debe tener entre 3 y 64 caracteres.' });
    if (email.length > 120 || !EMAIL_PATTERN.test(email)) return sendJSON(response, 400, { error: 'Escribe un correo electrónico válido para el organizador.' });
    if (newPassword || confirmPassword) {
      if (newPassword.length < 12 || newPassword.length > 128) return sendJSON(response, 400, { error: 'La nueva contraseña debe tener entre 12 y 128 caracteres.' });
      if (newPassword !== confirmPassword) return sendJSON(response, 400, { error: 'Las nuevas contraseñas no coinciden.' });
    }
    const changed = username !== organizer.username || email !== (organizer.email || '') || Boolean(newPassword);
    if (!changed) return sendJSON(response, 400, { error: 'No hay cambios nuevos para confirmar.' });
    const [usernameConflict] = await pool.execute('SELECT id FROM users WHERE username = ? AND id <> ? LIMIT 1', [username, userId]);
    if (usernameConflict.length) return sendJSON(response, 409, { error: 'Ese nombre de usuario ya está en uso.' });
    const [emailConflict] = await pool.execute('SELECT id FROM users WHERE email = ? AND id <> ? LIMIT 1', [email, userId]);
    if (emailConflict.length) return sendJSON(response, 409, { error: 'Ese correo ya está asociado a otra cuenta.' });
    const destination = organizer.email || email;
    const challenge = {
      userId, username, email, stage: organizer.email && organizer.email.toLowerCase() !== email ? 'old_email' : 'apply',
      password: null, expiresAt: 0, attempts: 0
    };
    if (newPassword) challenge.password = await hashPassword(newPassword);
    try {
      await emailOrganizerCode(challenge, destination, 'Alguien solicitó cambiar los datos de acceso del organizador.');
    } catch (error) {
      return sendJSON(response, error.statusCode || 503, { error: error.message || 'No se pudo enviar el código.' });
    }
    organizerEmailChallenges.set(userId, challenge);
    organizerCodeRequests.set(rateKey, Date.now());
    return sendJSON(response, 200, { ok: true, emailMasked: maskEmail(destination) });
  }
  if (url.pathname === '/api/admin/account/confirm' && request.method === 'POST') {
    const session = requestSession(request);
    if (session?.role !== 'admin') return sendJSON(response, 403, { error: 'Se requiere acceso de organizador.' });
    const origin = request.headers.origin;
    try {
      if (!origin || new URL(origin).host.toLowerCase() !== String(request.headers.host || '').toLowerCase()) {
        return sendJSON(response, 403, { error: 'La solicitud debe originarse en esta misma página.' });
      }
    } catch (_) { return sendJSON(response, 403, { error: 'La solicitud debe originarse en esta misma página.' }); }
    const userId = Number(session.userId);
    const challenge = organizerEmailChallenges.get(userId);
    if (!challenge || challenge.expiresAt < Date.now()) {
      organizerEmailChallenges.delete(userId);
      return sendJSON(response, 410, { error: 'El código venció o ya no está activo. Solicita uno nuevo.' });
    }
    if (challenge.attempts >= 5) {
      organizerEmailChallenges.delete(userId);
      return sendJSON(response, 429, { error: 'Se agotaron los intentos. Solicita un código nuevo.' });
    }
    const body = await readJSON(request);
    const providedCode = typeof body.code === 'string' ? body.code.trim() : '';
    if (!/^\d{6}$/.test(providedCode) || !constantTimeEqual(hashEmailCode(providedCode), challenge.codeHash)) {
      challenge.attempts++;
      return sendJSON(response, 400, { error: 'El código no es válido. Revisa el correo e inténtalo otra vez.' });
    }
    if (challenge.stage === 'old_email') {
      challenge.stage = 'apply';
      try {
        await emailOrganizerCode(challenge, challenge.email, 'Confirma que tienes acceso al nuevo correo del organizador.');
      } catch (error) {
        organizerEmailChallenges.delete(userId);
        return sendJSON(response, error.statusCode || 503, { error: error.message || 'No se pudo verificar el nuevo correo. Solicita el cambio de nuevo.' });
      }
      return sendJSON(response, 200, { nextStep: 'new_email', emailMasked: maskEmail(challenge.email) });
    }
    try {
      const [result] = await pool.execute(
        `UPDATE users SET username = ?, email = ?,
           password_salt = COALESCE(?, password_salt), password_hash = COALESCE(?, password_hash)
          WHERE id = ? AND role = 'organizer' AND is_active = TRUE`,
        [challenge.username, challenge.email, challenge.password?.salt || null, challenge.password?.hash || null, userId]
      );
      if (!result.affectedRows) return sendJSON(response, 404, { error: 'No se encontró la cuenta del organizador.' });
    } catch (error) {
      if (error.code === 'ER_DUP_ENTRY') return sendJSON(response, 409, { error: 'El usuario o correo ya está asociado a otra cuenta.' });
      throw error;
    }
    organizerEmailChallenges.delete(userId);
    for (const [token, activeSession] of sessions) if (Number(activeSession.userId) === userId) sessions.delete(token);
    const secureCookie = process.env.NODE_ENV === 'production' ? '; Secure' : '';
    return sendJSON(response, 200, { ok: true, username: challenge.username, email: challenge.email }, {
      'Set-Cookie': startSession('admin', challenge.username, secureCookie, userId)
    });
  }
  const refereeMatch = url.pathname.match(/^\/api\/admin\/referees\/(\d+)$/);
  if (refereeMatch && request.method === 'DELETE') {
    if (!requireRole(request, ['admin'])) return sendJSON(response, 403, { error: 'Se requiere acceso de organizador.' });
    if (!data.setupComplete) return sendJSON(response, 409, { error: 'Primero crea el torneo.' });
    const [result] = await pool.execute("UPDATE users SET is_active = FALSE WHERE id = ? AND role = 'referee' AND is_active = TRUE", [refereeMatch[1]]);
    if (!result.affectedRows) return sendJSON(response, 404, { error: 'No se encontró un árbitro activo con ese ID.' });
    for (const [token, session] of sessions) if (String(session.userId) === refereeMatch[1]) sessions.delete(token);
    return sendJSON(response, 200, { ok: true, id: refereeMatch[1] });
  }
  const refereeActivation = url.pathname.match(/^\/api\/admin\/referees\/(\d+)$/);
  if (refereeActivation && request.method === 'POST') {
    if (!requireRole(request, ['admin'])) return sendJSON(response, 403, { error: 'Se requiere acceso de organizador.' });
    if (!data.setupComplete) return sendJSON(response, 409, { error: 'Primero crea el torneo.' });
    const [result] = await pool.execute("UPDATE users SET is_active = TRUE WHERE id = ? AND role = 'referee' AND is_active = FALSE", [refereeActivation[1]]);
    if (!result.affectedRows) return sendJSON(response, 404, { error: 'No se encontró un árbitro desactivado con ese ID.' });
    return sendJSON(response, 200, { ok: true, id: refereeActivation[1] });
  }
  if (url.pathname === '/api/me' && request.method === 'GET') {
    const session = requestSession(request);
    if (session?.role === 'referee' && !data.setupComplete) {
      const token = sessionToken(request);
      if (token) sessions.delete(token);
      return sendJSON(response, 401, { error: 'No hay un torneo activo para los árbitros.' });
    }
    return session ? sendJSON(response, 200, { role: session.role, name: session.name }) : sendJSON(response, 401, { error: 'No hay una sesión activa.' });
  }
  const secureCookie = process.env.NODE_ENV === 'production' ? '; Secure' : '';
  if (LOCAL_TEST_MODE && (url.pathname === '/api/register' || url.pathname === '/api/login')) return sendJSON(response, 404, { error: 'El acceso normal está desactivado durante las pruebas locales.' });
  if (url.pathname === '/api/register' && request.method === 'POST') {
    const body = await readJSON(request);
    if (body.role !== 'referee') return sendJSON(response, 403, { error: 'Solo los árbitros pueden crear una cuenta.' });
    const inviteCode = process.env.REFEREE_INVITE_CODE || '';
    if (inviteCode.length < 8) return sendJSON(response, 403, { error: 'El registro de árbitros aún no está habilitado por la organización.' });
    const key = attemptKey(request, 'register', 'invite');
    if (isBlocked(key)) return sendJSON(response, 429, { error: 'Demasiados intentos. Espera unos minutos e inténtalo de nuevo.' });
    if (!constantTimeEqual(body.inviteCode, inviteCode)) { registerFailure(key); return sendJSON(response, 403, { error: 'El código de invitación no es válido.' }); }
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    const email = typeof body.identifier === 'string' ? body.identifier.trim().toLowerCase() : '';
    const password = typeof body.password === 'string' ? body.password : '';
    if (name.length < 2 || name.length > 60) return sendJSON(response, 400, { error: 'Escribe tu nombre completo (entre 2 y 60 caracteres).' });
    if (email.length > 120 || !EMAIL_PATTERN.test(email)) return sendJSON(response, 400, { error: 'Escribe un correo electrónico válido.' });
    if (password.length < 8 || password.length > 128) return sendJSON(response, 400, { error: 'La clave debe tener entre 8 y 128 caracteres.' });
    const [[countRow]] = await pool.execute("SELECT COUNT(*) AS total FROM users WHERE role = 'referee'");
    if (Number(countRow.total) >= MAX_REFEREES) return sendJSON(response, 409, { error: 'Se alcanzó el límite de árbitros registrados.' });
    const [existing] = await pool.execute("SELECT id FROM users WHERE role = 'referee' AND email = ? LIMIT 1", [email]);
    if (existing.length) return sendJSON(response, 409, { error: 'Ya existe una cuenta de árbitro con ese correo.' });
    const credentials = await hashPassword(password);
    let userId;
    try {
      const [result] = await pool.execute(
        `INSERT INTO users (role, email, display_name, password_algorithm, password_salt, password_hash)
         VALUES ('referee', ?, ?, 'scrypt', ?, ?)`,
        [email, name, credentials.salt, credentials.hash]
      );
      userId = result.insertId;
    } catch (error) {
      if (error.code === 'ER_DUP_ENTRY') return sendJSON(response, 409, { error: 'Ya existe una cuenta de árbitro con ese correo.' });
      throw error;
    }
    failedAttempts.delete(key);
    return sendJSON(response, 201, { role: 'referee', name }, { 'Set-Cookie': startSession('referee', name, secureCookie, userId) });
  }
  if (url.pathname === '/api/login' && request.method === 'POST') {
    const body = await readJSON(request);
    const role = body.role;
    if (role !== 'admin' && role !== 'referee') return sendJSON(response, 400, { error: 'Tipo de acceso no válido.' });
    if (role === 'referee' && !data.setupComplete) return sendJSON(response, 409, { error: 'La mesa de árbitros estará disponible cuando el organizador cree un torneo.' });
    const identifier = typeof body.identifier === 'string' ? body.identifier.trim() : '';
    const password = typeof body.password === 'string' ? body.password : '';
    const key = attemptKey(request, role, identifier);
    if (isBlocked(key)) return sendJSON(response, 429, { error: 'Demasiados intentos. Espera unos minutos e inténtalo de nuevo.' });
    if (password.length > 128) return sendJSON(response, 401, { error: 'Credenciales no válidas.' });
    let sessionName = null;
    let sessionUserId = null;
    if (role === 'admin') {
      const [organizers] = await pool.execute(
        `SELECT id, display_name, password_salt, password_hash
           FROM users WHERE role = 'organizer' AND username = ? AND is_active = TRUE LIMIT 1`,
        [identifier]
      );
      const organizer = organizers[0];
      const valid = await verifyPassword(password, organizer ? { salt: organizer.password_salt, hash: organizer.password_hash } : dummyRecord);
      if (organizer && valid) { sessionName = organizer.display_name; sessionUserId = organizer.id; }
    } else {
      const [referees] = await pool.execute(
        `SELECT id, display_name, password_salt, password_hash
           FROM users WHERE role = 'referee' AND email = ? AND is_active = TRUE LIMIT 1`,
        [identifier.toLowerCase()]
      );
      const referee = referees[0];
      const valid = await verifyPassword(password, referee ? { salt: referee.password_salt, hash: referee.password_hash } : dummyRecord);
      if (referee && valid) { sessionName = referee.display_name; sessionUserId = referee.id; }
    }
    if (!sessionName) { registerFailure(key); return sendJSON(response, 401, { error: 'Credenciales no válidas.' }); }
    failedAttempts.delete(key);
    return sendJSON(response, 200, { role, name: sessionName }, { 'Set-Cookie': startSession(role, sessionName, secureCookie, sessionUserId) });
  }
  if (url.pathname === '/api/logout' && request.method === 'POST') {
    const token = sessionToken(request);
    if (token) sessions.delete(token);
    return sendJSON(response, 200, { ok: true }, { 'Set-Cookie': `${SESSION_COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0` });
  }
  if (url.pathname === '/api/data' && request.method === 'PUT') {
    if (!requireRole(request, ['admin'])) return sendJSON(response, 403, { error: 'Se requiere acceso de organizador.' });
    const candidate = await readJSON(request);
    const protectedBracketMatchIds = (data.brackets || []).flatMap(bracket => bracket.rounds.flatMap(round => round.matches.map(match => match.matchId).filter(Boolean)));
    if (protectedBracketMatchIds.some(id => !candidate.matches.some(match => String(match.id) === String(id)))) {
      return sendJSON(response, 409, { error: 'No se puede eliminar un partido de llave desde Partidos. Administra el cuadro en la pestaña Llaves para conservar sus enlaces y resultados.' });
    }
    for (const bracket of data.brackets || []) {
      const participants = new Set((bracket.qualified || []).map(team => String(team.teamId)));
      const proposedTeams = new Map(candidate.teams.map(team => [String(team.id), team]));
      if ([...participants].some(id => !proposedTeams.has(id) || proposedTeams.get(id).category !== bracket.category)) {
        return sendJSON(response, 409, { error: 'No se puede quitar ni cambiar de categoría a un equipo clasificado. Retira primero la llave desde su pestaña.' });
      }
      for (const node of bracket.rounds.flatMap(round => round.matches)) {
        if (node.matchId && candidate.matches.find(match => String(match.id) === String(node.matchId))?.round !== node.round) {
          return sendJSON(response, 409, { error: 'La etapa de un partido de llave no se puede cambiar desde Partidos. Conserva sus cruces en la pestaña Llaves.' });
        }
      }
    }
    const validationError = validateData(candidate);
    if (validationError) return sendJSON(response, 400, { error: validationError });
    await writeTournamentData(candidate);
    return sendJSON(response, 200, data);
  }
  if (url.pathname === '/api/score/undo-request' && request.method === 'POST') {
    if (!requireRole(request, ['referee'])) return sendJSON(response, 403, { error: 'Solo una sesión de árbitro puede solicitar revertir un cambio.' });
    const session = requestSession(request), body = await readJSON(request), matchId = String(body.matchId || '');
    if (!data.matches.some(match => String(match.id) === matchId && match.undoAvailable)) return sendJSON(response, 409, { error: 'No hay un cambio reciente para solicitar.' });
    const [[pending]] = await pool.execute("SELECT id FROM score_undo_requests WHERE tournament_id = ? AND match_id = ? AND status = 'pending' LIMIT 1", [TOURNAMENT_ID, matchId]);
    if (pending) return sendJSON(response, 409, { error: 'Ya hay una solicitud pendiente para este partido.' });
    await pool.execute("INSERT INTO score_undo_requests (tournament_id, match_id, referee_user_id) VALUES (?, ?, ?)", [TOURNAMENT_ID, matchId, session.userId]);
    publish({ type: 'score-undo-request', matchId });
    return sendJSON(response, 200, { ok: true });
  }
  if (url.pathname === '/api/score' && request.method === 'POST') {
    if (!requireRole(request, ['referee'])) return sendJSON(response, 403, { error: 'Solo una sesión de árbitro puede cambiar el marcador.' });
    if (!data.setupComplete) return sendJSON(response, 409, { error: 'No hay un torneo activo para registrar puntos.' });
    const body = await readJSON(request);
    const session = requestSession(request);
    const matchId = String(body.matchId || '');
    if (scoreRequestsInProgress.has(matchId)) {
      return sendJSON(response, 409, { error: 'Ya se está guardando un cambio para este partido. Espera un momento y vuelve a intentar.' });
    }
    scoreRequestsInProgress.add(matchId);
    try {
      if (body.action === 'walkover' || body.action === 'walkover-clear') {
        const connection = await pool.getConnection();
        let round = '';
        try {
          await connection.beginTransaction();
          const [rows] = await connection.execute(
            'SELECT id, team_a_id AS teamA, team_b_id AS teamB, round, category, is_walkover AS isWalkover, walkover_winner_team_id AS walkoverWinnerTeamId FROM matches WHERE id = ? AND tournament_id = ? FOR UPDATE',
            [matchId, TOURNAMENT_ID]
          );
          const match = rows[0];
          if (!match) { await connection.rollback(); return sendJSON(response, 404, { error: 'No se encontró el partido.' }); }
          round = match.round;
          if (body.action === 'walkover-clear') {
            if (!match.isWalkover || round !== 'group') {
              await connection.rollback();
              return sendJSON(response, 409, { error: 'Solo puedes quitar una marca W de grupos; revisa las llaves si el resultado ya avanzó.' });
            }
            await connection.execute(
              'UPDATE matches SET is_walkover = FALSE, walkover_winner_team_id = NULL, status = ?, status_override = FALSE WHERE id = ? AND tournament_id = ?',
              ['scheduled', matchId, TOURNAMENT_ID]
            );
          } else {
            const winnerTeamId = String(body.winnerTeamId || '');
            if (![String(match.teamA), String(match.teamB)].includes(winnerTeamId)) {
              await connection.rollback();
              return sendJSON(response, 400, { error: 'Selecciona cuál de los dos equipos ganó por W.' });
            }
            if (match.isWalkover && String(match.walkoverWinnerTeamId || '') !== winnerTeamId && round !== 'group') {
              const [bracketRows] = await connection.execute(
                'SELECT bracket_json AS bracketJson FROM tournament_brackets WHERE tournament_id = ? AND category = ? FOR UPDATE',
                [TOURNAMENT_ID, match.category]
              );
              const bracket = parseBracketJSON(bracketRows[0]?.bracketJson);
              const node = bracket?.rounds.flatMap(item => item.matches).find(item => item.matchId === String(matchId));
              const nextMatch = node?.nextMatchId
                ? bracket.rounds.flatMap(item => item.matches).find(item => item.id === node.nextMatchId) : null;
              if (nextMatch?.matchId) {
                const [[future]] = await connection.execute(
                  'SELECT status, (SELECT COUNT(*) FROM match_sets WHERE match_id = matches.id) AS setCount FROM matches WHERE id = ? AND tournament_id = ? FOR UPDATE',
                  [nextMatch.matchId, TOURNAMENT_ID]
                );
                if (future && (future.status !== 'scheduled' || Number(future.setCount) > 0)) {
                  await connection.rollback();
                  return sendJSON(response, 409, { error: 'No se puede cambiar el ganador por W porque el siguiente partido ya comenzó.' });
                }
              }
            }
            if (!match.isWalkover) {
              const [[scoreRows]] = await connection.execute('SELECT COUNT(*) AS total FROM match_sets WHERE match_id = ?', [matchId]);
              if (Number(scoreRows.total)) {
                await connection.rollback();
                return sendJSON(response, 409, { error: 'No se puede asignar W después de iniciar el marcador.' });
              }
            }
            await connection.execute(
              'UPDATE matches SET is_walkover = TRUE, walkover_winner_team_id = ?, status = ?, status_override = TRUE WHERE id = ? AND tournament_id = ?',
              [winnerTeamId, 'final', matchId, TOURNAMENT_ID]
            );
          }
          await connection.commit();
        } catch (error) {
          await connection.rollback();
          throw error;
        } finally { connection.release(); }
        const bracketChanged = body.action === 'walkover' && round !== 'group' ? await advanceBracketMatch(matchId) : false;
        if (!bracketChanged) data = await readTournamentData();
        publish();
        if (body.action === 'walkover') setImmediate(() => notifyOrganizerMatchFinished(matchId).catch(error => console.error(`No se pudo preparar el aviso del partido ${matchId}: ${error.message}`)));
        return sendJSON(response, 200, { data });
      }
      await refreshAutomaticMatchStatus(matchId);
      const result = await recordPoint(matchId, body.side, session.userId, body.action || 'add', { pointsA: body.pointsA, pointsB: body.pointsB });
      if (result.error) return sendJSON(response, result.status, { error: result.error });
      return sendJSON(response, 200, result.data ? { data: result.data } : { scoreUpdate: result.scoreUpdate });
    } finally {
      scoreRequestsInProgress.delete(matchId);
    }
  }
  return sendJSON(response, 404, { error: 'Ruta no encontrada.' });
}

const contentTypes = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp'
};
const publicFiles = new Set(['index.html', 'styles.css', 'auth.css', 'app.js', 'logo-torneoenvivo.svg']);

const server = http.createServer(async (request, response) => {
  const url = new URL(request.url, `http://${request.headers.host || 'localhost'}`);
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('Referrer-Policy', 'same-origin');
  try {
    if (url.pathname.startsWith('/api/')) return await handleAPI(request, response, url);
    const requested = url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname.slice(1));
    const file = path.join(ROOT, requested);
    if (!publicFiles.has(requested) || !fs.existsSync(file)) { response.writeHead(404); return response.end('No encontrado'); }
    response.writeHead(200, { 'Content-Type': contentTypes[path.extname(file)], 'Cache-Control': 'no-cache' });
    fs.createReadStream(file).pipe(response);
  } catch (error) {
    if (!response.headersSent) sendJSON(response, error.statusCode || 500, { error: error.statusCode ? error.message : 'Error interno del servidor.' });
    else response.end();
    if (!error.statusCode) console.error(error);
  }
});

const host = process.env.HOST || (process.env.NODE_ENV === 'production' ? '0.0.0.0' : '127.0.0.1');
const port = Number(process.env.PORT || 3000);

async function startServer() {
  try {
    await initializeDatabase();
    await refreshAutomaticMatchStatuses({ publishChanges: false, notifyFinished: false });
    setInterval(() => {
      refreshAutomaticMatchStatuses().catch(error => console.error(`No se pudieron actualizar los estados automáticos: ${error.message}`));
    }, 15 * 1000).unref();
    server.listen(port, host, () => {
      console.log(`TorneoEnVivo conectado a MySQL y disponible en http://${host}:${port}`);
      if (!(process.env.REFEREE_INVITE_CODE || '').trim() || process.env.REFEREE_INVITE_CODE.length < 8) {
        console.warn('Define REFEREE_INVITE_CODE (mínimo 8 caracteres) para permitir que los árbitros creen su cuenta.');
      }
    });
  } catch (error) {
    console.error(`No se pudo iniciar TorneoEnVivo con MySQL: ${error.message}`);
    await pool.end();
    process.exitCode = 1;
  }
}

startServer();



