import "dotenv/config";
import express from "express";
import multer from "multer";
import fs from "fs";
import path from "path";
import crypto from "crypto";
import { GoogleGenAI, Type } from "@google/genai";

const app = express();
const upload = multer({ storage: multer.memoryStorage() });
const ai = process.env.GEMINI_API_KEY
  ? new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY })
  : null;

const DB_FILE = process.env.DB_PATH || "./db.json";
const PORT = process.env.PORT || 3000;

const HOURLY_BACKUP_MS = 60 * 60 * 1000;
const DAILY_BACKUP_MS = 24 * 60 * 60 * 1000;
const MAX_HOURLY_BACKUPS = 24;
const MAX_DAILY_BACKUPS = 14;

function getDbDir() {
  return path.dirname(path.resolve(DB_FILE));
}

function getBackupDir() {
  return path.join(getDbDir(), "backups");
}

function ensureDbDir() {
  const dir = getDbDir();
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

function ensureBackupDir() {
  const backupDir = getBackupDir();
  if (!fs.existsSync(backupDir)) {
    fs.mkdirSync(backupDir, { recursive: true });
  }
  return backupDir;
}

const defaultAdminPin = process.env.CLAN_PIN || process.env.ADMIN_PIN || "1234";
const defaultOfficerPin = process.env.OFFICER_PIN || defaultAdminPin;
let adminPin = defaultAdminPin;
let officerPin = defaultOfficerPin;
const activeTokens = new Map();

const loginAttempts = new Map();
const MAX_LOGIN_ATTEMPTS = 6;
const LOGIN_BLOCK_MS = 15 * 60 * 1000;

const apiRateBuckets = new Map();
const API_WINDOW_MS = 60 * 1000;
const API_MAX_PER_WINDOW = 120;

function getClientKey(req) {
  const forwarded = req.headers["x-forwarded-for"];
  if (typeof forwarded === "string" && forwarded.trim()) {
    return forwarded.split(",")[0].trim();
  }
  return req.ip || req.socket?.remoteAddress || "unknown";
}

function checkLoginLock(key) {
  const now = Date.now();
  const entry = loginAttempts.get(key);
  if (!entry) return { blocked: false, retryAfterSec: 0 };

  if (entry.blockedUntil && entry.blockedUntil > now) {
    return {
      blocked: true,
      retryAfterSec: Math.ceil((entry.blockedUntil - now) / 1000),
    };
  }

  if (entry.blockedUntil && entry.blockedUntil <= now) {
    loginAttempts.delete(key);
    return { blocked: false, retryAfterSec: 0 };
  }

  return { blocked: false, retryAfterSec: 0 };
}

function recordFailedLogin(key) {
  const now = Date.now();
  const entry = loginAttempts.get(key) || { count: 0, firstAttemptAt: now, blockedUntil: 0 };
  if (now - entry.firstAttemptAt > LOGIN_BLOCK_MS) {
    entry.count = 0;
    entry.firstAttemptAt = now;
  }
  entry.count += 1;
  if (entry.count >= MAX_LOGIN_ATTEMPTS) {
    entry.blockedUntil = now + LOGIN_BLOCK_MS;
  }
  loginAttempts.set(key, entry);
}

app.disable("x-powered-by");

app.use((req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "SAMEORIGIN");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  next();
});

app.use("/api", (req, res, next) => {
  const key = getClientKey(req);
  const now = Date.now();
  const bucket = apiRateBuckets.get(key);
  if (!bucket || now - bucket.windowStart > API_WINDOW_MS) {
    apiRateBuckets.set(key, { count: 1, windowStart: now });
    return next();
  }
  bucket.count += 1;
  if (bucket.count > API_MAX_PER_WINDOW) {
    return res.status(429).json({ error: "Слишком много запросов к API, попробуйте чуть позже" });
  }
  next();
});

app.use(express.json({ limit: "5mb" }));
app.use(express.static("./public"));

const defaultDB = {
  clanName: "Clan Hub",
  officerPin: defaultOfficerPin,
  players: [],
  squads: [],
  matches: [],
  seasons: [{ id: "s-main", name: "Основной сезон", startedLabel: "Старт" }],
  activeSeasonId: "s-main",
  matchSeasonMap: {},
  excusedMatches: {},
  absentMatches: {},
  auditLogs: [],
};

