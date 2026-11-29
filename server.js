import 'dotenv/config';
import http from 'http';
import https from 'https';
import crypto from 'crypto';
import zlib from 'zlib';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import { connectDB, User, Invitation, MatchStats, Message, LiveMatch, LiveEvent } from './db/index.js';
import GameConfig from './db/models/GameConfig.js';
import { register, login, getProfile, saveProfile, getTakenAvatars, getAllPlayers, getSquad, saveSquad, changePassword } from './api/auth.js';
import { scrapMatchStats } from './scripts/matchStats.js';
import { authenticate, rateLimiter, checkBodySize, setSecurityHeaders, validateUsername, authRateLimiter, mergeVary, isAllowedOrigin, isInsecureProductionSecret, clientIp } from './api/middleware.js';
import { getFinalPredictionsViolations } from './api/finalPredictions.js';
import { validateFasesFechas } from './api/fasesFechas.js';
import { validateMessage } from './api/messageValidation.js';
import { computeWeakEtag, etagMatches } from './api/etag.js';
import { parseSinceParam } from './api/matchStatsFilter.js';
import { calculateUserStandings, getLigaMatchIds, getMatchFaseMap } from './api/standings.js';
import { validatePredictionsObject, isFilledPrediction } from './api/predictionValidation.js';
import { guestReadFilter, canSeeGuests, bypassesGameLocks, guestEditingEnabled } from './api/guest.js';
import { getLiveRefreshSecs, buildLiveResponse, liveEventsVersion, shouldReturn304, buildLiveHealth } from './api/live.js';
import { loadLiveEventsPage, resolveLiveEventsRequest } from './api/liveEventsEndpoint.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = process.env.PORT || 3000;
const FRONTEND_URL = process.env.FRONTEND_URL || 'https://porra-spa.vercel.app';
const JWT_SECRET = process.env.JWT_SECRET;

const loginLimiter = rateLimiter({ windowMs: 15 * 60 * 1000, max: 10 });
const registerLimiter = rateLimiter({ windowMs: 15 * 60 * 1000, max: 5 });
const globalLimiter = rateLimiter({ windowMs: 60 * 1000, max: 120 });
const authenticatedLimiter = authRateLimiter({ windowMs: 60 * 1000, max: 30 });
const liveNoSinceLimiter = rateLimiter({ windowMs: 60 * 1000, max: 30, keyFn: clientIp });

let liveVersionCache = { key: null, version: null, at: 0 };
let liveBodyCache = { source: null, version: null, since: null, etag: null };

// Caché del documento GameConfig (faseJuego, maintenance, guestEditing...).
// Un PUT /api/predictions llegaba a leer el mismo doc 4 veces desde Atlas;
// con TTL corto el resto de instancias (serverless) convergen en <5s.
// Los PUT /api/admin/* llaman a resetGameConfigCache() para invalidarla al instante.
let gameConfigCache = { config: null, at: 0 };
const GAME_CONFIG_TTL_MS = 5000;

function resetGameConfigCache() {
  gameConfigCache = { config: null, at: 0 };
}

async function getGameConfigCached() {
  if (gameConfigCache.at && Date.now() - gameConfigCache.at < GAME_CONFIG_TTL_MS) {
    return gameConfigCache.config;
  }
  const config = await GameConfig.findById('gameConfig').lean();
  gameConfigCache = { config, at: Date.now() };
  return config;
}

async function currentLiveVersion(sourceFilter) {
  const key = JSON.stringify(sourceFilter);
  if (liveVersionCache.key === key && Date.now() - liveVersionCache.at < 2000) {
    return liveVersionCache.version;
  }
  const last = await LiveEvent.findOne(
    { ...sourceFilter, expireAt: { $gt: new Date() } },
    { ingestedAt: 1, _id: 1 }
  ).sort({ ingestedAt: -1, _id: -1 }).lean();
  const version = last ? liveEventsVersion([last]) : null;
  liveVersionCache = { key, version, at: Date.now() };
  return version;
}

async function getFaseJuego() {
  try {
    const config = await getGameConfigCached();
    return config?.faseJuego || 'FASE_PRETEMPORADA';
  } catch (error) {
    console.error('Error obteniendo fase del juego:', error);
    return 'FASE_PRETEMPORADA';
  }
}

async function getGuestEditingEnabled() {
  try {
    const config = await getGameConfigCached();
    return guestEditingEnabled(config);
  } catch (error) {
    console.error('Error obteniendo guestEditing:', error);
    return true;
  }
}

/**
 * Devuelve la fase del calendario cuyos pronósticos deben ocultarse a otros usuarios
 * durante una fase PRE (en edición). Devuelve null si no aplica.
 */
function getHiddenFaseForOthers(faseJuego) {
  if (faseJuego === 'FASE_PRETEMPORADA' || !faseJuego?.startsWith('FASE_PRE')) return null;
  const faseMap = {
    'FASE_PRE16': '16',
    'FASE_PRE8': '8',
    'FASE_PRE4': '4',
    'FASE_PRESEMIS': 'semis',
    'FASE_PREFINAL': 'final'
  };
  return faseMap[faseJuego] || null;
}

async function checkPhaseConsistency(req, res) {
  const clientPhase = req.headers['x-client-phase'];
  if (!clientPhase) {
    return { match: true };
  }
  const currentPhase = await getFaseJuego();
  if (clientPhase !== currentPhase) {
    sendJson(req, res, 409, {
      ok: false,
      error: 'PHASE_CHANGED',
      currentPhase,
      previousPhase: clientPhase
    });
    return null;
  }
  return { match: true };
}

async function verifyAdmin(req) {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return null;
  }

  const token = authHeader.substring(7);

  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    const user = await User.findOne({ username: decoded.username });

    if (!user || !user.isAdmin) {
      return null;
    }

    return user;
  } catch (error) {
    return null;
  }
}

async function resolveViewer(req) {
  const auth = authenticate(req);
  if (!auth.ok) {
    return { authed: false, username: null, isGuest: false, isAdmin: false };
  }
  const user = await User.findOne({ username: auth.username }, 'isGuest isAdmin').lean();
  return {
    authed: true,
    username: auth.username,
    isGuest: user?.isGuest === true,
    isAdmin: user?.isAdmin === true
  };
}

const fasesPath = path.join(__dirname, 'data', 'fases.json');
const fasesData = JSON.parse(fs.readFileSync(fasesPath, 'utf8'));
const FASES_VALIDAS = fasesData.fases.map(f => f.nombre);

function setCorsHeaders(req, res) {
  const origin = req.headers['origin'];
  if (isAllowedOrigin(origin, FRONTEND_URL)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
  } else {
    res.setHeader('Access-Control-Allow-Origin', FRONTEND_URL);
  }
  mergeVary(res, 'Origin, Accept-Encoding');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Client-Phase');
  res.setHeader('Access-Control-Expose-Headers', 'X-Server-Time, ETag');
}

function parseBody(req, maxSizeBytes = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const contentLength = parseInt(req.headers['content-length'], 10);
    if (isNaN(contentLength) || contentLength > maxSizeBytes) {
      resolve({ __error: { status: 413, error: 'Body demasiado grande' } });
      return;
    }
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      try {
        resolve(JSON.parse(body));
      } catch (e) {
        resolve(null);
      }
    });
    req.on('error', reject);
  });
}

