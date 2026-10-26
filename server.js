'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { promisify } = require('node:util');
const mysql = require('mysql2/promise');

const scrypt = promisify(crypto.scrypt);
const ROOT = __dirname;
const SESSION_COOKIE = 'megaweekend_session';
const SESSION_TTL_MS = 8 * 60 * 60 * 1000;
const MAX_REFEREES = 200;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_FAILURES = 10;
const TOURNAMENT_ID = Number(process.env.TOURNAMENT_ID || 1);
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
let data = { teams: [], matches: [] };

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

async function readTournamentData(connection = pool) {
  const [teamRows] = await connection.execute(
    'SELECT id, name, category FROM teams WHERE tournament_id = ? ORDER BY category, name, id',
    [TOURNAMENT_ID]
  );
  const [matchRows] = await connection.execute(
    `SELECT m.id, m.team_a_id AS teamA, m.team_b_id AS teamB, m.court,
            ta.category, TIME_FORMAT(m.scheduled_time, '%H:%i') AS matchTime, m.status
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
  const undoAvailable = new Set(undoRows.map(row => String(row.match_id)));
  const setsByMatch = new Map();
  for (const row of setRows) {
    const sets = setsByMatch.get(row.matchId) || [];
    sets.push([Number(row.pointsA), Number(row.pointsB)]);
    setsByMatch.set(row.matchId, sets);
  }
  return {
    teams: teamRows.map(team => ({ id: String(team.id), name: team.name, category: team.category })),
    matches: matchRows.map(match => ({
      id: String(match.id), teamA: String(match.teamA), teamB: String(match.teamB),
      category: match.category, court: match.court, time: match.matchTime, status: match.status,
      sets: setsByMatch.get(match.id) || [], undoAvailable: undoAvailable.has(String(match.id))
    }))
  };
}

async function writeTournamentData(next) {
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    for (const team of next.teams) {
      await connection.execute(
        `INSERT INTO teams (id, tournament_id, name, category) VALUES (?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE tournament_id = VALUES(tournament_id), name = VALUES(name), category = VALUES(category)`,
        [team.id, TOURNAMENT_ID, team.name.trim(), team.category]
      );
    }
    for (const match of next.matches) {
      await connection.execute(
        `INSERT INTO matches (id, tournament_id, team_a_id, team_b_id, court, scheduled_time, status)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE team_a_id = VALUES(team_a_id), team_b_id = VALUES(team_b_id),
           court = VALUES(court), scheduled_time = VALUES(scheduled_time), status = VALUES(status)`,
        [match.id, TOURNAMENT_ID, match.teamA, match.teamB, match.court.trim(), `${match.time}:00`, match.status]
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
    for (const match of next.matches) {
      await connection.execute('DELETE FROM match_sets WHERE match_id = ?', [match.id]);
      for (let index = 0; index < match.sets.length; index++) {
        await connection.execute(
          `INSERT INTO match_sets (match_id, set_number, points_a, points_b, is_current)
           VALUES (?, ?, ?, ?, ?)`,
          [match.id, index + 1, match.sets[index][0], match.sets[index][1], match.status === 'live' && index === match.sets.length - 1]
        );
      }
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
    if (size > 1024 * 1024) throw Object.assign(new Error('Request body is too large.'), { statusCode: 413 });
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
    const username = (process.env.ORGANIZER_USER || 'organizador').trim();
    const password = process.env.ORGANIZER_PASSWORD || process.env.ADMIN_PASSWORD || '';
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
  await pool.execute(
    'UPDATE tournaments SET owner_user_id = COALESCE(owner_user_id, ?) WHERE id = ?',
    [organizerId, TOURNAMENT_ID]
  );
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
  if (!candidate || !Array.isArray(candidate.teams) || !Array.isArray(candidate.matches)) return 'Faltan equipos o partidos.';
  if (candidate.teams.length > 100 || candidate.matches.length > 500) return 'Se superó el límite de registros.';
  const ids = new Set();
  const categoriesByTeam = new Map();
  for (const team of candidate.teams) {
    if (!team || typeof team.id !== 'string' || !/^[\w-]{1,80}$/.test(team.id) || ids.has(team.id)) return 'Hay un equipo con identificador inválido.';
    if (typeof team.name !== 'string' || !team.name.trim() || team.name.trim().length > 40) return 'Cada equipo debe tener un nombre de hasta 40 caracteres.';
    if (!['masculino', 'femenino'].includes(team.category)) return 'Cada equipo debe pertenecer a la categoría masculina o femenina.';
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
    if (!['live', 'scheduled', 'final'].includes(match.status)) return 'El estado de un partido no es válido.';
    if (!Array.isArray(match.sets) || match.sets.length > 3 || match.sets.some(set => !Array.isArray(set) || set.length !== 2 || set.some(score => !Number.isInteger(score) || score < 0 || score > 99))) return 'El marcador de un partido no es válido.';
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
      'SELECT id, status FROM matches WHERE id = ? AND tournament_id = ? FOR UPDATE',
      [matchId, TOURNAMENT_ID]
    );
    const match = matchRows[0];
    if (!match) { await connection.rollback(); transactionOpen = false; return { status: 404, error: 'No se encontró el partido.' }; }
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
      await connection.execute('UPDATE matches SET status = ? WHERE id = ?', ['live', matchId]);
      await connection.execute(
        `INSERT INTO score_events
           (match_id, referee_user_id, set_number, event_type, scoring_side, points_a_after, points_b_after, reversed_event_id)
         VALUES (?, ?, ?, 'undo', ?, ?, ?, ?)`,
        [matchId, refereeUserId, setNumber, lastEvent.scoring_side, previous[0], previous[1], lastEvent.id]
      );
    } else {
      if (action === 'add' && match.status !== 'live') { await connection.rollback(); transactionOpen = false; return { status: 409, error: 'Solo se pueden sumar puntos en partidos en vivo.' }; }
      if (action === 'subtract' && !['live', 'final'].includes(match.status)) { await connection.rollback(); transactionOpen = false; return { status: 409, error: 'Solo se pueden quitar puntos de un partido iniciado.' }; }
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
        await connection.execute('UPDATE matches SET status = ? WHERE id = ?', ['live', matchId]);
        await connection.execute('UPDATE match_sets SET is_current = FALSE WHERE match_id = ?', [matchId]);
        await connection.execute('UPDATE match_sets SET is_current = TRUE WHERE match_id = ? AND set_number = ?', [matchId, setNumber]);
      }
    } else {
      current[side]++;
      const target = setNumber === 3 ? 15 : 25;
      const setWon = current[side] >= target && current[side] - current[1 - side] >= 2;
      if (setWon) {
        const previousSetWins = setRows.slice(0, -1).reduce((wins, row) => {
          const pointsA = Number(row.points_a), pointsB = Number(row.points_b);
          return [wins[0] + (pointsA > pointsB ? 1 : 0), wins[1] + (pointsB > pointsA ? 1 : 0)];
        }, [0, 0]);
        previousSetWins[side]++;
        await connection.execute('UPDATE match_sets SET is_current = FALSE WHERE match_id = ? AND set_number = ?', [matchId, setNumber]);
        if (previousSetWins[side] >= 2) {
          await connection.execute('UPDATE matches SET status = ? WHERE id = ?', ['final', matchId]);
        } else {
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

async function handleAPI(request, response, url) {
  if (url.pathname === '/api/data' && request.method === 'GET') return sendJSON(response, 200, data);
  if (url.pathname === '/api/events' && request.method === 'GET') return handleEvents(request, response);
  if (url.pathname === '/api/me' && request.method === 'GET') {
    const session = requestSession(request);
    return session ? sendJSON(response, 200, { role: session.role, name: session.name }) : sendJSON(response, 401, { error: 'No hay una sesión activa.' });
  }
  const secureCookie = process.env.NODE_ENV === 'production' ? '; Secure' : '';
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
const publicFiles = new Set(['index.html', 'styles.css', 'auth.css', 'app.js', 'logo.svg', 'logo.png', 'logo.jpg', 'logo.webp']);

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
    server.listen(port, host, () => {
      console.log(`MegaWeekend conectado a MySQL y disponible en http://${host}:${port}`);
      if (!(process.env.REFEREE_INVITE_CODE || '').trim() || process.env.REFEREE_INVITE_CODE.length < 8) {
        console.warn('Define REFEREE_INVITE_CODE (mínimo 8 caracteres) para permitir que los árbitros creen su cuenta.');
      }
    });
  } catch (error) {
    console.error(`No se pudo iniciar MegaWeekend con MySQL: ${error.message}`);
    await pool.end();
    process.exitCode = 1;
  }
}

startServer();