function normalizeDB(raw) {
  const base = raw && typeof raw === "object" ? raw : {};
  const players = Array.isArray(base.players)
    ? base.players
        .map((p) => ({
          nick: String(p.nick || "").trim(),
          active: p.active !== false,
          benchReason: String(p.benchReason || ""),
          note: String(p.note || ""),
          squad: p.squad || null,
          squadHistory: Array.isArray(p.squadHistory) ? p.squadHistory : [],
        }))
        .filter((p) => p.nick)
    : [];

  const squads = Array.isArray(base.squads)
    ? base.squads.map((s) => ({
        id: String(s.id || crypto.randomUUID()),
        name: String(s.name || "Отряд").trim(),
        map: String(s.map || "Низина").trim(),
        goal: String(s.goal || "").trim(),
      }))
    : [];

  const matches = Array.isArray(base.matches)
    ? base.matches.map((m) => ({
        id: String(m.id || crypto.randomUUID()),
        date: String(m.date || ""),
        time: String(m.time || ""),
        map: String(m.map || "Низина"),
        enemy: String(m.enemy || "Противник"),
        ourPoints: Number(m.ourPoints) || 0,
        enemyPoints: Number(m.enemyPoints) || 0,
        result: m.result === "loss" ? "loss" : "win",
        players: Array.isArray(m.players)
          ? m.players
              .map((mp) => ({
                nick: String(mp.nick || "").trim(),
                kills: Number(mp.kills) || 0,
                deaths: Number(mp.deaths) || 0,
                assists: Number(mp.assists) || 0,
                treasury: Number(mp.treasury) || 0,
                score: Number(mp.score) || 0,
                rank: String(mp.rank || ""),
              }))
              .filter((mp) => mp.nick)
          : [],
      }))
    : [];

  const seasons =
    Array.isArray(base.seasons) && base.seasons.length
      ? base.seasons.map((s) => ({
          id: String(s.id || crypto.randomUUID()),
          name: String(s.name || "Сезон").trim(),
          startedLabel: String(s.startedLabel || "").trim(),
        }))
      : [{ id: "s-main", name: "Основной сезон", startedLabel: "Старт" }];

  const activeSeasonId =
    typeof base.activeSeasonId === "string" && seasons.some((s) => s.id === base.activeSeasonId)
      ? base.activeSeasonId
      : seasons[0].id;

  const matchSeasonMap =
    base.matchSeasonMap && typeof base.matchSeasonMap === "object" && !Array.isArray(base.matchSeasonMap)
      ? base.matchSeasonMap
      : {};

  const excusedMatches =
    base.excusedMatches && typeof base.excusedMatches === "object" && !Array.isArray(base.excusedMatches)
      ? base.excusedMatches
      : {};

  const absentMatches =
    base.absentMatches && typeof base.absentMatches === "object" && !Array.isArray(base.absentMatches)
      ? base.absentMatches
      : {};

  const auditLogs = Array.isArray(base.auditLogs) ? base.auditLogs : [];
  const resolvedOfficerPin =
    typeof base.officerPin === "string" && base.officerPin.trim().length >= 4
      ? base.officerPin.trim()
      : defaultOfficerPin;

  return {
    clanName: String(base.clanName || "Clan Hub"),
    officerPin: resolvedOfficerPin,
    players,
    squads,
    matches,
    seasons,
    activeSeasonId,
    matchSeasonMap,
    excusedMatches,
    absentMatches,
    auditLogs,
  };
}

function readDB() {
  ensureDbDir();
  if (!fs.existsSync(DB_FILE)) {
    const initial = normalizeDB(defaultDB);
    fs.writeFileSync(DB_FILE, JSON.stringify(initial, null, 2), "utf8");
    officerPin = initial.officerPin;
    return initial;
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(DB_FILE, "utf8"));
    const normalized = normalizeDB(parsed);
    officerPin = normalized.officerPin;
    return normalized;
  } catch {
    const initial = normalizeDB(defaultDB);
    fs.writeFileSync(DB_FILE, JSON.stringify(initial, null, 2), "utf8");
    officerPin = initial.officerPin;
    return initial;
  }
}

function writeDB(db) {
  ensureDbDir();
  const normalized = normalizeDB(db);
  normalized.officerPin = officerPin;
  fs.writeFileSync(DB_FILE, JSON.stringify(normalized, null, 2), "utf8");
}

function pruneBackups(prefix, maxKeep) {
  const backupDir = ensureBackupDir();
  const files = fs
    .readdirSync(backupDir)
    .filter((f) => f.startsWith(`${prefix}-`) && f.endsWith(".json"))
    .sort();
  if (files.length > maxKeep) {
    const toDelete = files.slice(0, files.length - maxKeep);
    for (const file of toDelete) {
      fs.unlinkSync(path.join(backupDir, file));
    }
  }
}

function runScheduledBackup(kind) {
  try {
    const db = readDB();
    const backupDir = ensureBackupDir();
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const filePath = path.join(backupDir, `${kind}-${stamp}.json`);
    const safeCopy = {
      clanName: db.clanName,
      players: db.players,
      squads: db.squads,
      matches: db.matches,
      seasons: db.seasons,
      activeSeasonId: db.activeSeasonId,
      matchSeasonMap: db.matchSeasonMap,
      excusedMatches: db.excusedMatches,
      absentMatches: db.absentMatches,
      savedAt: new Date().toISOString(),
      kind,
    };
    fs.writeFileSync(filePath, JSON.stringify(safeCopy, null, 2), "utf8");
    if (kind === "hourly") {
      pruneBackups("hourly", MAX_HOURLY_BACKUPS);
    } else if (kind === "daily") {
      pruneBackups("daily", MAX_DAILY_BACKUPS);
    }
  } catch (err) {
    console.error(`BACKUP (${kind}) ERROR:`, err);
  }
}

function formatTimeNow() {
  return new Date().toLocaleString("ru-RU", {
    day: "2-digit",
    month: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function makeSnapshot(db) {
  return {
    clanName: db.clanName,
    players: JSON.parse(JSON.stringify(db.players)),
    squads: JSON.parse(JSON.stringify(db.squads)),
    matches: JSON.parse(JSON.stringify(db.matches)),
  };
}

function addAuditLog(db, actor, action, details, targetNick = "", snapshot = null) {
  if (!Array.isArray(db.auditLogs)) db.auditLogs = [];
  db.auditLogs.unshift({
    id: crypto.randomUUID(),
    time: formatTimeNow(),
    actor: actor || "Admin",
    action,
    details,
    targetNick,
    snapshot,
    reverted: false,
  });
  if (db.auditLogs.length > 200) {
    db.auditLogs = db.auditLogs.slice(0, 200);
  }
}

function getSession(req) {
  const token = req.headers["x-admin-token"];
  if (!token || !activeTokens.has(token)) return null;
  return activeTokens.get(token);
}

function requireAdmin(req, res, next) {
  const session = getSession(req);
  if (!session) {
    return res.status(401).json({ error: "Требуется авторизация главы или офицера" });
  }
  req.session = session;
  next();
}

function publicState(db, req) {
  const session = getSession(req);
  const isAdmin = Boolean(session);
  return {
    clanName: db.clanName,
    players: db.players,
    squads: db.squads,
    matches: db.matches,
    seasons: db.seasons,
    activeSeasonId: db.activeSeasonId,
    matchSeasonMap: db.matchSeasonMap,
    excusedMatches: db.excusedMatches,
    absentMatches: db.absentMatches,
    auditLogs: isAdmin ? db.auditLogs : [],
    isAdmin,
    role: session ? session.role : null,
    actor: session ? session.actor : null,
  };
}

const matchSchema = {
  type: Type.OBJECT,
  properties: {
    clan: { type: Type.STRING, nullable: true },
    enemy: { type: Type.STRING, nullable: true },
    ourPoints: { type: Type.INTEGER, nullable: true },
    enemyPoints: { type: Type.INTEGER, nullable: true },
    players: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          place: { type: Type.INTEGER, nullable: true },
          nick: { type: Type.STRING },
          kills: { type: Type.INTEGER },
          deaths: { type: Type.INTEGER },
          assists: { type: Type.INTEGER },
          treasury: { type: Type.INTEGER, nullable: true },
          score: { type: Type.INTEGER },
          rank: { type: Type.STRING, nullable: true },
        },
        required: ["nick", "kills", "deaths", "assists", "score"],
      },
    },
  },
  required: ["players"],
};

