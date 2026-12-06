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

function ensureDbDir() {
  const dir = path.dirname(path.resolve(DB_FILE));
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

let adminPin = process.env.CLAN_PIN || process.env.ADMIN_PIN || "1234";
let officerPin = process.env.OFFICER_PIN || adminPin;
const activeTokens = new Map();

app.use(express.json({ limit: "5mb" }));
app.use(express.static("./public"));

const defaultDB = {
  clanName: "Unknown Legio",
  players: [
    { nick: "hapka6411", active: true, benchReason: "", note: "Глава / Колл", squad: null, squadHistory: [] },
    { nick: "JesTerThe", active: true, benchReason: "", note: "", squad: null, squadHistory: [] },
  ],
  squads: [
    { id: "sq-1", name: "Основа / Центр", map: "Низина", goal: "Контроль центра и аирдропов" },
    { id: "sq-2", name: "Фланг / Разведка", map: "Низина", goal: "Поджим флангов и информация" },
    { id: "sq-3", name: "Штурм / Хвойник", map: "Хвойник", goal: "Врыв и удержание точек" },
    { id: "sq-4", name: "Основа / Бердовка", map: "Бердовка", goal: "Работа по позициям" },
  ],
  matches: [],
  auditLogs: [],
};

function normalizeDB(raw) {
  const base = raw && typeof raw === "object" ? raw : {};
  const players = Array.isArray(base.players)
    ? base.players.map((p) => ({
        nick: String(p.nick || "").trim(),
        active: p.active !== false,
        benchReason: String(p.benchReason || ""),
        note: String(p.note || ""),
        squad: p.squad || null,
        squadHistory: Array.isArray(p.squadHistory) ? p.squadHistory : [],
      })).filter((p) => p.nick)
    : [...defaultDB.players];

  const squads = Array.isArray(base.squads)
    ? base.squads.map((s) => ({
        id: String(s.id || crypto.randomUUID()),
        name: String(s.name || "Отряд").trim(),
        map: String(s.map || "Низина").trim(),
        goal: String(s.goal || "").trim(),
      }))
    : [...defaultDB.squads];

  const matches = Array.isArray(base.matches)
    ? base.matches.map((m) => ({
        id: String(m.id || crypto.randomUUID()),
        date: String(m.date || ""),
        map: String(m.map || "Низина"),
        enemy: String(m.enemy || "Противник"),
        ourPoints: Number(m.ourPoints) || 0,
        enemyPoints: Number(m.enemyPoints) || 0,
        result: m.result === "loss" ? "loss" : "win",
        players: Array.isArray(m.players)
          ? m.players.map((mp) => ({
              nick: String(mp.nick || "").trim(),
              kills: Number(mp.kills) || 0,
              deaths: Number(mp.deaths) || 0,
              assists: Number(mp.assists) || 0,
              treasury: Number(mp.treasury) || 0,
              score: Number(mp.score) || 0,
              rank: String(mp.rank || ""),
            })).filter((mp) => mp.nick)
          : [],
      }))
    : [];

  const auditLogs = Array.isArray(base.auditLogs) ? base.auditLogs : [];

  return {
    clanName: String(base.clanName || "Unknown Legio"),
    players,
    squads,
    matches,
    auditLogs,
  };
}

function readDB() {
  ensureDbDir();
  if (!fs.existsSync(DB_FILE)) {
    const initial = normalizeDB(defaultDB);
    fs.writeFileSync(DB_FILE, JSON.stringify(initial, null, 2), "utf8");
    return initial;
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(DB_FILE, "utf8"));
    return normalizeDB(parsed);
  } catch {
    const initial = normalizeDB(defaultDB);
    fs.writeFileSync(DB_FILE, JSON.stringify(initial, null, 2), "utf8");
    return initial;
  }
}

function writeDB(db) {
  ensureDbDir();
  fs.writeFileSync(DB_FILE, JSON.stringify(normalizeDB(db), null, 2), "utf8");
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
    actor: actor || "hapka6411",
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
  const { pin, actor } = req.body || {};
  const cleanPin = String(pin || "").trim();
  let role = null;

  if (cleanPin === String(adminPin).trim()) {
    role = "leader";
  } else if (cleanPin === String(officerPin).trim()) {
    role = "officer";
  }

  if (!role) {
    return res.status(401).json({ error: "Неверный PIN-код" });
  }

  const token = crypto.randomBytes(24).toString("hex");
  const cleanActor = String(actor || (role === "leader" ? "hapka6411" : "Офицер")).trim() || "hapka6411";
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
  db.clanName = log.snapshot.clanName;
  db.players = log.snapshot.players;
  db.squads = log.snapshot.squads;
  db.matches = log.snapshot.matches;
  log.reverted = true;

  addAuditLog(db, req.session.actor, "AUDIT_REVERT", `Откат действия: ${log.details}`, log.targetNick || "", currentSnap);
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
  db.clanName = String(body.clanName || db.clanName);
  db.players = body.players;
  db.squads = body.squads;
  db.matches = body.matches;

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

app.post("/api/roster/sync-stalzon", requireAdmin, async (req, res) => {
  try {
    const body = req.body || {};
    const clanQuery = String(
      body.clan || process.env.STALZON_CLAN || readDB().clanName || ""
    ).trim();
    const customUrl = String(body.url || process.env.STALZON_API_URL || "").trim();
    const apiKey = String(body.apiKey || process.env.STALZON_API_KEY || "").trim();

    if (!customUrl && !clanQuery) {
      return res.status(400).json({
        error: "Укажите название/ID клана или URL эндпоинта Stalzon",
      });
    }

    let targetUrl = customUrl;
    if (!targetUrl) {
      targetUrl = `https://stalzon.ru/api/clan/${encodeURIComponent(clanQuery)}/members`;
    } else if (targetUrl.includes("{clan}")) {
      targetUrl = targetUrl.replaceAll("{clan}", encodeURIComponent(clanQuery));
    }

    const headers = {
      Accept: "application/json",
      "User-Agent": "LEGIO-HUB/1.0",
    };
    if (apiKey) {
      headers.Authorization = `Bearer ${apiKey}`;
      headers["X-API-Key"] = apiKey;
    }

    const response = await fetch(targetUrl, { headers });
    if (!response.ok) {
      const errText = await response.text().catch(() => "");
      return res.status(502).json({
        error: `Источник вернул статус ${response.status}`,
        url: targetUrl,
        details: errText.slice(0, 300),
      });
    }

    const data = await response.json();
    const rawList = extractMembersList(data);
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
      "ROSTER_SYNC",
      `Синхронизация состава (${clanQuery || targetUrl}): +${added} новых, обновлено заметок: ${updatedNotes}`,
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
    console.error("STALZON SYNC ERROR:", err);
    return res.status(500).json({
      error: err.message || "Ошибка при запросе состава",
    });
  }
});

app.listen(PORT, () => {
  console.log(`LEGIO HUB running on http://localhost:${PORT}`);
});