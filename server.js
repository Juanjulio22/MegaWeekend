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
const pool = mysql.createPool({
  host: process.env.MYSQL_HOST || '127.0.0.1',
  port: Number(process.env.MYSQL_PORT || 3306),
  user: process.env.MYSQL_USER,
  password: process.env.MYSQL_PASSWORD,
  database: process.env.MYSQL_DATABASE || 'mega_weekend',
  waitForConnections: true,
  connectionLimit: Number(process.env.MYSQL_CONNECTION_LIMIT || 10),
  queueLimit: 0,
  charset: 'utf8mb4',
  dateStrings: true
});
const sessions = new Map();
const subscribers = new Set();
const failedAttempts = new Map();
let data = { setupComplete: false, teams: [], matches: [], groups: [], groupConfigs: [], tournamentName: '', tournamentSettings: { branches: [], ageCategories: [], days: [], setsCount: 3, pointsPerSet: [25, 25, 15, 25, 25] } };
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

async function readTournamentData(connection = pool) {
  const [[tournament]] = await connection.execute(
    `SELECT name, setup_complete AS setupComplete, selected_branches AS branches,
            age_categories AS ageCategories, tournament_days AS days, sets_count AS setsCount,
            points_set_1 AS pointsSet1, points_set_2 AS pointsSet2, points_set_3 AS pointsSet3,
            points_set_4 AS pointsSet4, points_set_5 AS pointsSet5
       FROM tournaments WHERE id = ?`, [TOURNAMENT_ID]
  );
  const tournamentSettings = {
    branches: jsonIds(tournament?.branches), ageCategories: jsonIds(tournament?.ageCategories),
    days: jsonIds(tournament?.days), setsCount: Number(tournament?.setsCount || 3),
    pointsPerSet: [Number(tournament?.pointsSet1 || 25), Number(tournament?.pointsSet2 || 25), Number(tournament?.pointsSet3 || 15), Number(tournament?.pointsSet4 || 25), Number(tournament?.pointsSet5 || 25)]
  };
  if (!Boolean(tournament?.setupComplete)) {
    return { setupComplete: false, teams: [], matches: [], groups: [], groupConfigs: [], tournamentName: '', tournamentSettings };
  }
  const [teamRows] = await connection.execute(
    'SELECT id, name, category, image_data AS imageData FROM teams WHERE tournament_id = ? ORDER BY category, name, id',
    [TOURNAMENT_ID]
  );
  const [matchRows] = await connection.execute(
    `SELECT m.id, m.team_a_id AS teamA, m.team_b_id AS teamB, m.court,
            ta.category, DATE_FORMAT(m.scheduled_date, '%Y-%m-%d') AS matchDate,
            TIME_FORMAT(m.scheduled_time, '%H:%i') AS matchTime, m.status,
            m.status_override AS statusOverride, m.round, m.duration_minutes AS durationMinutes,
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
      WHERE m.tournament_id = ? AND e.event_type IN ('add', 'subtract')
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
      status: match.status, statusOverride: Boolean(match.statusOverride), round: match.round,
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
    tournamentName: tournament?.name || 'TorneoEnVivo', tournamentSettings
  };
}

function bogotaLocalMinute() {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'America/Bogota', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
  }).formatToParts(new Date());
  const part = type => parts.find(item => item.type === type)?.value || '';
  return `${part('year')}-${part('month')}-${part('day')} ${part('hour')}:${part('minute')}`;
}

async function refreshAutomaticMatchStatuses({ publishChanges = true } = {}) {
  if (!data.setupComplete) return false;
  const nowInBogota = bogotaLocalMinute();
  const scheduledState = `CASE
    WHEN CONCAT(DATE_FORMAT(scheduled_date, '%Y-%m-%d'), ' ', TIME_FORMAT(scheduled_time, '%H:%i')) > ? THEN 'scheduled'
    WHEN DATE_ADD(TIMESTAMP(scheduled_date, scheduled_time), INTERVAL duration_minutes MINUTE) > ? THEN 'live'
    ELSE 'final' END`;
  const [result] = await pool.execute(
    `UPDATE matches SET status = ${scheduledState}
      WHERE tournament_id = ? AND scheduled_date IS NOT NULL AND status_override = FALSE AND status <> ${scheduledState}`,
    [nowInBogota, nowInBogota, TOURNAMENT_ID, nowInBogota, nowInBogota]
  );
  if (!result.affectedRows) return false;
  data = await readTournamentData();
  if (publishChanges) publish();
  return true;
}

async function writeTournamentData(next) {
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
           status, status_override, round, duration_minutes, sets_count, points_set_1, points_set_2, points_set_3,
           points_set_4, points_set_5)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE team_a_id = VALUES(team_a_id), team_b_id = VALUES(team_b_id),
           court = VALUES(court), scheduled_date = VALUES(scheduled_date), scheduled_time = VALUES(scheduled_time),
           status = VALUES(status), status_override = VALUES(status_override), round = VALUES(round),
           duration_minutes = VALUES(duration_minutes), sets_count = VALUES(sets_count),
           points_set_1 = VALUES(points_set_1), points_set_2 = VALUES(points_set_2), points_set_3 = VALUES(points_set_3),
           points_set_4 = VALUES(points_set_4), points_set_5 = VALUES(points_set_5)`,
        [match.id, TOURNAMENT_ID, match.teamA, match.teamB, match.court.trim(), match.date || null,
          `${match.time}:00`, match.status, Boolean(match.statusOverride), match.round || 'group',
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
    data = await readTournamentData();
    publish();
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
}, 10 * 60 * 1000).unref();

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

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
    if (!['group', 'round_of_16', 'quarterfinal', 'semifinal', 'third_place', 'final'].includes(match.round || 'group')) return 'La etapa de un partido no es válida.';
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

function publish() {
  const message = `data: ${JSON.stringify({ data })}\n\n`;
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

async function recordPoint(matchId, side, refereeUserId, action = 'add') {
  if (!['add', 'subtract', 'undo'].includes(action)) return { status: 400, error: 'La acción de marcador no es válida.' };
  if (action !== 'undo' && !Number.isInteger(side)) return { status: 400, error: 'El equipo seleccionado no es válido.' };
  if (action !== 'undo' && side !== 0 && side !== 1) return { status: 400, error: 'El equipo seleccionado no es válido.' };
  const connection = await pool.getConnection();
  let transactionOpen = false;
  try {
    await connection.beginTransaction();
    transactionOpen = true;
    const [matchRows] = await connection.execute(
      `SELECT id, status, sets_count AS setsCount,
              points_set_1 AS pointsSet1, points_set_2 AS pointsSet2, points_set_3 AS pointsSet3,
              points_set_4 AS pointsSet4, points_set_5 AS pointsSet5
         FROM matches WHERE id = ? AND tournament_id = ? FOR UPDATE`,
      [matchId, TOURNAMENT_ID]
    );
    const match = matchRows[0];
    if (!match) { await connection.rollback(); transactionOpen = false; return { status: 404, error: 'No se encontró el partido.' }; }
    if (match.status === 'final') { await connection.rollback(); transactionOpen = false; return { status: 409, error: 'El partido finalizó. El marcador ya está cerrado y no admite cambios.' }; }
    if (action === 'undo') {
      const [eventRows] = await connection.execute(
        `SELECT e.id, e.set_number, e.scoring_side
           FROM score_events e
          WHERE e.match_id = ? AND e.event_type IN ('add', 'subtract')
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
    if (action === 'subtract') {
      if (current[side] <= 0) { await connection.rollback(); transactionOpen = false; return { status: 409, error: 'Ese equipo no tiene puntos para quitar en el set actual.' }; }
      current[side]--;
      if (match.status === 'final') {
        await connection.execute('UPDATE matches SET status = ?, status_override = TRUE WHERE id = ?', ['live', matchId]);
        await connection.execute('UPDATE match_sets SET is_current = FALSE WHERE match_id = ?', [matchId]);
        await connection.execute('UPDATE match_sets SET is_current = TRUE WHERE match_id = ? AND set_number = ?', [matchId, setNumber]);
      }
    } else {
      current[side]++;
      const target = Number(match[`pointsSet${setNumber}`] || (setNumber === 3 ? 15 : 25));
      const setWon = current[side] >= target && current[side] - current[1 - side] >= 2;
      if (setWon) {
        const previousSetWins = setRows.slice(0, -1).reduce((wins, row) => {
          const pointsA = Number(row.points_a), pointsB = Number(row.points_b);
          return [wins[0] + (pointsA > pointsB ? 1 : 0), wins[1] + (pointsB > pointsA ? 1 : 0)];
        }, [0, 0]);
        previousSetWins[side]++;
        await connection.execute('UPDATE match_sets SET is_current = FALSE WHERE match_id = ? AND set_number = ?', [matchId, setNumber]);
        if (previousSetWins[side] >= Math.floor(Number(match.setsCount || 3) / 2) + 1) {
          await connection.execute('UPDATE matches SET status = ?, status_override = TRUE WHERE id = ?', ['final', matchId]);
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
      [matchId, refereeUserId, setNumber, action, side === 0 ? 'A' : 'B', current[0], current[1]]
    );
    }
    await connection.commit();
    transactionOpen = false;
    data = await readTournamentData();
    publish();
    return { status: 200, data, action };
  } catch (error) {
    if (transactionOpen) await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

async function readGroupDraftAssignments() {
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const [draftCountRows] = await connection.execute(
      `SELECT COUNT(*) AS total FROM tournament_group_assignments
        WHERE tournament_id = ? AND publication_state = 'draft'`, [TOURNAMENT_ID]
    );
    if (Number(draftCountRows[0].total) === 0) {
      await connection.execute(
        `INSERT IGNORE INTO tournament_group_assignments
           (tournament_id, publication_state, team_id, category, group_name)
         SELECT tournament_id, 'draft', team_id, category, group_name
           FROM tournament_group_assignments WHERE tournament_id = ? AND publication_state = 'published'`,
        [TOURNAMENT_ID]
      );
    }
    const [publishedConfigCount] = await connection.execute(
      `SELECT COUNT(*) AS total FROM tournament_group_configurations
        WHERE tournament_id = ? AND publication_state = 'draft'`, [TOURNAMENT_ID]
    );
    if (Number(publishedConfigCount[0].total) === 0) {
      await connection.execute(
        `INSERT IGNORE INTO tournament_group_configurations
           (tournament_id, publication_state, category, tournament_name, session_name, session_date,
            team_ids, group_count, sets_count, points_set_1, points_set_2, points_set_3, points_set_4, points_set_5)
         SELECT tournament_id, 'draft', category, tournament_name, session_name, session_date,
                team_ids, group_count, sets_count, points_set_1, points_set_2, points_set_3, points_set_4, points_set_5
           FROM tournament_group_configurations
          WHERE tournament_id = ? AND publication_state = 'published'`, [TOURNAMENT_ID]
      );
    }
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

async function publishGroupDraft() {
  const configs = await readGroupDraftConfigurations();
  if (!configs.length) return { status: 409, error: 'Configura una jornada y elige sus equipos antes de publicar.' };
  for (const config of configs) {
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
    await connection.execute("DELETE FROM tournament_group_assignments WHERE tournament_id = ? AND publication_state = 'published'", [TOURNAMENT_ID]);
    await connection.execute("DELETE FROM tournament_group_configurations WHERE tournament_id = ? AND publication_state = 'published'", [TOURNAMENT_ID]);
    await connection.execute(
      `INSERT INTO tournament_group_assignments (tournament_id, publication_state, team_id, category, group_name)
       SELECT tournament_id, 'published', team_id, category, group_name FROM tournament_group_assignments
        WHERE tournament_id = ? AND publication_state = 'draft'`, [TOURNAMENT_ID]
    );
    await connection.execute(
      `INSERT INTO tournament_group_configurations
         (tournament_id, publication_state, category, tournament_name, session_name, session_date, team_ids,
          group_count, sets_count, points_set_1, points_set_2, points_set_3, points_set_4, points_set_5)
       SELECT tournament_id, 'published', category, tournament_name, session_name, session_date, team_ids,
              group_count, sets_count, points_set_1, points_set_2, points_set_3, points_set_4, points_set_5
         FROM tournament_group_configurations WHERE tournament_id = ? AND publication_state = 'draft'`, [TOURNAMENT_ID]
    );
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
  if (!name || name.length > 100) return { status: 400, error: 'Escribe un nombre de torneo de hasta 100 caracteres.' };
  if (!branches.length || branches.some(branch => !VALID_BRANCHES.has(branch))) return { status: 400, error: 'Selecciona al menos una rama válida.' };
  if (!ageCategories.length || ageCategories.some(age => !VALID_AGE_CATEGORIES.has(age))) return { status: 400, error: 'Selecciona al menos una categoría por edad.' };
  if (!days.length || days.length > 100 || days.some(day => !isCalendarDate(day))) return { status: 400, error: 'Agrega al menos una fecha válida para el torneo.' };
  if (![1, 3, 5].includes(setsCount)) return { status: 400, error: 'El formato disponible es de 1, 3 o 5 sets.' };
  if (pointsPerSet.length !== setsCount || pointsPerSet.some(points => !Number.isInteger(points) || points < 1 || points > 97)) return { status: 400, error: 'Indica entre 1 y 97 puntos para cada set seleccionado.' };
  const targets = [25, 25, 15, 25, 25].map((fallback, index) => pointsPerSet[index] ?? fallback);
  const slugBase = name.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 98) || 'torneo';
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    await connection.execute(
      `UPDATE tournaments SET name = ?, slug = ?, setup_complete = TRUE,
         selected_branches = ?, age_categories = ?, tournament_days = ?, sets_count = ?,
         points_set_1 = ?, points_set_2 = ?, points_set_3 = ?, points_set_4 = ?, points_set_5 = ?, status = 'active'
       WHERE id = ?`,
      [name, `${slugBase}-${TOURNAMENT_ID}`, JSON.stringify(branches), JSON.stringify(ageCategories), JSON.stringify(days), setsCount, ...targets, TOURNAMENT_ID]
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
    await connection.execute('DELETE FROM matches WHERE tournament_id = ?', [TOURNAMENT_ID]);
    await connection.execute('DELETE FROM teams WHERE tournament_id = ?', [TOURNAMENT_ID]);
    await connection.execute("DELETE FROM users WHERE role = 'referee' AND id NOT IN (SELECT referee_user_id FROM score_events)");
    await connection.execute(
      `UPDATE tournaments SET name = 'Torneo pendiente', slug = ?, description = NULL, setup_complete = FALSE,
         selected_branches = NULL, age_categories = NULL, tournament_days = NULL, sets_count = 3,
         points_set_1 = 25, points_set_2 = 25, points_set_3 = 15, points_set_4 = 25, points_set_5 = 25,
         status = 'planned' WHERE id = ?`, [`torneo-pendiente-${TOURNAMENT_ID}`, TOURNAMENT_ID]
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
  if (url.pathname === '/api/events' && request.method === 'GET') return handleEvents(request, response);
  if (url.pathname === '/api/admin/tournament' && request.method === 'POST') {
    if (!requireRole(request, ['admin'])) return sendJSON(response, 403, { error: 'Se requiere acceso de organizador.' });
    if (data.setupComplete) return sendJSON(response, 409, { error: 'Ya hay un torneo creado. Elimínalo primero para iniciar otro.' });
    const result = await createTournament(await readJSON(request));
    return sendJSON(response, result.status, result.error ? { error: result.error } : result);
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
    const result = await publishGroupDraft();
    return sendJSON(response, result.status, result.error ? { error: result.error } : { data: result.data, assignments: result.assignments });
  }
  if (url.pathname === '/api/admin/groups/publication' && request.method === 'DELETE') {
    if (!requireRole(request, ['admin'])) return sendJSON(response, 403, { error: 'Se requiere acceso de organizador.' });
    if (!data.setupComplete) return sendJSON(response, 409, { error: 'Primero crea el torneo.' });
    await pool.execute("DELETE FROM tournament_group_assignments WHERE tournament_id = ? AND publication_state = 'published'", [TOURNAMENT_ID]);
    await pool.execute("DELETE FROM tournament_group_configurations WHERE tournament_id = ? AND publication_state = 'published'", [TOURNAMENT_ID]);
    data = await readTournamentData();
    publish();
    return sendJSON(response, 200, { data, assignments: await readGroupDraftAssignments() });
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
  const refereeMatch = url.pathname.match(/^\/api\/admin\/referees\/(\d+)$/);
  if (refereeMatch && request.method === 'DELETE') {
    if (!requireRole(request, ['admin'])) return sendJSON(response, 403, { error: 'Se requiere acceso de organizador.' });
    if (!data.setupComplete) return sendJSON(response, 409, { error: 'Primero crea el torneo.' });
    const [result] = await pool.execute("UPDATE users SET is_active = FALSE WHERE id = ? AND role = 'referee' AND is_active = TRUE", [refereeMatch[1]]);
    if (!result.affectedRows) return sendJSON(response, 404, { error: 'No se encontró un árbitro activo con ese ID.' });
    for (const [token, session] of sessions) if (String(session.userId) === refereeMatch[1]) sessions.delete(token);
    return sendJSON(response, 200, { ok: true, id: refereeMatch[1] });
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
    const validationError = validateData(candidate);
    if (validationError) return sendJSON(response, 400, { error: validationError });
    await writeTournamentData(candidate);
    return sendJSON(response, 200, data);
  }
  if (url.pathname === '/api/score' && request.method === 'POST') {
    if (!requireRole(request, ['referee'])) return sendJSON(response, 403, { error: 'Solo una sesión de árbitro puede cambiar el marcador.' });
    if (!data.setupComplete) return sendJSON(response, 409, { error: 'No hay un torneo activo para registrar puntos.' });
    await refreshAutomaticMatchStatuses();
    const body = await readJSON(request);
    const session = requestSession(request);
    const result = await recordPoint(String(body.matchId || ''), body.side, session.userId, body.action || 'add');
    if (result.error) return sendJSON(response, result.status, { error: result.error });
    return sendJSON(response, 200, result.data);
  }
  return sendJSON(response, 404, { error: 'Ruta no encontrada.' });
}

const contentTypes = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp'
};
const publicFiles = new Set(['index.html', 'styles.css', 'auth.css', 'app.js']);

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
    await refreshAutomaticMatchStatuses({ publishChanges: false });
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