app.post("/api/auth/login", (req, res) => {
  const clientKey = getClientKey(req);
  const lock = checkLoginLock(clientKey);
  if (lock.blocked) {
    return res.status(429).json({
      error: `Слишком много неудачных попыток. Повторите через ${lock.retryAfterSec} сек.`,
    });
  }

  const db = readDB();
  const { pin, actor } = req.body || {};
  const cleanPin = String(pin || "").trim();
  let role = null;

  if (cleanPin === String(adminPin).trim()) {
    role = "leader";
  } else if (cleanPin === String(db.officerPin || officerPin).trim()) {
    role = "officer";
  }

  if (!role) {
    recordFailedLogin(clientKey);
    return res.status(401).json({ error: "Неверный PIN-код" });
  }

  loginAttempts.delete(clientKey);
  const token = crypto.randomBytes(24).toString("hex");
  const cleanActor = String(actor || (role === "leader" ? "Admin" : "Офицер")).trim() || "Admin";
  activeTokens.set(token, { actor: cleanActor, role });
  res.json({ ok: true, token, actor: cleanActor, role });
});

app.post("/api/auth/logout", (req, res) => {
  const token = req.headers["x-admin-token"];
  if (token) activeTokens.delete(token);
  res.json({ ok: true });
});

app.post("/api/auth/officer-pin", requireAdmin, (req, res) => {
  const nextPin = String((req.body && req.body.pin) || "").trim();
  if (nextPin.length < 4) {
    return res.status(400).json({ error: "PIN-код должен быть не короче 4 символов" });
  }
  officerPin = nextPin;
  const db = readDB();
  db.officerPin = nextPin;
  addAuditLog(db, req.session.actor, "OFFICER_PIN", "Обновлён PIN-код доступа для офицеров");
  writeDB(db);
  res.json(publicState(db, req));
});

app.get("/api/state", (req, res) => {
  const db = readDB();
  res.json(publicState(db, req));
});

app.post("/api/players", requireAdmin, (req, res) => {
  const nick = String((req.body && req.body.nick) || "").trim();
  const note = String((req.body && req.body.note) || "").trim();
  if (!nick) return res.status(400).json({ error: "Укажите ник игрока" });

  const db = readDB();
  if (db.players.some((p) => p.nick.toLowerCase() === nick.toLowerCase())) {
    return res.status(400).json({ error: "Такой игрок уже есть в составе" });
  }

  const snap = makeSnapshot(db);
  db.players.push({
    nick,
    active: true,
    benchReason: "",
    note,
    squad: null,
    squadHistory: [],
  });
  addAuditLog(db, req.session.actor, "PLAYER_ADD", `Добавлен боец ${nick}${note ? ` (${note})` : ""}`, nick, snap);
  writeDB(db);
  res.json(publicState(db, req));
});

app.post("/api/players/restore-all", requireAdmin, (req, res) => {
  const db = readDB();
  const snap = makeSnapshot(db);
  let count = 0;
  for (const p of db.players) {
    if (p.active === false) {
      p.active = true;
      p.benchReason = "";
      count++;
    }
  }
  if (count > 0) {
    addAuditLog(db, req.session.actor, "RESTORE_ALL", `Возвращено с запаса бойцов: ${count}`, "", snap);
    writeDB(db);
  }
  res.json(publicState(db, req));
});

app.patch("/api/players/:encodedNick", requireAdmin, (req, res) => {
  const targetNick = decodeURIComponent(req.params.encodedNick || "");
  const db = readDB();
  const player = db.players.find((p) => p.nick.toLowerCase() === targetNick.toLowerCase());
  if (!player) return res.status(404).json({ error: "Боец не найден" });

  const snap = makeSnapshot(db);
  const body = req.body || {};
  const changes = [];

  if (typeof body.note === "string") {
    const cleanNote = body.note.trim();
    if (cleanNote !== player.note) {
      player.note = cleanNote;
      changes.push(`заметка: "${cleanNote || "—"}"`);
    }
  }

  if (typeof body.active === "boolean") {
    if (body.active !== player.active) {
      player.active = body.active;
      if (!body.active) {
        player.squad = null;
        player.benchReason = String(body.benchReason || "").trim();
        changes.push(`переведён в запас${player.benchReason ? ` (${player.benchReason})` : ""}`);
      } else {
        player.benchReason = "";
        changes.push("возвращён в состав");
      }
    }
  }

  if (typeof body.nick === "string") {
    const nextNick = body.nick.trim();
    if (nextNick && nextNick !== player.nick) {
      if (db.players.some((p) => p !== player && p.nick.toLowerCase() === nextNick.toLowerCase())) {
        return res.status(400).json({ error: "Такой ник уже занят" });
      }
      const oldNick = player.nick;
      player.nick = nextNick;
      for (const m of db.matches) {
        for (const mp of m.players) {
          if (mp.nick.toLowerCase() === oldNick.toLowerCase()) {
            mp.nick = nextNick;
          }
        }
      }
      changes.push(`ник: ${oldNick} → ${nextNick}`);
    }
  }

  if (changes.length) {
    addAuditLog(db, req.session.actor, "PLAYER_EDIT", `${player.nick}: ${changes.join(", ")}`, player.nick, snap);
    writeDB(db);
  }
  res.json(publicState(db, req));
});