function sendJson(req, res, statusCode, data, cacheSeconds) {
  const json = JSON.stringify(data);
  const baseHeaders = { 'Content-Type': 'application/json; charset=utf-8' };
  if (cacheSeconds) {
    baseHeaders['Cache-Control'] = `public, max-age=${cacheSeconds}, stale-while-revalidate=${cacheSeconds * 2}`;
  }
  if (statusCode === 200 && req?.method === 'GET') {
    const etag = computeWeakEtag(json);
    baseHeaders['ETag'] = etag;
    if (etagMatches(req.headers['if-none-match'], etag)) {
      res.writeHead(304, baseHeaders);
      res.end();
      return;
    }
  }
  const acceptEncoding = req?.headers?.['accept-encoding'] || '';
  if (acceptEncoding.includes('gzip') && json.length > 1024) {
    zlib.gzip(json, (err, compressed) => {
      if (err) {
        res.writeHead(statusCode, baseHeaders);
        res.end(json);
        return;
      }
      res.writeHead(statusCode, {
        ...baseHeaders,
        'Content-Encoding': 'gzip',
        'Content-Length': compressed.length
      });
      res.end(compressed);
    });
  } else {
    res.writeHead(statusCode, baseHeaders);
    res.end(json);
  }
}

function sendJsonPrivate(req, res, statusCode, data, cacheSeconds) {
  mergeVary(res, 'Authorization');
  if (cacheSeconds) {
    res.setHeader('Cache-Control', `private, max-age=${cacheSeconds}, stale-while-revalidate=${cacheSeconds * 2}`);
  }
  sendJson(req, res, statusCode, data);
}

if (isInsecureProductionSecret(process.env.NODE_ENV, JWT_SECRET)) {
  console.error('JWT_SECRET inseguro en produccion');
  process.exit(1);
}

await connectDB();