app.delete("/api/players/:encodedNick", requireAdmin, (req, res) => {
  const targetNick = decodeURIComponent(req.params.encodedNick || "");
  const db = readDB();
  const idx = db.players.findIndex((p) => p.nick.toLowerCase() === targetNick.toLowerCase());
  if (idx === -1) return res.status(404).json({ error: "Боец не найден" });

  const snap = makeSnapshot(db);
  const removed = db.players[idx];
  db.players.splice(idx, 1);
  addAuditLog(db, req.session.actor, "PLAYER_DELETE", `Удалён боец ${removed.nick}`, removed.nick, snap);
  writeDB(db);
  res.json(publicState(db, req));
});

app.post("/api/squads", requireAdmin, (req, res) => {
  const name = String((req.body && req.body.name) || "").trim();
  const map = String((req.body && req.body.map) || "Низина").trim();
  const goal = String((req.body && req.body.goal) || "").trim();
  if (!name) return res.status(400).json({ error: "Укажите название отряда" });

  const db = readDB();
  const snap = makeSnapshot(db);
  const id = "sq-" + crypto.randomBytes(4).toString("hex");
  db.squads.push({ id, name, map, goal });
  addAuditLog(db, req.session.actor, "SQUAD_ADD", `Создан отряд "${name}" (${map})`, "", snap);
  writeDB(db);
  res.json(publicState(db, req));
});

app.patch("/api/squads/:id", requireAdmin, (req, res) => {
  const db = readDB();
  const sq = db.squads.find((s) => s.id === req.params.id);
  if (!sq) return res.status(404).json({ error: "Отряд не найден" });

  const snap = makeSnapshot(db);
  const body = req.body || {};
  if (typeof body.name === "string" && body.name.trim()) sq.name = body.name.trim();
  if (typeof body.goal === "string") sq.goal = body.goal.trim();

  addAuditLog(db, req.session.actor, "SQUAD_EDIT", `Обновлён отряд "${sq.name}"`, "", snap);
  writeDB(db);
  res.json(publicState(db, req));
});

app.delete("/api/squads/:id", requireAdmin, (req, res) => {
  const db = readDB();
  const idx = db.squads.findIndex((s) => s.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: "Отряд не найден" });

  const snap = makeSnapshot(db);
  const [removed] = db.squads.splice(idx, 1);
  for (const p of db.players) {
    if (p.squad === removed.id) p.squad = null;
  }
  addAuditLog(db, req.session.actor, "SQUAD_DELETE", `Удалён отряд "${removed.name}"`, "", snap);
  writeDB(db);
  res.json(publicState(db, req));
});

app.post("/api/assign-squad", requireAdmin, (req, res) => {
  const nick = String((req.body && req.body.nick) || "").trim();
  const squadId = req.body && req.body.squadId ? String(req.body.squadId) : null;

  const db = readDB();
  const player = db.players.find((p) => p.nick.toLowerCase() === nick.toLowerCase());
  if (!player) return res.status(404).json({ error: "Боец не найден" });

  let squadName = "Лавка (без отряда)";
  if (squadId) {
    const sq = db.squads.find((s) => s.id === squadId);
    if (!sq) return res.status(404).json({ error: "Отряд не найден" });
    const count = db.players.filter((p) => p.squad === squadId && p.nick !== player.nick).length;
    if (count >= 5) return res.status(400).json({ error: "В отряде уже максимум 5 бойцов" });
    squadName = `${sq.name} (${sq.map})`;
  }

  const snap = makeSnapshot(db);
  player.squad = squadId;
  player.active = true;
  player.benchReason = "";
  player.squadHistory.unshift({ squadName, time: formatTimeNow() });
  player.squadHistory = player.squadHistory.slice(0, 20);

  addAuditLog(db, req.session.actor, "SQUAD_ASSIGN", `${player.nick} → ${squadName}`, player.nick, snap);
  writeDB(db);
  res.json(publicState(db, req));
});

app.post("/api/parse-screen", requireAdmin, upload.single("screen"), async (req, res) => {
  try {
    if (!ai) {
      return res.status(400).json({ error: "Не задан GEMINI_API_KEY в файле .env" });
    }
    if (!req.file) {
      return res.status(400).json({ error: "Файл не прикреплён" });
    }

    const db = readDB();
    const knownNicks = db.players.map((p) => p.nick).join(", ");

    const response = await ai.models.generateContent({
      model: "gemini-2.5-flash",
      contents: [
        {
          inlineData: {
            mimeType: req.file.mimetype,
            data: req.file.buffer.toString("base64"),
          },
        },
        `Это скриншот сводки с поля боя в Stalcraft. В таблице сверху вниз идут строки игроков (может быть до 20+ строк, включая нижние строки с малым счётом или нулями).
Известные ники бойцов клана (если ник на скрине совпадает с точностью до регистра — сохраняй точное написание): ${knownNicks || "нет"}.
Пройди КАЖДУЮ строку таблицы сверху вниз от первой до самой последней и вытащи:
1) Название нашего клана (clan), противника (enemy), очки команд (ourPoints, enemyPoints).
2) Для КАЖДОЙ строки таблицы: place (номер строки), nick (ник), kills (У), deaths (С), assists (П), treasury (Казна), score (Счёт), rank (Ранг).
Не пропускай нижние строки таблицы, даже если текст тусклый или значения равны 0.`,
      ],
      config: {
        responseMimeType: "application/json",
        responseSchema: matchSchema,
        temperature: 0,
      },
    });

    const rawText = response.text || "{}";
    const parsed = JSON.parse(rawText);
    return res.json({
      clan: parsed.clan || db.clanName,
      enemy: parsed.enemy || "Противник",
      ourPoints: Number(parsed.ourPoints) || 0,
      enemyPoints: Number(parsed.enemyPoints) || 0,
      players: Array.isArray(parsed.players) ? parsed.players : [],
    });
  } catch (err) {
    console.error("PARSE SCREEN ERROR:", err);
    return res.status(500).json({ error: err.message || "Ошибка при распознавании скрина" });
  }
});