async function handleRequest(req, res) {
  const reqUrl = new URL(req.url, `http://${req.headers.host}`);

  setCorsHeaders(req, res);
  setSecurityHeaders(res);

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  const globalRateResult = globalLimiter(req);
  if (!globalRateResult.ok) {
    sendJson(req, res, globalRateResult.status, { ok: false, error: globalRateResult.error });
    return;
  }

  // Bloqueo por mantenimiento: si está activo, solo pasan admins y endpoints de lectura de config/login
  // Esto capa a usuarios que ya tenían la web abierta (sus siguientes fetch recibirán 503)
  try {
    const maintenancePathsAllowlist = ['/api/config', '/api/auth/login', '/api/live/health', '/'];
    const isMaintenanceBypassPath =
      maintenancePathsAllowlist.includes(reqUrl.pathname) ||
      reqUrl.pathname === '/api/admin/maintenance';
    if (!isMaintenanceBypassPath && reqUrl.pathname.startsWith('/api/')) {
      const maintenanceConfig = await getGameConfigCached();
      if (maintenanceConfig?.maintenance?.enabled) {
        const admin = await verifyAdmin(req);
        if (!admin) {
          sendJson(req, res, 503, {
            ok: false,
            error: 'MAINTENANCE',
            message: maintenanceConfig.maintenance.message || 'Web en mantenimiento. Volvemos pronto.'
          });
          return;
        }
      }
    }
  } catch (e) {
    console.error('Error verificando mantenimiento:', e);
  }

  if (reqUrl.pathname === '/api/auth/register' && req.method === 'POST') {
    const rateLimitResult = registerLimiter(req);
    if (!rateLimitResult.ok) {
      sendJson(req, res, rateLimitResult.status, { ok: false, error: rateLimitResult.error });
      return;
    }
    const body = await parseBody(req);
    if (!body || body.__error) {
      const status = body?.__error?.status || 400;
      sendJson(req, res, status, { ok: false, error: body?.__error?.error || 'Body inválido' });
      return;
    }
    const usernameValidation = validateUsername(body.username);
    if (!usernameValidation.ok) {
      sendJson(req, res, 400, { ok: false, error: usernameValidation.error });
      return;
    }
    body.username = usernameValidation.username;
    const faseJuego = await getFaseJuego();
    const result = await register(body.username, body.password, body.invitationCode, faseJuego);
    sendJson(req, res, result.ok ? 200 : 400, result);
    return;
  }

  if (reqUrl.pathname === '/api/auth/login' && req.method === 'POST') {
    const rateLimitResult = loginLimiter(req);
    if (!rateLimitResult.ok) {
      sendJson(req, res, rateLimitResult.status, { ok: false, error: rateLimitResult.error });
      return;
    }
    const body = await parseBody(req);
    if (!body || body.__error) {
      const status = body?.__error?.status || 400;
      sendJson(req, res, status, { ok: false, error: body?.__error?.error || 'Body inválido' });
      return;
    }
    const result = await login(body.username, body.password);
    sendJson(req, res, result.ok ? 200 : 401, result);
    return;
  }

  if (reqUrl.pathname === '/api/auth/profile' && req.method === 'GET') {
    const auth = authenticate(req);
    if (!auth.ok) {
      sendJson(req, res, auth.status, { ok: false, error: auth.error });
      return;
    }
    const result = await getProfile(auth.username);
    sendJson(req, res, result.ok ? 200 : 404, result);
    return;
  }

  if (reqUrl.pathname === '/api/auth/profile' && req.method === 'POST') {
    const auth = authenticate(req);
    if (!auth.ok) {
      sendJson(req, res, auth.status, { ok: false, error: auth.error });
      return;
    }
    const authRateResult = authenticatedLimiter(req);
    if (!authRateResult.ok) {
      sendJson(req, res, authRateResult.status, { ok: false, error: authRateResult.error });
      return;
    }
    const body = await parseBody(req);
    if (!body || body.__error) {
      const status = body?.__error?.status || 400;
      sendJson(req, res, status, { ok: false, error: body?.__error?.error || 'Body inválido' });
      return;
    }
    const result = await saveProfile(auth.username, { avatar: body.avatar });
    sendJson(req, res, result.ok ? 200 : 400, result);
    return;
  }

  // Endpoint: Cambiar contraseña
  if (reqUrl.pathname === '/api/auth/change-password' && req.method === 'POST') {
    const auth = authenticate(req);
    if (!auth.ok) {
      sendJson(req, res, auth.status, { ok: false, error: auth.error });
      return;
    }
    const authRateResult = authenticatedLimiter(req);
    if (!authRateResult.ok) {
      sendJson(req, res, authRateResult.status, { ok: false, error: authRateResult.error });
      return;
    }
    const body = await parseBody(req);
    if (!body || body.__error) {
      const status = body?.__error?.status || 400;
      sendJson(req, res, status, { ok: false, error: body?.__error?.error || 'Body inválido, se requiere currentPassword y newPassword' });
      return;
    }
    if (!body.currentPassword || !body.newPassword) {
      sendJson(req, res, 400, { ok: false, error: 'Body inválido, se requiere currentPassword y newPassword' });
      return;
    }
    const result = await changePassword(auth.username, body.currentPassword, body.newPassword);
    sendJson(req, res, result.ok ? 200 : 400, result);
    return;
  }

  // Endpoint: Configuración del torneo (MongoDB)
  if (reqUrl.pathname === '/api/config' && req.method === 'GET') {
    try {
      const config = await getGameConfigCached();
      
      if (!config) {
        sendJson(req, res, 200, {
          ok: true,
          config: {
            faseJuego: 'FASE_PRETEMPORADA',
            totalMatches: 144,
            squadSize: 25,
            squadFormation: { G: 3, D: 8, M: 8, F: 6 },
            fasesFechas: {},
            maintenance: { enabled: false, message: 'Web en mantenimiento. Volvemos pronto.' },
            guestEditingEnabled: true,
            liveRefreshSecs: 30
          }
        });
        return;
      }
      
      sendJson(req, res, 200, {
        ok: true,
        config: {
          faseJuego: config.faseJuego,
          totalMatches: config.tournament.totalMatches,
          squadSize: config.tournament.squadSize,
          squadFormation: config.tournament.squadFormation,
          fasesFechas: config.fasesFechas || {},
          maintenance: config.maintenance || { enabled: false, message: 'Web en mantenimiento. Volvemos pronto.' },
          guestEditingEnabled: guestEditingEnabled(config),
          liveRefreshSecs: getLiveRefreshSecs(config)
        }
      });
    } catch (e) {
      console.error('Error obteniendo config:', e);
      sendJson(req, res, 500, { ok: false, error: 'Error interno' });
    }
    return;
  }

  // Endpoint Admin: Cambiar fase del juego
  if (reqUrl.pathname === '/api/admin/fase-juego' && req.method === 'PUT') {
    const admin = await verifyAdmin(req);
    if (!admin) {
      sendJson(req, res, 403, { ok: false, error: 'Acceso denegado. Se requieren permisos de administrador.' });
      return;
    }
    const body = await parseBody(req);
    if (!body || body.__error) {
      const status = body?.__error?.status || 400;
      sendJson(req, res, status, { ok: false, error: body?.__error?.error || 'Body inválido' });
      return;
    }
    const { faseJuego } = body;
    if (!FASES_VALIDAS.includes(faseJuego)) {
      sendJson(req, res, 400, { ok: false, error: `Fase inválida. Valores permitidos: ${FASES_VALIDAS.join(', ')}` });
      return;
    }
    try {
      const config = await GameConfig.findByIdAndUpdate(
        'gameConfig',
        { $set: { faseJuego, updatedBy: admin.username, updatedAt: new Date() } },
        { new: true, upsert: true }
      );
      resetGameConfigCache();
      sendJson(req, res, 200, {
        ok: true,
        faseJuego: config.faseJuego,
        updatedBy: config.updatedBy,
        updatedAt: config.updatedAt
      });
    } catch (error) {
      console.error('Error cambiando fase:', error);
      sendJson(req, res, 500, { ok: false, error: 'Error interno del servidor' });
    }
    return;
  }

  // Endpoint Admin: Actualizar configuración completa
  if (reqUrl.pathname === '/api/admin/config' && req.method === 'PUT') {
    const admin = await verifyAdmin(req);
    if (!admin) {
      sendJson(req, res, 403, { ok: false, error: 'Acceso denegado. Se requieren permisos de administrador.' });
      return;
    }
    const body = await parseBody(req);
    if (!body || body.__error) {
      const status = body?.__error?.status || 400;
      sendJson(req, res, status, { ok: false, error: body?.__error?.error || 'Body inválido' });
      return;
    }
    const { faseJuego, tournament } = body;
    const updateData = { updatedBy: admin.username, updatedAt: new Date() };
    if (faseJuego) {
      if (!FASES_VALIDAS.includes(faseJuego)) {
        sendJson(req, res, 400, { ok: false, error: `Fase inválida. Valores permitidos: ${FASES_VALIDAS.join(', ')}` });
        return;
      }
      updateData.faseJuego = faseJuego;
    }
    if (tournament) {
      updateData.tournament = tournament;
    }
    try {
      const config = await GameConfig.findByIdAndUpdate(
        'gameConfig',
        { $set: updateData },
        { new: true, upsert: true }
      );
      resetGameConfigCache();
      sendJson(req, res, 200, {
        ok: true,
        config: {
          faseJuego: config.faseJuego,
          totalMatches: config.tournament.totalMatches,
          squadSize: config.tournament.squadSize,
          squadFormation: config.tournament.squadFormation
        },
        updatedBy: config.updatedBy,
        updatedAt: config.updatedAt
      });
    } catch (error) {
      console.error('Error actualizando config:', error);
      sendJson(req, res, 500, { ok: false, error: 'Error interno del servidor' });
    }
    return;
  }

  // Endpoint Admin: Actualizar fechas de inicio/fin de las fases
  if (reqUrl.pathname === '/api/admin/fases-fechas' && req.method === 'PUT') {
    const admin = await verifyAdmin(req);
    if (!admin) {
      sendJson(req, res, 403, { ok: false, error: 'Acceso denegado. Se requieren permisos de administrador.' });
      return;
    }
    const body = await parseBody(req);
    if (!body || body.__error) {
      const status = body?.__error?.status || 400;
      sendJson(req, res, status, { ok: false, error: body?.__error?.error || 'Body inválido' });
      return;
    }
    const valid = validateFasesFechas(body.fasesFechas, FASES_VALIDAS);
    if (!valid.ok) {
      sendJson(req, res, 400, { ok: false, error: valid.error });
      return;
    }
    try {
      const config = await GameConfig.findByIdAndUpdate(
        'gameConfig',
        { $set: { fasesFechas: valid.fasesFechas, updatedBy: admin.username, updatedAt: new Date() } },
        { new: true, upsert: true }
      );
      resetGameConfigCache();
      sendJson(req, res, 200, {
        ok: true,
        fasesFechas: config.fasesFechas,
        updatedBy: config.updatedBy,
        updatedAt: config.updatedAt
      });
    } catch (error) {
      console.error('Error actualizando fechas de fases:', error);
      sendJson(req, res, 500, { ok: false, error: 'Error interno del servidor' });
    }
    return;
  }

  // Endpoint Admin: Activar/desactivar modo mantenimiento
  if (reqUrl.pathname === '/api/admin/maintenance' && req.method === 'PUT') {
    const admin = await verifyAdmin(req);
    if (!admin) {
      sendJson(req, res, 403, { ok: false, error: 'Acceso denegado. Se requieren permisos de administrador.' });
      return;
    }
    const body = await parseBody(req);
    if (!body || body.__error) {
      const status = body?.__error?.status || 400;
      sendJson(req, res, status, { ok: false, error: body?.__error?.error || 'Body inválido' });
      return;
    }
    const enabled = Boolean(body.enabled);
    const message = typeof body.message === 'string' && body.message.trim()
      ? body.message.trim().slice(0, 500)
      : 'Web en mantenimiento. Volvemos pronto.';
    try {
      const config = await GameConfig.findByIdAndUpdate(
        'gameConfig',
        { $set: { maintenance: { enabled, message }, updatedBy: admin.username, updatedAt: new Date() } },
        { new: true, upsert: true }
      );
      resetGameConfigCache();
      sendJson(req, res, 200, {
        ok: true,
        maintenance: config.maintenance,
        updatedBy: config.updatedBy,
        updatedAt: config.updatedAt
      });
    } catch (error) {
      console.error('Error actualizando mantenimiento:', error);
      sendJson(req, res, 500, { ok: false, error: 'Error interno del servidor' });
    }
    return;
  }

  // Endpoint Admin: Activar/desactivar la edición de invitados
  if (reqUrl.pathname === '/api/admin/guest-editing' && req.method === 'PUT') {
    const admin = await verifyAdmin(req);
    if (!admin) {
      sendJson(req, res, 403, { ok: false, error: 'Acceso denegado. Se requieren permisos de administrador.' });
      return;
    }
    const body = await parseBody(req);
    if (!body || body.__error) {
      const status = body?.__error?.status || 400;
      sendJson(req, res, status, { ok: false, error: body?.__error?.error || 'Body inválido' });
      return;
    }
    if (typeof body.enabled !== 'boolean') {
      sendJson(req, res, 400, { ok: false, error: 'Body inválido, se requiere enabled (boolean)' });
      return;
    }
    try {
      const config = await GameConfig.findByIdAndUpdate(
        'gameConfig',
        { $set: { 'guestEditing.enabled': body.enabled, updatedBy: admin.username, updatedAt: new Date() } },
        { new: true, upsert: true }
      );
      resetGameConfigCache();
      sendJson(req, res, 200, {
        ok: true,
        guestEditingEnabled: config.guestEditing?.enabled !== false,
        updatedBy: config.updatedBy,
        updatedAt: config.updatedAt
      });
    } catch (error) {
      console.error('Error actualizando edición de invitados:', error);
      sendJson(req, res, 500, { ok: false, error: 'Error interno del servidor' });
    }
    return;
  }

  // Endpoint Admin: Listar códigos de invitación
  if (reqUrl.pathname === '/api/admin/invitations' && req.method === 'GET') {
    const admin = await verifyAdmin(req);
    if (!admin) {
      sendJson(req, res, 403, { ok: false, error: 'Acceso denegado. Se requieren permisos de administrador.' });
      return;
    }
    try {
      const invitations = await Invitation.find({}).sort({ createdAt: -1 });
      sendJson(req, res, 200, { ok: true, invitations });
    } catch (error) {
      console.error('Error obteniendo invitaciones:', error);
      sendJson(req, res, 500, { ok: false, error: 'Error interno del servidor' });
    }
    return;
  }

  // Endpoint Admin: Crear código de invitación
  if (reqUrl.pathname === '/api/admin/invitations' && req.method === 'POST') {
    const admin = await verifyAdmin(req);
    if (!admin) {
      sendJson(req, res, 403, { ok: false, error: 'Acceso denegado. Se requieren permisos de administrador.' });
      return;
    }
    try {
      const body = await parseBody(req);
      if (body && body.__error) {
        sendJson(req, res, body.__error.status, { ok: false, error: body.__error.error });
        return;
      }
      const isGuestInvite = body && body.isGuest === true;
      const code = crypto.randomBytes(3).toString('hex').toUpperCase();
      const invitation = await Invitation.create({
        code,
        usedBy: null,
        isGuest: isGuestInvite,
        createdAt: new Date()
      });
      sendJson(req, res, 201, { ok: true, invitation });
    } catch (error) {
      console.error('Error creando invitación:', error);
      sendJson(req, res, 500, { ok: false, error: 'Error interno del servidor' });
    }
    return;
  }

  // Endpoint Admin: Eliminar código de invitación
  if (reqUrl.pathname.startsWith('/api/admin/invitations/') && req.method === 'DELETE') {
    const admin = await verifyAdmin(req);
    if (!admin) {
      sendJson(req, res, 403, { ok: false, error: 'Acceso denegado. Se requieren permisos de administrador.' });
      return;
    }
    const code = reqUrl.pathname.split('/api/admin/invitations/')[1];
    if (!code || code.length !== 6) {
      sendJson(req, res, 400, { ok: false, error: 'Código inválido' });
      return;
    }
    try {
      const invitation = await Invitation.findOne({ code: code.toUpperCase() });
      if (!invitation) {
        sendJson(req, res, 404, { ok: false, error: 'Código no encontrado' });
        return;
      }
      if (invitation.usedBy !== null) {
        sendJson(req, res, 400, { ok: false, error: 'No se puede eliminar un código ya utilizado' });
        return;
      }
      await Invitation.deleteOne({ code: code.toUpperCase() });
      sendJson(req, res, 200, { ok: true, deleted: code.toUpperCase() });
    } catch (error) {
      console.error('Error eliminando invitación:', error);
      sendJson(req, res, 500, { ok: false, error: 'Error interno del servidor' });
    }
    return;
  }

  // Endpoint: Avatares ya cogidos por otros usuarios
  if (reqUrl.pathname === '/api/avatars/taken' && req.method === 'GET') {
    const taken = await getTakenAvatars();
    sendJson(req, res, 200, { ok: true, taken }, 120);
    return;
  }

  // Endpoint Admin: Progreso de jugadores (panel admin)
  if (reqUrl.pathname === '/api/admin/progress' && req.method === 'GET') {
    const admin = await verifyAdmin(req);
    if (!admin) {
      sendJson(req, res, 403, { ok: false, error: 'Acceso denegado. Se requieren permisos de administrador.' });
      return;
    }
    try {
      const users = await User.find(
        {},
        'username avatar isAdmin isGuest predictions predictionsConfirmed finalPredictions squad'
      );
      const result = users.map(u => ({
        username: u.username,
        avatar: u.avatar || null,
        isAdmin: u.isAdmin === true,
        isGuest: u.isGuest === true,
        predictionsConfirmed: u.predictionsConfirmed === true,
        predictions: u.predictions || {},
        finalPredictions: u.finalPredictions || null,
        squadCount: Array.isArray(u.squad) ? u.squad.length : 0
      }));
      sendJson(req, res, 200, { ok: true, users: result });
    } catch (e) {
      console.error('Error obteniendo progreso:', e);
      sendJson(req, res, 500, { ok: false, error: 'Error interno del servidor' });
    }
    return;
  }

  // Endpoint: Listar mensajes (usuario autenticado). Devuelve todos con el flag read del usuario.
  if (reqUrl.pathname === '/api/messages' && req.method === 'GET') {
    const auth = authenticate(req);
    if (!auth.ok) {
      sendJson(req, res, auth.status, { ok: false, error: auth.error });
      return;
    }
    try {
      const messages = await Message.find({}).sort({ createdAt: -1, _id: -1 });
      const result = messages.map(m => ({
        id: m._id.toString(),
        title: m.title,
        content: m.content,
        type: m.type,
        fechaInicio: m.fechaInicio || null,
        fechaFin: m.fechaFin || null,
        createdAt: m.createdAt.toISOString(),
        read: Array.isArray(m.readBy) && m.readBy.includes(auth.username)
      }));
      sendJson(req, res, 200, { ok: true, messages: result });
    } catch (error) {
      console.error('Error obteniendo mensajes:', error);
      sendJson(req, res, 500, { ok: false, error: 'Error interno del servidor' });
    }
    return;
  }

  // Endpoint: Marcar mensaje como leído (usuario autenticado, idempotente)
  if (reqUrl.pathname.startsWith('/api/messages/') && reqUrl.pathname.endsWith('/read') && req.method === 'POST') {
    const auth = authenticate(req);
    if (!auth.ok) {
      sendJson(req, res, auth.status, { ok: false, error: auth.error });
      return;
    }
    const id = reqUrl.pathname.split('/api/messages/')[1].replace(/\/read$/, '');
    if (!mongoose.isValidObjectId(id)) {
      sendJson(req, res, 400, { ok: false, error: 'ID de mensaje inválido' });
      return;
    }
    try {
      const message = await Message.findByIdAndUpdate(
        id,
        { $addToSet: { readBy: auth.username } },
        { new: true }
      );
      if (!message) {
        sendJson(req, res, 404, { ok: false, error: 'Mensaje no encontrado' });
        return;
      }
      sendJson(req, res, 200, { ok: true, id: message._id.toString(), read: true });
    } catch (error) {
      console.error('Error marcando mensaje como leído:', error);
      sendJson(req, res, 500, { ok: false, error: 'Error interno del servidor' });
    }
    return;
  }

  // Endpoint Admin: Crear mensaje
  if (reqUrl.pathname === '/api/admin/messages' && req.method === 'POST') {
    const admin = await verifyAdmin(req);
    if (!admin) {
      sendJson(req, res, 403, { ok: false, error: 'Acceso denegado. Se requieren permisos de administrador.' });
      return;
    }
    const body = await parseBody(req);
    if (!body || body.__error) {
      const status = body?.__error?.status || 400;
      sendJson(req, res, status, { ok: false, error: body?.__error?.error || 'Body inválido' });
      return;
    }
    const valid = validateMessage({
      title: body.title,
      content: body.content,
      type: body.type,
      fechaInicio: body.fechaInicio,
      fechaFin: body.fechaFin
    });
    if (!valid.ok) {
      sendJson(req, res, 400, { ok: false, error: valid.error });
      return;
    }
    try {
      const message = await Message.create({
        ...valid.message,
        readBy: [],
        createdBy: admin.username,
        createdAt: new Date()
      });
      sendJson(req, res, 201, {
        ok: true,
        message: {
          id: message._id.toString(),
          title: message.title,
          content: message.content,
          type: message.type,
          fechaInicio: message.fechaInicio || null,
          fechaFin: message.fechaFin || null,
          createdAt: message.createdAt.toISOString(),
          read: false
        }
      });
    } catch (error) {
      console.error('Error creando mensaje:', error);
      sendJson(req, res, 500, { ok: false, error: 'Error interno del servidor' });
    }
    return;
  }

  // Endpoint Admin: Borrar mensaje
  if (reqUrl.pathname.startsWith('/api/admin/messages/') && req.method === 'DELETE') {
    const admin = await verifyAdmin(req);
    if (!admin) {
      sendJson(req, res, 403, { ok: false, error: 'Acceso denegado. Se requieren permisos de administrador.' });
      return;
    }
    const id = reqUrl.pathname.split('/api/admin/messages/')[1];
    if (!mongoose.isValidObjectId(id)) {
      sendJson(req, res, 400, { ok: false, error: 'ID de mensaje inválido' });
      return;
    }
    try {
      const message = await Message.findByIdAndDelete(id);
      if (!message) {
        sendJson(req, res, 404, { ok: false, error: 'Mensaje no encontrado' });
        return;
      }
      sendJson(req, res, 200, { ok: true, deleted: id });
    } catch (error) {
      console.error('Error borrando mensaje:', error);
      sendJson(req, res, 500, { ok: false, error: 'Error interno del servidor' });
    }
    return;
  }

  if (reqUrl.pathname === '/api/players' && req.method === 'GET') {
    const phaseCheck = await checkPhaseConsistency(req, res);
    if (!phaseCheck) return;
    const viewer = await resolveViewer(req);
    const players = await getAllPlayers(guestReadFilter(viewer));
    sendJsonPrivate(req, res, 200, { ok: true, players }, 120);
    return;
  }

  // Endpoint: Obtener predicciones de un usuario (lectura pública, escritura requiere auth)
  if (reqUrl.pathname === '/api/predictions' && req.method === 'GET') {
    const phaseCheck = await checkPhaseConsistency(req, res);
    if (!phaseCheck) return;
    const auth = authenticate(req);
    const username = reqUrl.searchParams.get('username') || (auth.ok ? auth.username : null);
    if (!username) {
      sendJson(req, res, 400, { ok: false, error: 'Parámetro username requerido' });
      return;
    }
    const targetUsername = String(username).toLowerCase();
    const isSelf = auth.ok && auth.username === targetUsername;
    // Privacidad pre-temporada: solo el propio usuario puede ver sus predicciones.
    // En fases PRE (edición de eliminatorias), la fase oculta se filtra para otros
    // usuarios, igual que en GET /api/predictions/all.
    const fase = await getFaseJuego();
    const isPublic = fase !== 'FASE_PRETEMPORADA';
    const hiddenFase = getHiddenFaseForOthers(fase);
    if ((!isPublic || hiddenFase) && !auth.ok) {
      sendJson(req, res, 401, { ok: false, error: 'Autenticación requerida durante la fase de edición' });
      return;
    }
    if (!isPublic && !isSelf) {
      sendJson(req, res, 403, { ok: false, error: 'Solo puedes ver tus propios pronosticos' });
      return;
    }
    const user = await User.findOne({ username: targetUsername });
    if (!user) {
      sendJson(req, res, 404, { ok: false, error: 'Usuario no encontrado' });
      return;
    }
    const viewer = await resolveViewer(req);
    if (user.isGuest && !canSeeGuests(viewer)) {
      sendJson(req, res, 404, { ok: false, error: 'Usuario no encontrado' });
      return;
    }
    let userPredictions = user.predictions || {};
    if (hiddenFase && !isSelf) {
      const matchFaseMap = getMatchFaseMap();
      if (Object.keys(matchFaseMap).length > 0) {
        const filtered = {};
        for (const [eventId, pred] of Object.entries(user.predictions || {})) {
          if (matchFaseMap[eventId] !== hiddenFase) {
            filtered[eventId] = pred;
          }
        }
        userPredictions = filtered;
      }
    }
    sendJsonPrivate(req, res, 200, { ok: true, predictions: userPredictions });
    return;
  }

  // Endpoint: Guardar/actualizar predicciones de un usuario
  if (reqUrl.pathname === '/api/predictions' && req.method === 'PUT') {
    const phaseCheck = await checkPhaseConsistency(req, res);
    if (!phaseCheck) return;
    const auth = authenticate(req);
    if (!auth.ok) {
      sendJson(req, res, auth.status, { ok: false, error: auth.error });
      return;
    }
    const authRateResult = authenticatedLimiter(req);
    if (!authRateResult.ok) {
      sendJson(req, res, authRateResult.status, { ok: false, error: authRateResult.error });
      return;
    }
    const body = await parseBody(req);
    if (!body || body.__error) {
      const status = body?.__error?.status || 400;
      sendJson(req, res, status, { ok: false, error: body?.__error?.error || 'Body inválido, se requiere predictions' });
      return;
    }
    if (!body.predictions) {
      sendJson(req, res, 400, { ok: false, error: 'Body inválido, se requiere predictions' });
      return;
    }
    // Validación de esquema: claves = ids de partidos del calendario,
    // home/away enteros 0-20 o null. Evita persistir JSON arbitrario.
    const matchFaseMap = getMatchFaseMap();
    const validEventIds = Object.keys(matchFaseMap).length > 0 ? new Set(Object.keys(matchFaseMap)) : null;
    const predictionsCheck = validatePredictionsObject(body.predictions, validEventIds);
    if (!predictionsCheck.ok) {
      sendJson(req, res, 400, { ok: false, error: predictionsCheck.error });
      return;
    }
    const user = await User.findOne({ username: auth.username });
    if (!user) {
      sendJson(req, res, 404, { ok: false, error: 'Usuario no encontrado' });
      return;
    }
    const guestBypass = bypassesGameLocks(user, await getGuestEditingEnabled());
    // Validar que solo se modifiquen partidos de la fase actual
    const fase = await getFaseJuego();
    const faseMap = {
      'FASE_PRETEMPORADA': 'liga',
      'FASE_LIGA': 'liga',
      'FASE_PRE16': '16',
      'FASE_16': '16',
      'FASE_PRE8': '8',
      'FASE_8': '8',
      'FASE_PRE4': '4',
      'FASE_4': '4',
      'FASE_PRESEMIS': 'semis',
      'FASE_SEMIS': 'semis',
      'FASE_PREFINAL': 'final',
      'FASE_FINAL': 'final',
      'FASE_POSTFINAL': 'final'
    };
    const currentFase = faseMap[fase] || 'liga';

    if (user.predictionsConfirmed && currentFase === 'liga') {
      sendJson(req, res, 403, { ok: false, error: 'Tus pronósticos de liga ya están confirmados y no se pueden modificar' });
      return;
    }

    // Solo validar si no es fase pretemporada (en pretemporada se guardan predicciones de liga)
    if (!guestBypass && fase !== 'FASE_PRETEMPORADA') {
      if (validEventIds) {
        const existingPredictions = user.predictions || {};

        for (const [eventId, pred] of Object.entries(body.predictions)) {
          const matchFase = matchFaseMap[eventId];
          if (matchFase && matchFase !== currentFase) {
            const existing = existingPredictions[eventId];
            const changed = !existing ||
              existing.home !== pred.home ||
              existing.away !== pred.away;
            if (changed) {
              sendJson(req, res, 403, {
                ok: false,
                error: `No se pueden modificar predicciones de la fase "${matchFase}". Solo se permiten cambios en la fase actual: "${currentFase}"`
              });
              return;
            }
          }
        }
      }
    }

    // Merge con las predicciones existentes: el reemplazo completo borraría
    // las fases que el body omita (incluidas confirmadas) — el cliente envía
    // null para vaciar un partido, nunca omite claves.
    user.predictions = { ...(user.predictions || {}), ...body.predictions };
    await user.save();
    sendJson(req, res, 200, { ok: true });
    return;
  }

  // Endpoint: Confirmar pronosticos de liga (permanente)
  if (reqUrl.pathname === '/api/predictions/confirm' && req.method === 'POST') {
    const phaseCheck = await checkPhaseConsistency(req, res);
    if (!phaseCheck) return;
    const auth = authenticate(req);
    if (!auth.ok) {
      sendJson(req, res, auth.status, { ok: false, error: auth.error });
      return;
    }
    const user = await User.findOne({ username: auth.username });
    if (!user) {
      sendJson(req, res, 404, { ok: false, error: 'Usuario no encontrado' });
      return;
    }
    const currentPhase = await getFaseJuego();
    const guestBypass = bypassesGameLocks(user, await getGuestEditingEnabled());
    if (!guestBypass && currentPhase !== 'FASE_PRETEMPORADA') {
      sendJson(req, res, 409, { ok: false, error: 'La confirmación solo está disponible en FASE_PRETEMPORADA' });
      return;
    }
    if (user.predictionsConfirmed) {
      sendJson(req, res, 409, { ok: false, error: 'Ya has confirmado tus pronosticos' });
      return;
    }
    const predictions = user.predictions || {};
    const gameConfig = await getGameConfigCached();
    const totalMatches = gameConfig?.tournament?.totalMatches || 144;
    const ligaMatchIds = getLigaMatchIds();
    let filledCount = 0;
    for (const matchId of Object.keys(predictions)) {
      if (!ligaMatchIds.has(String(matchId))) continue;
      if (isFilledPrediction(predictions[matchId])) {
        filledCount++;
      }
    }
    if (filledCount < totalMatches) {
      sendJson(req, res, 400, { ok: false, error: `Faltan pronosticos. Has completado ${filledCount} de ${totalMatches} partidos` });
      return;
    }
    user.predictionsConfirmed = true;
    await user.save();
    sendJson(req, res, 200, { ok: true, predictionsConfirmed: true });
    return;
  }

  // Endpoint: Obtener predicciones de eliminatorias de un usuario
  if (reqUrl.pathname === '/api/final-predictions' && req.method === 'GET') {
    const phaseCheck = await checkPhaseConsistency(req, res);
    if (!phaseCheck) return;
    const auth = authenticate(req);
    const username = reqUrl.searchParams.get('username') || (auth.ok ? auth.username : null);
    if (!username) {
      sendJson(req, res, 400, { ok: false, error: 'Parámetro username requerido' });
      return;
    }
    // Privacidad pre-temporada: solo el propio usuario puede ver sus predicciones
    const fase = await getFaseJuego();
    const isPublic = fase !== 'FASE_PRETEMPORADA';
    if (!isPublic && (!auth.ok || auth.username !== username)) {
      sendJson(req, res, 403, { ok: false, error: 'Solo puedes ver tus propios pronosticos de eliminatorias' });
      return;
    }
    const user = await User.findOne({ username: username.toLowerCase() });
    if (!user) {
      sendJson(req, res, 404, { ok: false, error: 'Usuario no encontrado' });
      return;
    }
    const viewer = await resolveViewer(req);
    if (user.isGuest && !canSeeGuests(viewer)) {
      sendJson(req, res, 404, { ok: false, error: 'Usuario no encontrado' });
      return;
    }
    sendJson(req, res, 200, { ok: true, finalPredictions: user.finalPredictions || null });
    return;
  }

  // Endpoint: Guardar/actualizar predicciones de fase final
  if (reqUrl.pathname === '/api/final-predictions' && req.method === 'PUT') {
    const phaseCheck = await checkPhaseConsistency(req, res);
    if (!phaseCheck) return;
    const auth = authenticate(req);
    if (!auth.ok) {
      sendJson(req, res, auth.status, { ok: false, error: auth.error });
      return;
    }
    const finalUser = await User.findOne({ username: auth.username });
    if (!finalUser) {
      sendJson(req, res, 404, { ok: false, error: 'Usuario no encontrado' });
      return;
    }
    const fase = await getFaseJuego();
    const guestBypass = bypassesGameLocks(finalUser, await getGuestEditingEnabled());
    if (!guestBypass && fase !== 'FASE_PRETEMPORADA') {
      sendJson(req, res, 403, { ok: false, error: 'Los pronosticos de eliminatorias estan bloqueados' });
      return;
    }
    const authRateResult = authenticatedLimiter(req);
    if (!authRateResult.ok) {
      sendJson(req, res, authRateResult.status, { ok: false, error: authRateResult.error });
      return;
    }
    const body = await parseBody(req);
    if (!body || body.__error) {
      const status = body?.__error?.status || 400;
      sendJson(req, res, status, { ok: false, error: body?.__error?.error || 'Body inválido, se requiere finalPredictions' });
      return;
    }
    if (!body.finalPredictions) {
      sendJson(req, res, 400, { ok: false, error: 'Body inválido, se requiere finalPredictions' });
      return;
    }

    // Validación: los 8 primeros clasificados de la clasificación pronosticada no pueden ir a deciseisavos
    const fp = body.finalPredictions;
    const userForValidation = await User.findOne({ username: auth.username });
    if (!guestBypass && !userForValidation?.predictionsConfirmed) {
      sendJson(req, res, 403, { ok: false, error: 'Debes confirmar tus pronósticos de liga antes de guardar el cuadro de eliminatorias' });
      return;
    }
    const standings = userForValidation.predictions
      ? await calculateUserStandings(userForValidation.predictions)
      : [];
    if (!standings || standings.length < 24) {
      sendJson(req, res, 400, { ok: false, error: 'Debes completar los 144 pronósticos de liga antes de guardar el cuadro de eliminatorias' });
      return;
    }
    const teamPositionMap = new Map(standings.map((team, index) => [team.id, index + 1]));

    if (fp.roundOf32 && Array.isArray(fp.roundOf32) && fp.roundOf32.length > 0 && teamPositionMap.size >= 8) {
      const top8Set = new Set(standings.slice(0, 8).map(team => team.id));
      const invalidTeams = fp.roundOf32.filter(id => top8Set.has(id));
      if (invalidTeams.length > 0) {
        sendJson(req, res, 400, { ok: false, error: 'Los 8 primeros clasificados pasan directamente a octavos. No pueden asignarse a deciseisavos.' });
        return;
      }
    }

    // Validación: restricciones por grupos de posiciones (standings ya garantizado >= 24)
    const violations = getFinalPredictionsViolations(fp, teamPositionMap);
    if (violations.length > 0) {
      sendJson(req, res, 400, { ok: false, error: violations[0] });
      return;
    }

    const user = await User.findOne({ username: auth.username });
    if (!user) {
      sendJson(req, res, 404, { ok: false, error: 'Usuario no encontrado' });
      return;
    }
    user.finalPredictions = body.finalPredictions;
    await user.save();
    sendJson(req, res, 200, { ok: true });
    return;
  }

  // Endpoint: Obtener plantilla ideal de un usuario (lectura pública, escritura requiere auth)
  if (reqUrl.pathname === '/api/squad' && req.method === 'GET') {
    const phaseCheck = await checkPhaseConsistency(req, res);
    if (!phaseCheck) return;
    const auth = authenticate(req);
    const username = reqUrl.searchParams.get('username') || (auth.ok ? auth.username : null);
    if (!username) {
      sendJson(req, res, 400, { ok: false, error: 'Parámetro username requerido' });
      return;
    }
    // Privacidad pre-temporada: solo el propio usuario puede ver su plantilla
    const fase = await getFaseJuego();
    const isPublic = fase !== 'FASE_PRETEMPORADA';
    if (!isPublic && (!auth.ok || auth.username !== username)) {
      sendJson(req, res, 403, { ok: false, error: 'Solo puedes ver tu propia plantilla' });
      return;
    }
    const targetUser = await User.findOne({ username: username.toLowerCase() }, 'isGuest username');
    if (!targetUser) {
      sendJson(req, res, 404, { ok: false, error: 'Usuario no encontrado' });
      return;
    }
    const viewer = await resolveViewer(req);
    if (targetUser.isGuest && !canSeeGuests(viewer)) {
      sendJson(req, res, 404, { ok: false, error: 'Usuario no encontrado' });
      return;
    }
    const result = await getSquad(username);
    sendJsonPrivate(req, res, result.ok ? 200 : 404, result, 300);
    return;
  }

  // Endpoint: Obtener plantillas de TODOS los usuarios (una sola query)
  if (reqUrl.pathname === '/api/squad/all' && req.method === 'GET') {
    const phaseCheck = await checkPhaseConsistency(req, res);
    if (!phaseCheck) return;
    const auth = authenticate(req);
    try {
      const fase = await getFaseJuego();
      const isPublic = fase !== 'FASE_PRETEMPORADA';
      if (!isPublic && !auth.ok) {
        sendJson(req, res, 401, { ok: false, error: 'Autenticación requerida durante la fase de edición' });
        return;
      }
      const viewer = await resolveViewer(req);
      const query = isPublic
        ? User.find(guestReadFilter(viewer), 'username squad')
        : User.find({ username: auth.username }, 'username squad');
      const users = await query;
      const squads = {};
      for (const user of users) {
        if (user.squad && user.squad.length > 0) {
          squads[user.username] = user.squad;
        }
      }
      sendJsonPrivate(req, res, 200, { ok: true, squads }, isPublic ? 300 : 0);
    } catch (e) {
      sendJson(req, res, 500, { ok: false, error: 'Error al obtener plantillas' });
    }
    return;
  }

  // Endpoint: Guardar/actualizar plantilla ideal de un usuario
  if (reqUrl.pathname === '/api/squad' && req.method === 'PUT') {
    const phaseCheck = await checkPhaseConsistency(req, res);
    if (!phaseCheck) return;
    const auth = authenticate(req);
    if (!auth.ok) {
      sendJson(req, res, auth.status, { ok: false, error: auth.error });
      return;
    }
    const squadUser = await User.findOne({ username: auth.username });
    if (!squadUser) {
      sendJson(req, res, 404, { ok: false, error: 'Usuario no encontrado' });
      return;
    }
    const fase = await getFaseJuego();
    const guestBypass = bypassesGameLocks(squadUser, await getGuestEditingEnabled());
    if (!guestBypass && fase !== 'FASE_PRETEMPORADA') {
      sendJson(req, res, 403, { ok: false, error: 'La plantilla esta bloqueada' });
      return;
    }
    const authRateResult = authenticatedLimiter(req);
    if (!authRateResult.ok) {
      sendJson(req, res, authRateResult.status, { ok: false, error: authRateResult.error });
      return;
    }
    const body = await parseBody(req);
    if (!body || body.__error) {
      const status = body?.__error?.status || 400;
      sendJson(req, res, status, { ok: false, error: body?.__error?.error || 'Body inválido, se requiere squad' });
      return;
    }
    if (!body.squad) {
      sendJson(req, res, 400, { ok: false, error: 'Body inválido, se requiere squad' });
      return;
    }
    const result = await saveSquad(auth.username, body.squad);
    sendJson(req, res, result.ok ? 200 : 400, result);
    return;
  }

  // Endpoint: Total de matchstats (ligero, para polling)
  if (reqUrl.pathname === '/api/match-stats/updated' && req.method === 'GET') {
    const phaseCheck = await checkPhaseConsistency(req, res);
    if (!phaseCheck) return;
    try {
      const result = await MatchStats.findOne({}, 'eventId lastUpdated').sort({ lastUpdated: -1 });
      const count = await MatchStats.countDocuments();
      sendJson(req, res, 200, {
        ok: true,
        count,
        lastUpdated: result?.lastUpdated || null
      });
    } catch (e) {
      sendJson(req, res, 500, { ok: false, error: 'Error al obtener estado' });
    }
    return;
  }

  // Endpoint: Estadísticas de un partido (scraping Sofascore - se mantiene en GitHub)
  if (reqUrl.pathname.startsWith('/api/match-stats/') && req.method === 'GET') {
    const phaseCheck = await checkPhaseConsistency(req, res);
    if (!phaseCheck) return;
    const eventId = reqUrl.pathname.split('/api/match-stats/')[1];
    if (!eventId || isNaN(eventId)) {
      sendJson(req, res, 400, { ok: false, error: 'ID de partido inválido' });
      return;
    }
    try {
      const stats = await scrapMatchStats(Number(eventId));
      await MatchStats.findOneAndUpdate(
        { eventId: Number(eventId) },
        { eventId: Number(eventId), stats, lastUpdated: new Date() },
        { upsert: true, new: true }
      );
      sendJson(req, res, 200, stats);
    } catch (e) {
      const status = e.message === 'NOT_FOUND' ? 404 : 500;
      const error = e.message === 'NOT_FOUND' ? 'Partido no encontrado en Sofascore' : 'Error al obtener estadísticas del partido';
      sendJson(req, res, status, { ok: false, error });
    }
    return;
  }

  // Endpoint: salud del scraper live (sin datos internos)
  if (reqUrl.pathname === '/api/live/health' && req.method === 'GET') {
    try {
      const config = await GameConfig.findById('gameConfig', 'lastScrapeAt lastScrapeOk').lean();
      res.setHeader('Cache-Control', 'no-store');
      sendJson(req, res, 200, buildLiveHealth(config?.lastScrapeAt, config?.lastScrapeOk));
    } catch (e) {
      console.error('Error obteniendo health live:', e);
      sendJson(req, res, 500, { ok: false, lastScrapeAt: null });
    }
    return;
  }

  // Endpoint: eventos live (log) — full o delta
  if (reqUrl.pathname === '/api/live/events' && req.method === 'GET') {
    const phaseCheck = await checkPhaseConsistency(req, res);
    if (!phaseCheck) return;
    try {
      const serverNow = new Date().toISOString();
      const eventIdRaw = reqUrl.searchParams.get('eventId');
      let eventId = null;
      if (eventIdRaw != null) {
        if (!/^\d+$/.test(eventIdRaw) || Number(eventIdRaw) <= 0) {
          sendJson(req, res, 400, { ok: false, error: 'Parámetro eventId inválido' });
          return;
        }
        eventId = Number(eventIdRaw);
      }

      const sinceRaw = reqUrl.searchParams.get('since');
      const decision = resolveLiveEventsRequest({ sinceRaw });
      const wantSim = process.env.NODE_ENV !== 'production' && reqUrl.searchParams.get('source') === 'sim';
      const sourceFilter = wantSim ? { source: 'sim' } : { source: { $ne: 'sim' } };
      if (eventId != null) sourceFilter.eventId = eventId;
      const sourceKey = `${wantSim ? 'sim' : 'default'}:${eventId ?? ''}`;
      const sinceKey = decision.resync ? '__resync__'
        : (decision.full ? '' : decision.sinceDate.toISOString());
      const version = await currentLiveVersion(sourceFilter);

      if (decision.full) {
        const rate = liveNoSinceLimiter(req);
        if (!rate.ok) {
          sendJson(req, res, rate.status, { ok: false, error: rate.error });
          return;
        }
      }

      if (shouldReturn304({
        cached: liveBodyCache,
        version,
        since: sinceKey,
        source: sourceKey,
        ifNoneMatch: req.headers['if-none-match']
      })) {
        res.writeHead(304, {
          ETag: liveBodyCache.etag,
          'Cache-Control': 'public, max-age=28, stale-while-revalidate=56',
          'X-Server-Time': serverNow
        });
        res.end();
        return;
      }

      const page = await loadLiveEventsPage({
        LiveEvent,
        sinceRaw,
        eventId,
        source: wantSim ? 'sim' : 'default'
      });
      const data = page.data;
      const json = JSON.stringify(data);
      liveBodyCache = { source: sourceKey, version, since: sinceKey, etag: computeWeakEtag(json) };
      res.setHeader('X-Server-Time', serverNow);
      sendJson(req, res, 200, data, 28);
    } catch (e) {
      console.error('Error obteniendo eventos live:', e);
      sendJson(req, res, 500, { ok: false, error: 'Error al obtener eventos live' });
    }
    return;
  }

  // Endpoint: eliminar eventos de un partido (admin)
  if (reqUrl.pathname.startsWith('/api/live/events/') && req.method === 'DELETE') {
    const eventId = parseInt(reqUrl.pathname.split('/api/live/events/')[1]);
    if (isNaN(eventId)) {
      sendJson(req, res, 400, { ok: false, error: 'eventId inválido' });
      return;
    }
    const admin = await verifyAdmin(req);
    if (!admin) {
      sendJson(req, res, 403, { ok: false, error: 'Acceso denegado. Se requieren permisos de administrador.' });
      return;
    }
    try {
      const result = await LiveEvent.deleteMany({ eventId });
      sendJson(req, res, 200, { ok: true, deleted: eventId, count: result.deletedCount });
    } catch (e) {
      sendJson(req, res, 500, { ok: false, error: 'Error al eliminar eventos live' });
    }
    return;
  }

  // Endpoint: partidos live del día (colección temporal con TTL)
  if (reqUrl.pathname === '/api/live' && req.method === 'GET') {
    const phaseCheck = await checkPhaseConsistency(req, res);
    if (!phaseCheck) return;
    try {
      const docs = await LiveMatch.find({}).sort({ eventId: 1 }).lean();
      sendJson(req, res, 200, buildLiveResponse(docs));
    } catch (e) {
      sendJson(req, res, 500, { ok: false, error: 'Error al obtener partidos live' });
    }
    return;
  }

  // Endpoint: Obtener todos los matchstats
  if (reqUrl.pathname === '/api/match-stats' && req.method === 'GET') {
    const phaseCheck = await checkPhaseConsistency(req, res);
    if (!phaseCheck) return;
    try {
      const sinceResult = parseSinceParam(reqUrl.searchParams.get('since'));
      if (!sinceResult.ok) {
        sendJson(req, res, 400, { ok: false, error: 'Parámetro since inválido' });
        return;
      }
      const lastDoc = await MatchStats.findOne({}, { lastUpdated: 1 }).sort({ lastUpdated: -1 }).lean();
      const serverTime = lastDoc ? lastDoc.lastUpdated.toISOString() : null;
      const filter = sinceResult.date ? { lastUpdated: { $gt: sinceResult.date } } : {};
      const matchStats = await MatchStats.find(filter).sort({ eventId: 1 });
      sendJson(req, res, 200, { ok: true, matchStats, serverTime });
    } catch (e) {
      sendJson(req, res, 500, { ok: false, error: 'Error al obtener estadísticas' });
    }
    return;
  }

  // Endpoint: Eliminar un matchstat por eventId
  if (reqUrl.pathname.startsWith('/api/match-stats/') && req.method === 'DELETE') {
    const eventId = parseInt(reqUrl.pathname.split('/api/match-stats/')[1]);
    if (isNaN(eventId)) {
      sendJson(req, res, 400, { ok: false, error: 'eventId inválido' });
      return;
    }
    const admin = await verifyAdmin(req);
    if (!admin) {
      sendJson(req, res, 403, { ok: false, error: 'Acceso denegado. Se requieren permisos de administrador.' });
      return;
    }
    try {
      const result = await MatchStats.deleteOne({ eventId });
      if (result.deletedCount === 0) {
        sendJson(req, res, 404, { ok: false, error: 'MatchStat no encontrado' });
      } else {
        sendJson(req, res, 200, { ok: true, deleted: eventId });
      }
    } catch (e) {
      sendJson(req, res, 500, { ok: false, error: 'Error al eliminar estadísticas' });
    }
    return;
  }

  // Endpoint: Obtener predicciones de todos los usuarios
  if (reqUrl.pathname === '/api/predictions/all' && req.method === 'GET') {
    const phaseCheck = await checkPhaseConsistency(req, res);
    if (!phaseCheck) return;
    const auth = authenticate(req);
    try {
      const fase = await getFaseJuego();
      const isPublic = fase !== 'FASE_PRETEMPORADA';
      const hiddenFase = getHiddenFaseForOthers(fase);
      if ((!isPublic || hiddenFase) && !auth.ok) {
        sendJson(req, res, 401, { ok: false, error: 'Autenticación requerida durante la fase de edición' });
        return;
      }
      const viewer = await resolveViewer(req);
      const query = isPublic
        ? User.find(guestReadFilter(viewer), 'username predictions finalPredictions squad')
        : User.find({ username: auth.username }, 'username predictions finalPredictions squad');
      const users = await query;

      // Construir mapa eventId → fase para filtrar predicciones de la fase oculta
      let matchFaseMap = null;
      if (hiddenFase) {
        const map = getMatchFaseMap();
        matchFaseMap = Object.keys(map).length > 0 ? map : null;
      }

      const predictions = {};
      for (const user of users) {
        let userPredictions = user.predictions || {};
        if (hiddenFase && matchFaseMap && auth.ok && user.username !== auth.username) {
          userPredictions = {};
          for (const [eventId, pred] of Object.entries(user.predictions || {})) {
            if (matchFaseMap[eventId] !== hiddenFase) {
              userPredictions[eventId] = pred;
            }
          }
        }
        const hasPredictions = Object.keys(userPredictions).length > 0;
        const hasFinal = user.finalPredictions && Object.keys(user.finalPredictions).length > 0;
        const hasSquad = Array.isArray(user.squad) && user.squad.length > 0;
        if (hasPredictions || hasFinal || hasSquad) {
          predictions[user.username] = {
            predictions: userPredictions,
            finalPredictions: user.finalPredictions || null,
            squad: user.squad || null
          };
        }
      }
      sendJson(req, res, 200, { ok: true, predictions });
    } catch (e) {
      sendJson(req, res, 500, { ok: false, error: 'Error al obtener predicciones' });
    }
    return;
  }

  // Respuesta por defecto
  sendJson(req, res, 200, {
    status: 'ok',
    message: '¡Servidor Node.js activo y funcionando!',
    endpoints: {
      register: 'POST /api/auth/register',
      login: 'POST /api/auth/login',
      getProfile: 'GET /api/auth/profile (token JWT)',
      saveProfile: 'POST /api/auth/profile',
      changePassword: 'POST /api/auth/change-password',
      config: 'GET /api/config',
      adminFaseJuego: 'PUT /api/admin/fase-juego (admin)',
      adminConfig: 'PUT /api/admin/config (admin)',
      progress: 'GET /api/admin/progress (admin)',
      messages: 'GET /api/messages (auth)',
      readMessage: 'POST /api/messages/:id/read (auth)',
      createMessage: 'POST /api/admin/messages (admin)',
      deleteMessage: 'DELETE /api/admin/messages/:id (admin)',
      avatarsTaken: 'GET /api/avatars/taken',
      players: 'GET /api/players',
      getPredictions: 'GET /api/predictions?username=xxxx',
      savePredictions: 'PUT /api/predictions',
      confirmPredictions: 'POST /api/predictions/confirm',
      getFinalPredictions: 'GET /api/final-predictions?username=xxxx',
      saveFinalPredictions: 'PUT /api/final-predictions',
      getSquad: 'GET /api/squad?username=xxxx',
      saveSquad: 'PUT /api/squad',
      matchStats: 'GET /api/match-stats/:eventId'
    },
    timestamp: new Date().toISOString()
  });
}

// Envoltura global de errores: ninguna excepción no controlada debe dejar
// la petición colgada (en serverless unhandledRejection no mata un proceso
// de larga duración, pero sí deja la invocación sin respuesta).
const server = http.createServer(async (req, res) => {
  try {
    await handleRequest(req, res);
  } catch (error) {
    console.error(`Error no controlado (${req.method} ${req.url}):`, error);
    try {
      if (!res.headersSent) {
        sendJson(req, res, 500, { ok: false, error: 'Error interno del servidor' });
      } else if (!res.writableEnded) {
        res.end();
      }
    } catch (e) {
      // La respuesta ya se cerró por otro motivo; nada que hacer
    }
  }
});

server.listen(PORT, () => {
  console.log(`Servidor escuchando en el puerto ${PORT} (http://localhost:${PORT})`);
});