function sanitizeMatchPlayers(rawPlayers, db) {
  const cleanList = [];
  for (const mp of Array.isArray(rawPlayers) ? rawPlayers : []) {
    const nick = String((mp && mp.nick) || "").trim();
    if (!nick) continue;
    cleanList.push({
      nick,
      kills: Number(mp.kills) || 0,
      deaths: Number(mp.deaths) || 0,
      assists: Number(mp.assists) || 0,
      treasury: Number(mp.treasury) || 0,
      score: Number(mp.score) || 0,
      rank: String((mp && mp.rank) || "").trim(),
    });
    if (!db.players.some((p) => p.nick.toLowerCase() === nick.toLowerCase())) {
      db.players.push({
        nick,
        active: true,
        benchReason: "",
        note: "",
        squad: null,
        squadHistory: [],
      });
    }
  }
  return cleanList;
}

app.post("/api/matches", requireAdmin, (req, res) => {
  const body = req.body || {};
  const db = readDB();
  const snap = makeSnapshot(db);

  const players = sanitizeMatchPlayers(body.players, db);
  const match = {
    id: crypto.randomUUID(),
    date: String(body.date || "").trim() || new Date().toLocaleDateString("ru-RU", { day: "2-digit", month: "2-digit" }),
    map: String(body.map || "Низина").trim(),
    enemy: String(body.enemy || "Противник").trim(),
    ourPoints: Number(body.ourPoints) || 0,
    enemyPoints: Number(body.enemyPoints) || 0,
    result: body.result === "loss" ? "loss" : "win",
    players,
  };

  db.matches.unshift(match);
  addAuditLog(db, req.session.actor, "MATCH_ADD", `Добавлен КВ vs ${match.enemy} (${match.map}, ${match.ourPoints}:${match.enemyPoints})`, "", snap);
  writeDB(db);
  res.json(publicState(db, req));
});

app.put("/api/matches/:id", requireAdmin, (req, res) => {
  const db = readDB();
  const idx = db.matches.findIndex((m) => m.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: "Матч не найден" });

  const snap = makeSnapshot(db);
  const body = req.body || {};
  const current = db.matches[idx];

  db.matches[idx] = {
    ...current,
    date: String(body.date ?? current.date).trim(),
    map: String(body.map ?? current.map).trim(),
    enemy: String(body.enemy ?? current.enemy).trim(),
    ourPoints: Number(body.ourPoints ?? current.ourPoints) || 0,
    enemyPoints: Number(body.enemyPoints ?? current.enemyPoints) || 0,
    result: body.result === "loss" ? "loss" : "win",
    players: sanitizeMatchPlayers(body.players ?? current.players, db),
  };

  addAuditLog(db, req.session.actor, "MATCH_EDIT", `Изменён КВ vs ${db.matches[idx].enemy} (${db.matches[idx].date})`, "", snap);
  writeDB(db);
  res.json(publicState(db, req));
});

app.post("/api/matches/:id/attendance", requireAdmin, (req, res) => {
  const nick = String((req.body && req.body.nick) || "").trim();
  const present = Boolean(req.body && req.body.present);
  if (!nick) return res.status(400).json({ error: "Не указан ник бойца" });

  const db = readDB();
  const match = db.matches.find((m) => m.id === req.params.id);
  if (!match) return res.status(404).json({ error: "Матч не найден" });

  const snap = makeSnapshot(db);
  const existingIdx = match.players.findIndex((mp) => mp.nick.toLowerCase() === nick.toLowerCase());

  if (present && existingIdx === -1) {
    match.players.push({ nick, kills: 0, deaths: 0, assists: 0, treasury: 0, score: 0, rank: "" });
    addAuditLog(db, req.session.actor, "ATTENDANCE_SET", `Отмечена явка ${nick} на КВ vs ${match.enemy} (${match.date})`, nick, snap);
  } else if (!present && existingIdx !== -1) {
    match.players.splice(existingIdx, 1);
    addAuditLog(db, req.session.actor, "ATTENDANCE_CLEAR", `Снята явка ${nick} с КВ vs ${match.enemy} (${match.date})`, nick, snap);
  }

  writeDB(db);
  res.json(publicState(db, req));
});

app.delete("/api/matches/:id", requireAdmin, (req, res) => {
  const db = readDB();
  const idx = db.matches.findIndex((m) => m.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: "Матч не найден" });

  const snap = makeSnapshot(db);
  const [removed] = db.matches.splice(idx, 1);
  addAuditLog(db, req.session.actor, "MATCH_DELETE", `Удалён КВ vs ${removed.enemy} (${removed.date})`, "", snap);
  writeDB(db);
  res.json(publicState(db, req));
});

app.post("/api/audit/revert/:logId", requireAdmin, (req, res) => {
  const db = readDB();
  const log = db.auditLogs.find((l) => l.id === req.params.logId);
  if (!log || !log.snapshot || log.reverted) {
    return res.status(400).json({ error: "Нельзя откатить эту запись" });
  }

  const currentSnap = makeSnapshot(db);
  const restored = normalizeDB({
    ...db,
    clanName: log.snapshot.clanName,
    officerPin: db.officerPin,
    players: log.snapshot.players,
    squads: log.snapshot.squads,
    matches: log.snapshot.matches,
  });
  db.clanName = restored.clanName;
  db.players = restored.players;
  db.squads = restored.squads;
  db.matches = restored.matches;
  log.reverted = true;

  addAuditLog(db, req.session.actor, "AUDIT_REVERT", `Откат действия: ${log.details}`, log.targetNick || "", currentSnap);
  writeDB(db);
  res.json(publicState(db, req));
});

app.post("/api/meta-sync", requireAdmin, (req, res) => {
  const body = req.body || {};
  const db = readDB();
  if (Array.isArray(body.seasons) && body.seasons.length) db.seasons = body.seasons;
  if (typeof body.activeSeasonId === "string" && body.activeSeasonId) db.activeSeasonId = body.activeSeasonId;
  if (body.matchSeasonMap && typeof body.matchSeasonMap === "object" && !Array.isArray(body.matchSeasonMap)) {
    db.matchSeasonMap = body.matchSeasonMap;
  }
  if (body.excusedMatches && typeof body.excusedMatches === "object" && !Array.isArray(body.excusedMatches)) {
    db.excusedMatches = body.excusedMatches;
  }
  if (body.absentMatches && typeof body.absentMatches === "object" && !Array.isArray(body.absentMatches)) {
    db.absentMatches = body.absentMatches;
  }
  writeDB(db);
  res.json(publicState(db, req));
});

app.post("/api/backup/import", requireAdmin, (req, res) => {
  const body = req.body || {};
  if (!Array.isArray(body.players) || !Array.isArray(body.squads) || !Array.isArray(body.matches)) {
    return res.status(400).json({ error: "Некорректный формат JSON-бэкапа" });
  }

  const db = readDB();
  const snap = makeSnapshot(db);
  const imported = normalizeDB({
    clanName: body.clanName || db.clanName,
    officerPin: db.officerPin,
    players: body.players,
    squads: body.squads,
    matches: body.matches,
    seasons: body.seasons || db.seasons,
    activeSeasonId: body.activeSeasonId || db.activeSeasonId,
    matchSeasonMap: body.matchSeasonMap || db.matchSeasonMap,
    excusedMatches: body.excusedMatches || db.excusedMatches,
    absentMatches: body.absentMatches || db.absentMatches,
    auditLogs: db.auditLogs,
  });

  db.clanName = imported.clanName;
  db.players = imported.players;
  db.squads = imported.squads;
  db.matches = imported.matches;
  db.seasons = imported.seasons;
  db.activeSeasonId = imported.activeSeasonId;
  db.matchSeasonMap = imported.matchSeasonMap;
  db.excusedMatches = imported.excusedMatches;
  db.absentMatches = imported.absentMatches;

  addAuditLog(db, req.session.actor, "BACKUP_IMPORT", "Восстановлены данные клана из JSON-бэкапа", "", snap);
  writeDB(db);
  res.json(publicState(db, req));
});

function extractMembersList(payload) {
  if (!payload || typeof payload !== "object") return [];
  if (Array.isArray(payload)) return payload;
  const candidates = [
    payload.members,
    payload.players,
    payload.roster,
    payload.users,
    payload.data?.members,
    payload.data?.players,
    payload.data?.roster,
    payload.data,
  ];
  for (const c of candidates) {
    if (Array.isArray(c)) return c;
  }
  return [];
}

function mapRawMemberToPlayer(raw) {
  if (typeof raw === "string") {
    const nick = raw.trim();
    return nick ? { nick, note: "", meta: {} } : null;
  }
  if (!raw || typeof raw !== "object") return null;

  const nick = String(
    raw.nick ||
      raw.nickname ||
      raw.name ||
      raw.username ||
      raw.playerName ||
      raw.player_name ||
      ""
  ).trim();

  if (!nick) return null;

  const rankOrRole = String(
    raw.rank || raw.role || raw.position || raw.clanRank || raw.clan_rank || ""
  ).trim();

  const extraParts = [];
  if (rankOrRole) extraParts.push(rankOrRole);
  if (raw.id !== undefined && raw.id !== null) extraParts.push(`ID:${raw.id}`);
  if (raw.status) extraParts.push(`статус:${raw.status}`);
  if (raw.joinedAt || raw.joined_at) extraParts.push(`вступил:${raw.joinedAt || raw.joined_at}`);

  return {
    nick,
    note: extraParts.join(" · "),
    meta: raw,
  };
}

const STALZONE_CONFIG = {
  apiBase: (process.env.STALZONE_API_BASE || "https://eapi.stalzone.com").replace(/\/+$/, ""),
  authBase: (process.env.STALZONE_AUTH_BASE || "https://exbo.net").replace(/\/+$/, ""),
  region: process.env.STALZONE_REGION || "ru",
  clanId: process.env.STALZONE_CLAN_ID || "a0481c99-8e6b-4759-8d15-9560469f33c0",
  clientId: process.env.STALZONE_CLIENT_ID || "5668",
  clientSecret: process.env.STALZONE_CLIENT_SECRET || "nslvAxwnuRriwxDQOwzHfrRhiebExjhADXkNQjc0",
  redirectUri: process.env.STALZONE_REDIRECT_URI || "https://stalcraft-clan-production.up.railway.app",
};
const STALZONE_TOKEN_FILE = path.join(getDbDir(), ".stalzone-token.json");

function loadStalzoneToken() {
  try {
    if (process.env.STALZONE_USER_TOKEN && process.env.STALZONE_USER_TOKEN.trim()) {
      return { access_token: process.env.STALZONE_USER_TOKEN.trim() };
    }
    if (!fs.existsSync(STALZONE_TOKEN_FILE)) return null;
    return JSON.parse(fs.readFileSync(STALZONE_TOKEN_FILE, "utf8"));
  } catch {
    return null;
  }
}

function saveStalzoneToken(tokenPayload) {
  ensureDbDir();
  const data = {
    access_token: String(tokenPayload.access_token || "").trim(),
    refresh_token: tokenPayload.refresh_token ? String(tokenPayload.refresh_token) : "",
    expires_in: Number(tokenPayload.expires_in) || 0,
    savedAt: new Date().toISOString(),
  };
  fs.writeFileSync(STALZONE_TOKEN_FILE, JSON.stringify(data, null, 2), "utf8");
  return data;
}

function parseOAuthCodeFromInput(rawInput) {
  const clean = String(rawInput || "").trim();
  if (!clean) return "";
  try {
    const asUrl = new URL(clean);
    return (asUrl.searchParams.get("code") || "").trim();
  } catch {
    const match = clean.match(/[?&]code=([^&]+)/);
    if (match && match[1]) return decodeURIComponent(match[1]);
    return clean;
  }
}

app.get("/api/stalzone/status", requireAdmin, (req, res) => {
  const tokenData = loadStalzoneToken();
  const authorizeUrl =
    `${STALZONE_CONFIG.authBase}/oauth/authorize` +
    `?client_id=${encodeURIComponent(STALZONE_CONFIG.clientId)}` +
    `&redirect_uri=${encodeURIComponent(STALZONE_CONFIG.redirectUri)}` +
    `&response_type=code`;

  res.json({
    ok: true,
    hasToken: Boolean(tokenData && tokenData.access_token),
    savedAt: tokenData?.savedAt || null,
    clanId: STALZONE_CONFIG.clanId,
    region: STALZONE_CONFIG.region,
    redirectUri: STALZONE_CONFIG.redirectUri,
    authorizeUrl,
  });
});

app.post("/api/stalzone/exchange", requireAdmin, async (req, res) => {
  try {
    const code = parseOAuthCodeFromInput(req.body?.codeOrUrl || req.body?.code || "");
    if (!code) {
      return res.status(400).json({ error: "Вставьте ссылку с ?code=... или сам код авторизации" });
    }

    const tokenUrl = `${STALZONE_CONFIG.authBase}/oauth/token`;
    const params = new URLSearchParams({
      grant_type: "authorization_code",
      client_id: STALZONE_CONFIG.clientId,
      client_secret: STALZONE_CONFIG.clientSecret,
      redirect_uri: STALZONE_CONFIG.redirectUri,
      code,
    });

    const tokenRes = await fetch(tokenUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: params,
    });

    const rawBody = await tokenRes.text();
    let parsed = {};
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      parsed = {};
    }

    if (!tokenRes.ok || !parsed.access_token) {
      return res.status(502).json({
        error: `Не удалось обменять код на токен (${tokenRes.status})`,
        details: rawBody.slice(0, 400),
      });
    }

    const saved = saveStalzoneToken(parsed);
    const db = readDB();
    addAuditLog(db, req.session.actor, "STALZONE_AUTH", "Сохранён user access token для Stalzone API");
    writeDB(db);

    return res.json({
      ok: true,
      hasToken: true,
      savedAt: saved.savedAt,
    });
  } catch (err) {
    console.error("STALZONE EXCHANGE ERROR:", err);
    return res.status(500).json({ error: err.message || "Ошибка обмена кода на токен" });
  }
});

app.post("/api/stalzone/sync", requireAdmin, async (req, res) => {
  try {
    const tokenData = loadStalzoneToken();
    const manualToken = String(req.body?.token || "").trim();
    const accessToken = manualToken || tokenData?.access_token || "";

    if (!accessToken) {
      return res.status(400).json({
        error: "Нет user access token. Сначала авторизуйтесь через Stalzone и обменяйте код на токен.",
      });
    }

    const clanId = String(req.body?.clanId || STALZONE_CONFIG.clanId).trim();
    const region = String(req.body?.region || STALZONE_CONFIG.region).trim();
    const membersUrl = `${STALZONE_CONFIG.apiBase}/${encodeURIComponent(region)}/clan/${encodeURIComponent(clanId)}/members`;

    const apiRes = await fetch(membersUrl, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: "application/json",
      },
    });

    const rawText = await apiRes.text();
    let apiData = null;
    try {
      apiData = JSON.parse(rawText);
    } catch {
      apiData = null;
    }

    if (!apiRes.ok) {
      return res.status(502).json({
        error: `Stalzone API вернул ${apiRes.status}`,
        url: membersUrl,
        details: rawText.slice(0, 400),
      });
    }

    const rawList = extractMembersList(apiData);
    const parsedMembers = rawList
      .map(mapRawMemberToPlayer)
      .filter((item) => item && item.nick);

    const db = readDB();
    const snap = makeSnapshot(db);

    let added = 0;
    let updatedNotes = 0;

    for (const item of parsedMembers) {
      const existing = db.players.find(
        (p) => p.nick.toLowerCase() === item.nick.toLowerCase()
      );
      if (!existing) {
        db.players.push({
          nick: item.nick,
          active: true,
          benchReason: "",
          note: item.note,
          squad: null,
          squadHistory: [],
        });
        added++;
      } else if (item.note && !existing.note) {
        existing.note = item.note;
        updatedNotes++;
      }
    }

    addAuditLog(
      db,
      req.session.actor,
      "STALZONE_SYNC",
      `Синхронизация клана ${clanId} (${region}): +${added} новых, обновлено заметок: ${updatedNotes}`,
      "",
      snap
    );
    writeDB(db);

    return res.json({
      ok: true,
      added,
      updatedNotes,
      totalFound: parsedMembers.length,
      sampleRaw: rawList[0] || null,
      state: publicState(db, req),
    });
  } catch (err) {
    console.error("STALZONE SYNC ERROR:", err);
    return res.status(500).json({ error: err.message || "Ошибка синхронизации с Stalzone API" });
  }
});
// ... здесь идут твои роуты /api/stalzone/status, /api/stalzone/exchange и /api/stalzone/sync ...


const STALZONE_SYNC_INTERVAL_MS = 5 * 60 * 1000; // каждые 5 минут
let stalzoneSyncInProgress = false;

// Безопасная синхронизация без потери статы и настроек игроков
function mergeClanRosterSafely(db, parsedMembers) {
  if (!Array.isArray(db.players)) db.players = [];

  const apiNickSet = new Set(
    parsedMembers.map((m) => String(m.nick || "").trim().toLowerCase()).filter(Boolean)
  );

  let added = 0;
  let reactivated = 0;
  let deactivated = 0;

  // 1. Добавляем только тех, кого ещё нет в базе (или возвращаем вернувшихся)
  for (const member of parsedMembers) {
    const cleanNick = String(member.nick || "").trim();
    if (!cleanNick) continue;

    const existing = db.players.find(
      (p) => String(p.nick || "").trim().toLowerCase() === cleanNick.toLowerCase()
    );

    if (!existing) {
      db.players.push({
        nick: cleanNick,
        active: true,
        inClan: true,
        benchReason: "",
        note: member.note || "",
        squad: null,
        squadHistory: [],
      });
      added++;
    } else {
      existing.inClan = true;
      if (existing.active === false && existing.benchReason === "Нет в составе клана (API)") {
        existing.active = true;
        existing.benchReason = "";
        reactivated++;
      }
      if (!existing.note && member.note) {
        existing.note = member.note;
      }
    }
  }

  // 2. Тех, кого нет в актуальном списке API, не удаляем — помечаем неактивными, чтобы не ломать стату
  for (const player of db.players) {
    const nickLower = String(player.nick || "").trim().toLowerCase();
    if (!nickLower) continue;

    if (!apiNickSet.has(nickLower) && player.inClan !== false) {
      player.inClan = false;
      if (player.active !== false) {
        player.active = false;
        player.benchReason = player.benchReason || "Нет в составе клана (API)";
        deactivated++;
      }
    }
  }

  return { added, reactivated, deactivated, totalApi: parsedMembers.length };
}

async function runStalzoneSync({ source = "manual" } = {}) {
  if (stalzoneSyncInProgress) {
    return { ok: false, skipped: true, reason: "sync_already_running" };
  }
  stalzoneSyncInProgress = true;

  try {
    const tokenData = typeof loadStalzoneToken === "function" ? loadStalzoneToken() : null;
    const accessToken = tokenData?.access_token || "";
    if (!accessToken) {
      return { ok: false, error: "Токен не найден. Сначала пройди авторизацию через EXBO." };
    }

    const membersUrl = `${STALZONE_CONFIG.apiBase}/${encodeURIComponent(STALZONE_CONFIG.region)}/clan/${encodeURIComponent(STALZONE_CONFIG.clanId)}/members`;
    const apiRes = await fetch(membersUrl, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: "application/json",
      },
    });

    if (!apiRes.ok) {
      const errText = await apiRes.text().catch(() => "");
      return { ok: false, error: `API вернул ${apiRes.status}: ${errText.slice(0, 200)}` };
    }

    const apiData = await apiRes.json().catch(() => null);
    const rawList = typeof extractMembersList === "function" ? extractMembersList(apiData) : [];
    const parsedMembers = rawList
      .map((m) => (typeof mapRawMemberToPlayer === "function" ? mapRawMemberToPlayer(m) : m))
      .filter((item) => item && item.nick);

    const db = readDB();
    const stats = mergeClanRosterSafely(db, parsedMembers);

    if (stats.added > 0 || stats.reactivated > 0 || stats.deactivated > 0 || source === "manual") {
      if (typeof addAuditLog === "function") {
        addAuditLog(
          db,
          source === "manual" ? "Admin" : "AutoSync",
          source === "manual" ? "STALZONE_SYNC" : "STALZONE_AUTO_SYNC",
          `Синхронизация (${source}): +${stats.added} новых, возвращено ${stats.reactivated}, скрыто/неактивно ${stats.deactivated}`
        );
      }
      writeDB(db);
    }

    return { ok: true, ...stats };
  } catch (err) {
    console.error("STALZONE SYNC ERROR:", err);
    return { ok: false, error: err.message || "Ошибка синхронизации" };
  } finally {
    stalzoneSyncInProgress = false;
  }
}

// Роут для кнопки в админке сайта (проверь, что у тебя используется тот же middleware проверки админа)
app.post("/api/stalzone/sync-now", async (req, res) => {
  const result = await runStalzoneSync({ source: "manual" });
  if (!result.ok) {
    return res.status(400).json(result);
  }
  return res.json(result);
});

app.listen(PORT, () => {
  readDB();
  runScheduledBackup("hourly");
  runScheduledBackup("daily");
  setInterval(() => runScheduledBackup("hourly"), HOURLY_BACKUP_MS);
  setInterval(() => runScheduledBackup("daily"), DAILY_BACKUP_MS);
  setInterval(() => {
    runStalzoneSync({ source: "auto-5m" });
  }, STALZONE_SYNC_INTERVAL_MS);
  console.log(`LEGIO HUB running on http://localhost:${PORT}`);
});