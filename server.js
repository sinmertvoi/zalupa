'use strict';
/* =========================================================
   «Сборка» — сервер (back end).
   Без внешних библиотек: http + встроенный SQLite (node:sqlite) + crypto.
   Запуск:  node server.js   →  http://localhost:3000
   ========================================================= */
// Встроенные модули Node.js: отдельные пакеты для этих задач устанавливать не нужно.
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const dns = require('node:dns').promises;
const { domainToASCII } = require('node:url');
// Подключаем отдельный модуль, который отправляет коды через SMTP.
const { sendCode } = require('./mailer');

let DatabaseSync;
try { ({ DatabaseSync } = require('node:sqlite')); }
catch (e) {
  console.error('Нужен Node.js версии 22.13 или новее (там есть встроенный SQLite). Сейчас: ' + process.version);
  process.exit(1);
}

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '127.0.0.1';              // на хостинге: HOST=0.0.0.0
const TRUST_PROXY = process.env.TRUST_PROXY === '1';       // за nginx/Render/Railway: TRUST_PROXY=1
const COOKIE_SECURE = process.env.COOKIE_SECURE === '1';   // на HTTPS-хостинге: COOKIE_SECURE=1
const DB_FILE = process.env.DB_FILE || path.join(__dirname, 'data', 'sborka.db');
const PUBLIC_DIR = path.join(__dirname, 'public');
const CATEGORIES = ['Учёба', 'Стартап', 'Хакатон', 'Творчество', 'Исследование'];
const SESSION_DAYS = 30;

/*
 * БАЗА ДАННЫХ SQLITE
 * Здесь создаются таблицы пользователей, проектов, заявок, сессий и кодов.
 * CREATE TABLE IF NOT EXISTS не стирает существующие данные при перезапуске.
 */
fs.mkdirSync(path.dirname(DB_FILE), { recursive: true });
const db = new DatabaseSync(DB_FILE);
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;

  CREATE TABLE IF NOT EXISTS users (
    id            TEXT PRIMARY KEY,
    name          TEXT NOT NULL,
    email         TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    bio           TEXT NOT NULL DEFAULT '',
    skills        TEXT NOT NULL DEFAULT '[]',
    interests     TEXT NOT NULL DEFAULT '[]',
    created_at    TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS projects (
    id          TEXT PRIMARY KEY,
    author_id   TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    title       TEXT NOT NULL,
    description TEXT NOT NULL,
    goal        TEXT NOT NULL,
    category    TEXT NOT NULL,
    recruiting  INTEGER NOT NULL DEFAULT 1,
    created_at  TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS roles (
    id         TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    title      TEXT NOT NULL,
    skills     TEXT NOT NULL DEFAULT '[]',
    desc       TEXT NOT NULL DEFAULT '',
    seats      INTEGER NOT NULL CHECK (seats BETWEEN 1 AND 20),
    position   INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS applications (
    id         TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    role_id    TEXT NOT NULL REFERENCES roles(id)    ON DELETE CASCADE,
    user_id    TEXT NOT NULL REFERENCES users(id)    ON DELETE CASCADE,
    status     TEXT NOT NULL CHECK (status IN ('pending','accepted','rejected','withdrawn')),
    message    TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS members (
    id         TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    role_id    TEXT NOT NULL REFERENCES roles(id)    ON DELETE CASCADE,
    user_id    TEXT NOT NULL REFERENCES users(id)    ON DELETE CASCADE,
    app_id     TEXT,
    UNIQUE (project_id, user_id)
  );
  CREATE INDEX IF NOT EXISTS idx_roles_project ON roles(project_id);
  CREATE INDEX IF NOT EXISTS idx_apps_project  ON applications(project_id);
  CREATE INDEX IF NOT EXISTS idx_apps_user     ON applications(user_id);
`);

const q = (sql) => db.prepare(sql);
// Выполняет несколько SQL-команд как одну транзакцию: либо сохраняются все изменения, либо ни одно.
function tx(fn) {
  db.exec('BEGIN IMMEDIATE');
  try { const r = fn(); db.exec('COMMIT'); return r; }
  catch (e) { db.exec('ROLLBACK'); throw e; }
}

/* ---------- миграции: безопасно дополняют уже существующую базу ---------- */
// Добавляет новый столбец в старую базу, только если такого столбца ещё нет.
function addColumn(table, col, def) {
  if (!db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`);
}
addColumn('users', 'avatar', "TEXT NOT NULL DEFAULT ''");
addColumn('users', 'university', "TEXT NOT NULL DEFAULT ''");
addColumn('users', 'telegram', "TEXT NOT NULL DEFAULT ''");
addColumn('users', 'link', "TEXT NOT NULL DEFAULT ''");
addColumn('users', 'email_key', "TEXT NOT NULL DEFAULT ''");
db.exec(`
  CREATE TABLE IF NOT EXISTS email_codes (
    id         TEXT PRIMARY KEY,
    purpose    TEXT NOT NULL CHECK (purpose IN ('register','login')),
    email      TEXT NOT NULL,
    code_hash  TEXT NOT NULL,
    payload    TEXT NOT NULL DEFAULT '{}',
    attempts   INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    UNIQUE (purpose, email)
  );
`);
db.exec(`
  CREATE TABLE IF NOT EXISTS favorites (
    user_id    TEXT NOT NULL REFERENCES users(id)    ON DELETE CASCADE,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    PRIMARY KEY (user_id, project_id)
  );
  CREATE TABLE IF NOT EXISTS notifications (
    id         TEXT PRIMARY KEY,
    user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    text       TEXT NOT NULL,
    link       TEXT NOT NULL DEFAULT '',
    is_read    INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_notif_user ON notifications(user_id, created_at);
`);

for (const u of db.prepare("SELECT id, email FROM users WHERE email_key = ''").all()) {
  db.prepare('UPDATE users SET email_key = ? WHERE id = ?').run(emailKey(u.email.toLowerCase()), u.id);
}
try { db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email_key ON users(email_key)'); } catch (e) { console.warn('Не удалось создать уникальный индекс по почте (есть дубликаты):', e.message); }

const UPLOAD_DIR = path.join(path.dirname(DB_FILE), 'uploads');
fs.mkdirSync(UPLOAD_DIR, { recursive: true });
function removeAvatarFile(url) {
  if (!url || !String(url).startsWith('/uploads/')) return;
  try { fs.unlinkSync(path.join(UPLOAD_DIR, path.basename(url))); } catch { /* файла уже нет */ }
}

/*
 * ОБЩИЕ ВСПОМОГАТЕЛЬНЫЕ ФУНКЦИИ: ID, даты, JSON, хеширование и списки.
 */
const uid = (p) => p + crypto.randomBytes(5).toString('hex');
const now = () => new Date().toISOString();
const json = (s) => { try { return JSON.parse(s); } catch { return []; } };
const splitList = (s) => [...new Set(String(s || '').split(',').map((x) => x.trim()).filter(Boolean))];
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');

/* ---------- почта: любой настоящий адрес. Код на почту подтверждает, что ящик существует. ---------- */
const CODE_TTL_MS = 10 * 60 * 1000;
const RESEND_MS = 60 * 1000;
const MAX_CODE_ATTEMPTS = 5;

function emailKey(email) {
  let [local, domain] = email.split('@');
  if (domain === 'gmail.com' || domain === 'googlemail.com') local = local.split('+')[0].replace(/\./g, '');
  return local + '@' + domain;
}
/**
 * Проверяет адрес электронной почты до любых действий с базой и отправкой письма.
 * По требованиям проекта разрешены только Gmail и Mail.ru.
 * Проверка выполняется на сервере, поэтому её нельзя обойти простой подменой HTML.
 * Возвращает { email, key } при успехе или { error } при ошибке.
 */
function checkEmail(raw) {
  // Убираем пробелы по краям и приводим адрес к нижнему регистру.
  const email = String(raw || '').trim().toLowerCase();

  // Проверяем общий формат адреса и запрещаем русские/служебные символы.
  if (/[^a-z0-9.@_+%-]/.test(email)) {
    return { error: 'Почта должна быть написана английскими буквами.' };
  }
  if (!/^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/.test(email) || email.length > 120 || email.includes('..')) {
    return { error: 'Введите корректную почту, например name@gmail.com.' };
  }

  // Берём часть адреса после @ и сравниваем домен целиком.
  const domain = email.split('@')[1];
  const allowedDomains = ['gmail.com', 'mail.ru'];
  if (!allowedDomains.includes(domain)) {
    return { error: 'Регистрация доступна только с почтой @gmail.com или @mail.ru.' };
  }

  // emailKey создаёт нормализованный ключ для поиска дубликатов в базе.
  return { email, key: emailKey(email) };
}

const NO_SUCH_MAIL = 'Такого адреса нет. Проверьте написание: этот домен не принимает письма.';
const domainCache = new Map();

function dnsWithin(promise, ms) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(Object.assign(new Error('timeout'), { code: 'ETIMEOUT' })), ms);
    promise.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
  });
}

async function mailboxReachable(email) {
  const domain = domainToASCII(String(email.split('@')[1] || '')).toLowerCase();
  if (!domain || !domain.includes('.') || domain.startsWith('.') || domain.endsWith('.')) return false;
  const hit = domainCache.get(domain);
  if (hit && hit.exp > Date.now()) return hit.ok;
  let ok = false;
  try {
    const tld = domain.split('.').pop();
    await dnsWithin(dns.resolveNs(tld), 4000);
    try {
      const mx = await dnsWithin(dns.resolveMx(domain), 4000);
      ok = Array.isArray(mx) && mx.length > 0;
    } catch (e) {
      if (e.code === 'ENODATA') {
        try { await dnsWithin(dns.resolve4(domain), 3000); ok = true; }
        catch { try { await dnsWithin(dns.resolve6(domain), 3000); ok = true; } catch { ok = false; } }
      } else ok = false;
    }
  } catch { ok = false; }
  domainCache.set(domain, { ok, exp: Date.now() + (ok ? 10 * 60 * 1000 : 60 * 1000) });
  return ok;
}

// Превращает пароль в стойкий хеш с уникальной случайной солью для хранения в SQLite.
function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, 64);
  return salt.toString('hex') + ':' + hash.toString('hex');
}
// Проверяет введённый пароль сравнением вычисленного и сохранённого хеша.
function checkPassword(password, stored) {
  const [saltHex, hashHex] = String(stored).split(':');
  if (!saltHex || !hashHex) return false;
  const expected = Buffer.from(hashHex, 'hex');
  const actual = crypto.scryptSync(password, Buffer.from(saltHex, 'hex'), expected.length);
  return crypto.timingSafeEqual(actual, expected);
}

/*
 * ЕДИНЫЙ ФОРМАТ ОШИБОК И HTTP-ОТВЕТОВ. HttpError превращается в JSON-ответ.
 */
class HttpError extends Error {
  constructor(status, error, errors) { super(error || 'error'); this.status = status; this.error = error || ''; this.errors = errors; }
}
const bad = (error, errors) => new HttpError(400, error, errors);
const unauthorized = (m = 'Войдите в аккаунт') => new HttpError(401, m);
const forbidden = (m) => new HttpError(403, m);
const notFound = (m = 'Не найдено') => new HttpError(404, m);

function clientIp(req) {
  if (TRUST_PROXY) { const f = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim(); if (f) return f; }
  return req.socket.remoteAddress || '';
}
function send(res, status, body, headers = {}) {
  const data = (typeof body === 'string' || Buffer.isBuffer(body)) ? body : JSON.stringify(body);
  res.writeHead(status, { 'Content-Length': Buffer.byteLength(data), ...headers });
  res.end(data);
}

/*
 * АВТОРИЗАЦИОННЫЕ СЕССИИ. В cookie хранится случайный токен, в базе — только его хеш.
 */
function parseCookies(req) {
  const out = {};
  String(req.headers.cookie || '').split(';').forEach((p) => {
    const i = p.indexOf('=');
    if (i > 0) out[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim());
  });
  return out;
}
function cookieFlags(req) {
  const secure = COOKIE_SECURE || (TRUST_PROXY && req.headers['x-forwarded-proto'] === 'https');
  return 'HttpOnly; SameSite=Lax; Path=/' + (secure ? '; Secure' : '');
}
// Создаёт случайный токен авторизации, сохраняет его хеш и отправляет токен в cookie браузера.
function startSession(req, res, userId) {
  const token = crypto.randomBytes(32).toString('hex');
  const exp = new Date(Date.now() + SESSION_DAYS * 864e5).toISOString();
  q('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)').run(sha(token), userId, exp);
  res.setHeader('Set-Cookie', `sid=${token}; ${cookieFlags(req)}; Max-Age=${SESSION_DAYS * 86400}`);
}
// Завершает вход: удаляет сессию из базы и очищает cookie в браузере.
function endSession(req, res) {
  const token = parseCookies(req).sid;
  if (token) q('DELETE FROM sessions WHERE token_hash = ?').run(sha(token));
  res.setHeader('Set-Cookie', `sid=; ${cookieFlags(req)}; Max-Age=0`);
}
// По cookie находит действующую сессию и возвращает запись вошедшего пользователя.
function currentUser(req) {
  const token = parseCookies(req).sid;
  if (!token) return null;
  const row = q(`SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id
                 WHERE s.token_hash = ? AND s.expires_at > ?`).get(sha(token), now());
  return row || null;
}

/*
 * RATE LIMIT: ограничиваем частоту запросов по IP и типу действия.
 * Это затрудняет подбор паролей и массовую отправку писем.
 */
const hits = new Map();
function rateLimit(req, key, max, windowMs) { limitKey(key + ':' + clientIp(req), max, windowMs); }
function limitKey(k, max, windowMs) {
  const t = Date.now();
  const arr = (hits.get(k) || []).filter((x) => t - x < windowMs);
  arr.push(t); hits.set(k, arr);
  if (arr.length > max) throw new HttpError(429, 'Слишком много попыток. Подождите несколько минут.');
}

/*
 * CAPTCHA «Я НЕ РОБОТ». Сервер хранит правильные ответы и выдаёт временный пропуск.
 * Браузер не может самостоятельно объявить проверку успешной.
 */
const captchas = new Map();
const CAPTCHA_LIFE = 20 * 1000;
const CAPTCHA_SHAPES = ['snow', 'tree', 'gift', 'star', 'bell', 'moon'];

// Генерирует новое задание капчи и сохраняет правильные позиции на сервере.
function issueCaptcha() {
  const ask = CAPTCHA_SHAPES[crypto.randomInt(0, CAPTCHA_SHAPES.length)];
  const others = CAPTCHA_SHAPES.filter((s) => s !== ask);
  const slots = [0, 1, 2, 3, 4, 5];
  const answers = [];
  for (let n = 0; n < 2; n++) answers.push(slots.splice(crypto.randomInt(0, slots.length), 1)[0]);
  const cells = Array(6).fill('');
  for (const i of answers) cells[i] = ask;
  for (const i of slots) cells[i] = others[crypto.randomInt(0, others.length)];
  const id = crypto.randomBytes(12).toString('hex');
  captchas.set(id, { answers: answers.sort((a, b) => a - b), exp: Date.now() + CAPTCHA_LIFE, pass: '', passExp: 0 });
  return { id, cells, ask, refreshIn: CAPTCHA_LIFE / 1000 };
}
function captchaByPass(pass) {
  const token = String(pass || '');
  if (!token) return null;
  for (const row of captchas.values()) if (row.pass === token && row.passExp > Date.now()) return row;
  return null;
}
function assertCaptcha(pass) {
  if (!captchaByPass(pass)) throw bad('', { captcha: 'Подтвердите, что вы не робот' });
}
function consumeCaptcha(pass) {
  const token = String(pass || '');
  for (const [id, row] of captchas) if (row.pass === token) captchas.delete(id);
}

function passwordIssue(password) {
  if (password.length < 6) return 'Минимум 6 символов';
  if (password.length > 200) return 'Пароль слишком длинный';
  if (/[^\x00-\x7F]/.test(password)) return 'Пароль только английскими буквами, без русских';
  if (!/[A-Z]/.test(password)) return 'Нужна заглавная английская буква';
  if (!/[^A-Za-z0-9\s]/.test(password)) return 'Нужен символ, например ! или ?';
  return '';
}

/*
 * ФУНКЦИИ ДЛЯ ЧТЕНИЯ ДАННЫХ И ФОРМИРОВАНИЯ публичной информации о пользователях.
 */
const publicUser = (u) => ({ id: u.id, name: u.name, bio: u.bio, skills: json(u.skills), interests: json(u.interests), avatar: u.avatar || '', university: u.university || '', telegram: u.telegram || '', link: u.link || '' });

function notify(userId, text, link = '') {
  q('INSERT INTO notifications (id, user_id, text, link, is_read, created_at) VALUES (?, ?, ?, ?, 0, ?)').run(uid('n'), userId, text, link, now());
}

function roleAccepted(roleId) { return q('SELECT COUNT(*) AS n FROM members WHERE role_id = ?').get(roleId).n; }

function buildState(me) {
  const users = q('SELECT * FROM users ORDER BY created_at').all().map(publicUser);
  const roles = q('SELECT * FROM roles ORDER BY position').all();
  const projects = q('SELECT * FROM projects').all().map((p) => ({
    id: p.id, authorId: p.author_id, title: p.title, description: p.description, goal: p.goal,
    category: p.category, recruiting: !!p.recruiting, createdAt: p.created_at,
    roles: roles.filter((r) => r.project_id === p.id)
      .map((r) => ({ id: r.id, title: r.title, skills: json(r.skills), desc: r.desc, seats: r.seats }))
  }));
  const members = q('SELECT * FROM members').all()
    .map((m) => ({ id: m.id, projectId: m.project_id, roleId: m.role_id, userId: m.user_id, appId: m.app_id }));
  // заявки видят только: их отправитель и автор проекта
  const applications = me
    ? q(`SELECT * FROM applications
         WHERE user_id = ? OR project_id IN (SELECT id FROM projects WHERE author_id = ?)`).all(me.id, me.id)
        .map((a) => ({ id: a.id, projectId: a.project_id, roleId: a.role_id, userId: a.user_id, status: a.status, message: a.message, createdAt: a.created_at }))
    : [];
  const favorites = me ? q('SELECT project_id FROM favorites WHERE user_id = ?').all(me.id).map((r) => r.project_id) : [];
  const notifications = me
    ? q('SELECT * FROM notifications WHERE user_id = ? ORDER BY created_at DESC LIMIT 50').all(me.id)
        .map((n) => ({ id: n.id, text: n.text, link: n.link, isRead: !!n.is_read, createdAt: n.created_at }))
    : [];
  return {
    ok: true,
    me: me ? { ...publicUser(me), email: me.email } : null,
    users, projects, members, applications, favorites, notifications,
    unread: notifications.filter((n) => !n.isRead).length
  };
}

/* ---------- обработчики API (все правила — здесь, на сервере) ---------- */
const handlers = {};
const route = (method, pattern, fn) => handlers[method + ' ' + pattern] = fn;

route('GET', '/api/state', ({ me }) => buildState(me));

route('GET', '/api/captcha', () => {
  const t = Date.now();
  for (const [id, row] of captchas) if ((row.pass ? row.passExp : row.exp) < t) captchas.delete(id);
  const c = issueCaptcha();
  return { ok: true, id: c.id, cells: c.cells, ask: c.ask, refreshIn: c.refreshIn };
});
route('POST', '/api/captcha', ({ body }) => {
  const id = String(body.id || '');
  const row = captchas.get(id);
  if (!row || row.exp < Date.now() || row.pass) throw bad('', { captcha: 'Задание сменилось. Отметьте картинки ещё раз.' });
  const picks = [...new Set((Array.isArray(body.picks) ? body.picks : []).map(Number))]
    .filter((n) => Number.isInteger(n) && n >= 0 && n < 6)
    .sort((a, b) => a - b);
  const same = picks.length === row.answers.length && picks.every((n, i) => n === row.answers[i]);
  if (!same) {
    captchas.delete(id);
    throw bad('', { captcha: 'Не все картинки верные. Задание обновлено.' });
  }
  row.pass = crypto.randomBytes(18).toString('hex');
  row.passExp = Date.now() + 3 * 60 * 1000;
  return { ok: true, pass: row.pass };
});

/* ---------- коды подтверждения ---------- */
const hashCode = (email, code) => sha(email + ':' + code);

/**
 * Создаёт одноразовый шестизначный код и отправляет его на почту.
 * Сохраняет в SQLite только хеш кода, ограничивает частоту отправки.
 * Если SMTP-отправка не удалась, удаляет запись о коде.
 */
async function issueCode(req, purpose, email, payload) {
  limitKey('mail:' + email, 6, 60 * 60 * 1000);                       // не больше 6 писем в час на один адрес
  const old = q('SELECT created_at FROM email_codes WHERE purpose = ? AND email = ?').get(purpose, email);
  if (old) {
    const wait = Math.ceil((RESEND_MS - (Date.now() - Date.parse(old.created_at))) / 1000);
    if (wait > 0) throw new HttpError(429, `Новый код можно запросить через ${wait} с`);
  }
  const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
  const id = uid('c');
  q('DELETE FROM email_codes WHERE purpose = ? AND email = ?').run(purpose, email);
  q('INSERT INTO email_codes (id, purpose, email, code_hash, payload, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(id, purpose, email, hashCode(email, code), JSON.stringify(payload), now(), new Date(Date.now() + CODE_TTL_MS).toISOString());
  let sent;
  try { sent = await sendCode(email, code, purpose); }
  catch (e) {
    console.error('Не удалось отправить письмо:', e.message);
    q('DELETE FROM email_codes WHERE id = ?').run(id);
    throw new HttpError(502, 'Не удалось отправить письмо с кодом. Проверьте адрес и попробуйте позже.');
  }
  return sent && sent.dev ? code : '';
}

/** Проверяет срок, число попыток и хеш кода; после успеха удаляет код. */
function consumeCode(purpose, email, code) {
  const row = q('SELECT * FROM email_codes WHERE purpose = ? AND email = ?').get(purpose, email);
  const drop = () => q('DELETE FROM email_codes WHERE id = ?').run(row.id);
  if (!row) throw bad('', { code: 'Код не найден. Запросите новый.' });
  if (row.expires_at < now()) { drop(); throw bad('', { code: 'Срок действия кода истёк. Запросите новый.' }); }
  if (row.attempts >= MAX_CODE_ATTEMPTS) { drop(); throw bad('', { code: 'Слишком много неверных попыток. Запросите новый код.' }); }
  const a = Buffer.from(hashCode(email, String(code || '').trim()));
  const b = Buffer.from(row.code_hash);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    q('UPDATE email_codes SET attempts = attempts + 1 WHERE id = ?').run(row.id);
    throw bad('', { code: 'Неверный код' });
  }
  drop();
  return JSON.parse(row.payload || '{}');
}

/*
 * ЭТАП 1 РЕГИСТРАЦИИ: проверяем поля и капчу, затем отправляем код.
 * Аккаунт в таблице users пока НЕ создаётся — это произойдёт после подтверждения.
 */
route('POST', '/api/register', async ({ req, body }) => {
  rateLimit(req, 'auth', 20, 5 * 60 * 1000);
  const errors = {};
  const name = String(body.name || '').trim();
  const password = String(body.password || '');
  const em = checkEmail(body.email);
  if (name.length < 2) errors.name = 'Введите имя (минимум 2 символа)';
  else if (name.length > 60) errors.name = 'Не длиннее 60 символов';
  if (em.error) errors.email = em.error;
  else if (q('SELECT 1 FROM users WHERE email_key = ?').get(em.key)) errors.email = 'Эта почта уже зарегистрирована. Попробуйте войти.';
  if (password.length < 6) errors.password = 'Минимум 6 символов';
  else if (password.length > 200) errors.password = 'Пароль слишком длинный';
  else {
    const pw = passwordIssue(password);
    if (pw) errors.password = pw;
  }
  if (!errors.captcha && !captchaByPass(body.captcha)) errors.captcha = 'Подтвердите, что вы не робот';
  if (Object.keys(errors).length) throw bad('', errors);
  if (!(await mailboxReachable(em.email))) throw bad('', { email: NO_SUCH_MAIL });
  const devCode = await issueCode(req, 'register', em.email, { name, passwordHash: hashPassword(password) });
  consumeCaptcha(body.captcha);
  return { ok: true, step: 'code', purpose: 'register', email: em.email, ...(devCode ? { devCode } : {}) };
});

/*
 * ЭТАП 1 ВХОДА: проверяем пароль и отправляем второй фактор — код на почту.
 * Одного пароля недостаточно для создания сессии.
 */
route('POST', '/api/login', async ({ req, body }) => {
  rateLimit(req, 'auth', 20, 5 * 60 * 1000);
  const em = checkEmail(body.email);
  if (em.error) throw bad('', { email: em.error });
  assertCaptcha(body.captcha);
  if (!(await mailboxReachable(em.email))) throw bad('', { email: NO_SUCH_MAIL });
  const u = q('SELECT * FROM users WHERE email_key = ?').get(em.key);
  if (!u || !checkPassword(String(body.password || ''), u.password_hash)) throw bad('Неверная почта или пароль');
  const devCode = await issueCode(req, 'login', u.email, { userId: u.id });
  consumeCaptcha(body.captcha);
  return { ok: true, step: 'code', purpose: 'login', email: u.email, ...(devCode ? { devCode } : {}) };
});

/*
 * ЭТАП 2: проверяем код. При регистрации создаём пользователя, при входе — сессию.
 */
route('POST', '/api/verify', ({ req, res, body }) => {
  rateLimit(req, 'auth', 30, 5 * 60 * 1000);
  const purpose = body.purpose === 'register' ? 'register' : 'login';
  const email = String(body.email || '').trim().toLowerCase();
  const payload = consumeCode(purpose, email, body.code);
  if (purpose === 'login') {
    if (!q('SELECT 1 FROM users WHERE id = ?').get(payload.userId)) throw bad('Аккаунт не найден');
    startSession(req, res, payload.userId);
    return { ok: true, id: payload.userId };
  }
  const em = checkEmail(email);
  if (em.error || q('SELECT 1 FROM users WHERE email_key = ?').get(em.key)) throw bad('', { code: 'Эта почта уже зарегистрирована' });
  const id = uid('u');
  q('INSERT INTO users (id, name, email, email_key, password_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(id, payload.name, em.email, em.key, payload.passwordHash, now());
  startSession(req, res, id);
  return { ok: true, id };
});

route('POST', '/api/resend', async ({ req, body }) => {
  rateLimit(req, 'auth', 20, 5 * 60 * 1000);
  const purpose = body.purpose === 'register' ? 'register' : 'login';
  const email = String(body.email || '').trim().toLowerCase();
  const row = q('SELECT payload FROM email_codes WHERE purpose = ? AND email = ?').get(purpose, email);
  if (!row) throw bad('Сессия подтверждения истекла. Начните заново.');
  const devCode = await issueCode(req, purpose, email, JSON.parse(row.payload || '{}'));
  return { ok: true, ...(devCode ? { devCode } : {}) };
});

route('POST', '/api/logout', ({ req, res }) => { endSession(req, res); return { ok: true }; });

route('PUT', '/api/profile', ({ me, body }) => {
  if (!me) throw unauthorized('Войдите, чтобы изменить профиль');
  const errors = {};
  const name = String(body.name || '').trim();
  const bio = String(body.bio || '').trim();
  const university = String(body.university || '').trim();
  const telegram = String(body.telegram || '').trim().replace(/^@/, '');
  const link = String(body.link || '').trim();
  if (name.length < 2) errors.name = 'Введите имя (минимум 2 символа)';
  else if (name.length > 60) errors.name = 'Не длиннее 60 символов';
  if (bio.length > 300) errors.bio = 'Не длиннее 300 символов';
  if (university.length > 80) errors.university = 'Не длиннее 80 символов';
  if (telegram && !/^[A-Za-z0-9_]{4,32}$/.test(telegram)) errors.telegram = 'Ник Telegram: 4–32 символа, латиница, цифры и _';
  if (link && !/^https?:\/\/[^\s]{3,200}$/i.test(link)) errors.link = 'Ссылка должна начинаться с http:// или https://';
  if (Object.keys(errors).length) throw bad('', errors);
  q('UPDATE users SET name = ?, bio = ?, skills = ?, interests = ?, university = ?, telegram = ?, link = ? WHERE id = ?').run(
    name, bio,
    JSON.stringify(splitList(body.skills).slice(0, 15)),
    JSON.stringify(splitList(body.interests).slice(0, 15)),
    university, telegram, link, me.id
  );
  return { ok: true, id: me.id };
});

route('POST', '/api/avatar', ({ req, me, body }) => {
  if (!me) throw unauthorized();
  rateLimit(req, 'avatar', 20, 10 * 60 * 1000);
  const m = /^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/.exec(String(body.image || ''));
  const buf = m ? Buffer.from(m[1], 'base64') : null;
  if (!buf || buf.length < 100 || buf.length > 300 * 1024 || buf[0] !== 0xff || buf[1] !== 0xd8 || buf[2] !== 0xff) throw bad('Не удалось принять изображение (JPEG до 300 КБ)');
  const name = me.id + '-' + crypto.randomBytes(4).toString('hex') + '.jpg';
  fs.writeFileSync(path.join(UPLOAD_DIR, name), buf);
  removeAvatarFile(me.avatar);
  q('UPDATE users SET avatar = ? WHERE id = ?').run('/uploads/' + name, me.id);
  return { ok: true };
});
route('DELETE', '/api/avatar', ({ me }) => {
  if (!me) throw unauthorized();
  removeAvatarFile(me.avatar);
  q("UPDATE users SET avatar = '' WHERE id = ?").run(me.id);
  return { ok: true };
});

route('POST', '/api/password', ({ req, me, body }) => {
  if (!me) throw unauthorized();
  rateLimit(req, 'pw', 10, 15 * 60 * 1000);
  const next = String(body.next || '');
  const pw = passwordIssue(next);
  if (!checkPassword(String(body.current || ''), me.password_hash)) throw bad('', { current: 'Неверный текущий пароль' });
  if (pw) throw bad('', { next: pw });
  q('UPDATE users SET password_hash = ? WHERE id = ?').run(hashPassword(next), me.id);
  q('DELETE FROM sessions WHERE user_id = ? AND token_hash <> ?').run(me.id, sha(parseCookies(req).sid || ''));   // выходим на остальных устройствах
  return { ok: true };
});

route('POST', '/api/account/delete', ({ req, res, me, body }) => {
  if (!me) throw unauthorized();
  rateLimit(req, 'pw', 10, 15 * 60 * 1000);
  if (!checkPassword(String(body.password || ''), me.password_hash)) throw bad('', { password: 'Неверный пароль' });
  removeAvatarFile(me.avatar);
  q('DELETE FROM users WHERE id = ?').run(me.id);   // проекты, заявки, участие и сессии удаляются каскадом
  endSession(req, res);
  return { ok: true };
});

route('POST', '/api/notifications/read-all', ({ me }) => {
  if (!me) throw unauthorized();
  q('UPDATE notifications SET is_read = 1 WHERE user_id = ?').run(me.id);
  return { ok: true };
});

// Проверяет поля проекта и вакансий до записи в базу данных.
function validateProject(d) {
  const e = {};
  const title = String(d.title || '').trim(), desc = String(d.description || '').trim(), goal = String(d.goal || '').trim();
  if (!title) e.title = 'Введите название'; else if (title.length < 3) e.title = 'Минимум 3 символа'; else if (title.length > 80) e.title = 'Не длиннее 80 символов';
  if (!desc) e.description = 'Введите описание'; else if (desc.length > 1000) e.description = 'Не длиннее 1000 символов';
  if (!goal) e.goal = 'Укажите цель или ожидаемый результат'; else if (goal.length > 300) e.goal = 'Не длиннее 300 символов';
  if (!CATEGORIES.includes(d.category)) e.category = 'Выберите категорию';
  const roles = Array.isArray(d.roles) ? d.roles : [];
  if (!roles.length) e.roles = 'Добавьте хотя бы одну вакансию';
  if (roles.length > 15) e.roles = 'Не больше 15 вакансий';
  roles.forEach((r, i) => {
    const rt = String(r.title || '').trim();
    if (!rt) e[`roles.${i}.title`] = 'Введите название роли'; else if (rt.length > 50) e[`roles.${i}.title`] = 'Не длиннее 50 символов';
    const s = String(r.seats ?? '').trim();
    if (!/^\d+$/.test(s) || +s < 1 || +s > 20) e[`roles.${i}.seats`] = 'Целое число от 1 до 20';
    if (String(r.desc || '').trim().length > 300) e[`roles.${i}.desc`] = 'Не длиннее 300 символов';
  });
  return e;
}

// Создаёт новый проект или обновляет существующий после проверки прав автора.
function saveProject(me, projectId, d) {
  if (!me) throw unauthorized('Войдите, чтобы сохранить проект');
  const errors = validateProject(d);
  const dRoles = Array.isArray(d.roles) ? d.roles : [];
  let p = null, oldRoles = [];
  if (projectId) {
    p = q('SELECT * FROM projects WHERE id = ?').get(projectId);
    if (!p) throw notFound('Проект не найден');
    if (p.author_id !== me.id) throw forbidden('Изменять проект может только его автор');
    oldRoles = q('SELECT * FROM roles WHERE project_id = ?').all(p.id);
    const keep = new Set(dRoles.filter((r) => r.id).map((r) => r.id));
    for (const old of oldRoles) {
      const linked = q('SELECT 1 FROM applications WHERE role_id = ?').get(old.id) || q('SELECT 1 FROM members WHERE role_id = ?').get(old.id);
      if (!keep.has(old.id) && linked) errors.roles = `Нельзя удалить вакансию «${old.title}»: с ней связаны заявки или участники`;
    }
    dRoles.forEach((r, i) => {
      const old = r.id && oldRoles.find((x) => x.id === r.id);
      if (old && !errors[`roles.${i}.seats`] && +r.seats < roleAccepted(old.id)) {
        errors[`roles.${i}.seats`] = `Нельзя меньше числа принятых участников (${roleAccepted(old.id)})`;
      }
    });
  }
  if (Object.keys(errors).length) throw bad('', errors);

  return tx(() => {
    const id = p ? p.id : uid('p');
    const f = [String(d.title).trim(), String(d.description).trim(), String(d.goal).trim(), d.category];
    if (p) q('UPDATE projects SET title = ?, description = ?, goal = ?, category = ? WHERE id = ?').run(...f, id);
    else q('INSERT INTO projects (id, author_id, title, description, goal, category, recruiting, created_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?)').run(id, me.id, ...f, now());

    const keptIds = new Set();
    dRoles.forEach((r, i) => {
      const old = r.id && oldRoles.find((x) => x.id === r.id);
      const vals = [String(r.title).trim(), JSON.stringify(splitList(r.skills).slice(0, 10)), String(r.desc || '').trim(), +r.seats, i];
      if (old) { q('UPDATE roles SET title = ?, skills = ?, desc = ?, seats = ?, position = ? WHERE id = ?').run(...vals, old.id); keptIds.add(old.id); }
      else q('INSERT INTO roles (id, project_id, title, skills, desc, seats, position) VALUES (?, ?, ?, ?, ?, ?, ?)').run(uid('r'), id, ...vals);
    });
    for (const old of oldRoles) if (!keptIds.has(old.id)) q('DELETE FROM roles WHERE id = ?').run(old.id);
    return { ok: true, id };
  });
}
route('POST', '/api/projects', ({ me, body }) => saveProject(me, null, body));
route('PUT', '/api/projects/:id', ({ me, body, params }) => saveProject(me, params.id, body));

route('POST', '/api/projects/:id/toggle-recruiting', ({ me, params }) => {
  if (!me) throw unauthorized();
  const p = q('SELECT * FROM projects WHERE id = ?').get(params.id);
  if (!p) throw notFound('Проект не найден');
  if (p.author_id !== me.id) throw forbidden('Только автор может менять статус набора');
  const next = p.recruiting ? 0 : 1;
  q('UPDATE projects SET recruiting = ? WHERE id = ?').run(next, p.id);
  return { ok: true, recruiting: !!next };
});

route('POST', '/api/projects/:id/apply', ({ me, body, params }) => tx(() => {
  if (!me) throw unauthorized('Войдите, чтобы подать заявку');
  const p = q('SELECT * FROM projects WHERE id = ?').get(params.id);
  if (!p) throw notFound('Проект не найден');
  if (p.author_id === me.id) throw bad('Нельзя подать заявку в собственный проект');
  if (q('SELECT 1 FROM members WHERE project_id = ? AND user_id = ?').get(p.id, me.id)) throw bad('Вы уже в составе этого проекта');
  if (!p.recruiting) throw bad('Набор закрыт');
  const role = q('SELECT * FROM roles WHERE id = ? AND project_id = ?').get(String(body.roleId || ''), p.id);
  if (!role) throw bad('', { role: 'Выберите вакансию' });
  if (role.seats - roleAccepted(role.id) <= 0) throw bad('', { role: 'В этой вакансии нет свободных мест' });
  if (q("SELECT 1 FROM applications WHERE project_id = ? AND user_id = ? AND status = 'pending'").get(p.id, me.id)) throw bad('У вас уже есть заявка на рассмотрении в этом проекте');
  const msg = String(body.message || '').trim();
  if (!msg) throw bad('', { message: 'Напишите сопроводительное сообщение' });
  if (msg.length > 500) throw bad('', { message: 'Не длиннее 500 символов' });
  q("INSERT INTO applications (id, project_id, role_id, user_id, status, message, created_at) VALUES (?, ?, ?, ?, 'pending', ?, ?)")
    .run(uid('a'), p.id, role.id, me.id, msg, now());
  notify(p.author_id, `${me.name} откликнулся на «${role.title}» в проекте «${p.title}»`, `#/project/${p.id}/applications`);
  return { ok: true };
}));

route('DELETE', '/api/projects/:id', ({ me, params }) => tx(() => {
  if (!me) throw unauthorized();
  const p = q('SELECT * FROM projects WHERE id = ?').get(params.id);
  if (!p) throw notFound('Проект не найден');
  if (p.author_id !== me.id) throw forbidden('Удалить проект может только автор');
  for (const m of q('SELECT user_id FROM members WHERE project_id = ?').all(p.id)) notify(m.user_id, `Проект «${p.title}» удалён автором`, '#/');
  q('DELETE FROM projects WHERE id = ?').run(p.id);
  return { ok: true };
}));

route('POST', '/api/projects/:id/leave', ({ me, params }) => tx(() => {
  if (!me) throw unauthorized();
  const p = q('SELECT * FROM projects WHERE id = ?').get(params.id);
  if (!p) throw notFound('Проект не найден');
  const m = q('SELECT * FROM members WHERE project_id = ? AND user_id = ?').get(p.id, me.id);
  if (!m) throw bad('Вы не состоите в этом проекте');
  q('DELETE FROM members WHERE id = ?').run(m.id);
  notify(p.author_id, `${me.name} вышел(а) из проекта «${p.title}»`, `#/project/${p.id}`);
  return { ok: true };
}));

route('POST', '/api/projects/:id/kick', ({ me, body, params }) => tx(() => {
  if (!me) throw unauthorized();
  const p = q('SELECT * FROM projects WHERE id = ?').get(params.id);
  if (!p) throw notFound('Проект не найден');
  if (p.author_id !== me.id) throw forbidden('Исключать участников может только автор');
  const m = q('SELECT * FROM members WHERE project_id = ? AND user_id = ?').get(p.id, String(body.userId || ''));
  if (!m) throw bad('Такого участника нет в проекте');
  q('DELETE FROM members WHERE id = ?').run(m.id);
  notify(m.user_id, `Вас исключили из проекта «${p.title}»`, '#/');
  return { ok: true };
}));

route('POST', '/api/projects/:id/favorite', ({ me, params }) => {
  if (!me) throw unauthorized('Войдите, чтобы добавлять в избранное');
  if (!q('SELECT 1 FROM projects WHERE id = ?').get(params.id)) throw notFound('Проект не найден');
  const had = q('SELECT 1 FROM favorites WHERE user_id = ? AND project_id = ?').get(me.id, params.id);
  if (had) q('DELETE FROM favorites WHERE user_id = ? AND project_id = ?').run(me.id, params.id);
  else q('INSERT INTO favorites (user_id, project_id) VALUES (?, ?)').run(me.id, params.id);
  return { ok: true, favorite: !had };
});

function loadApp(me, id) {
  if (!me) throw unauthorized();
  const a = q('SELECT * FROM applications WHERE id = ?').get(id);
  if (!a) throw notFound('Заявка не найдена');
  return a;
}

route('POST', '/api/applications/:id/withdraw', ({ me, params }) => {
  const a = loadApp(me, params.id);
  if (a.user_id !== me.id) throw forbidden('Отозвать можно только свою заявку');
  if (a.status !== 'pending') throw bad('Отозвать можно только заявку на рассмотрении');
  q("UPDATE applications SET status = 'withdrawn' WHERE id = ?").run(a.id);
  return { ok: true };
});

route('POST', '/api/applications/:id/accept', ({ me, params }) => tx(() => {
  const a = loadApp(me, params.id);
  const p = q('SELECT * FROM projects WHERE id = ?').get(a.project_id);
  if (p.author_id !== me.id) throw forbidden('Обрабатывать заявки может только автор проекта');
  if (a.status !== 'pending') throw bad('Заявка уже обработана');
  if (!p.recruiting) throw bad('Набор закрыт. Откройте набор, чтобы принять заявку');
  const role = q('SELECT * FROM roles WHERE id = ?').get(a.role_id);
  if (!role || role.seats - roleAccepted(role.id) <= 0) throw bad('Свободных мест в этой вакансии нет');
  if (q('SELECT 1 FROM members WHERE project_id = ? AND user_id = ?').get(p.id, a.user_id)) throw bad('Этот человек уже в составе');
  q("UPDATE applications SET status = 'accepted' WHERE id = ?").run(a.id);
  q('INSERT INTO members (id, project_id, role_id, user_id, app_id) VALUES (?, ?, ?, ?, ?)').run(uid('m'), p.id, role.id, a.user_id, a.id);
  notify(a.user_id, `Вас приняли в проект «${p.title}» на роль «${role.title}»`, `#/project/${p.id}`);
  return { ok: true };
}));

route('POST', '/api/applications/:id/reject', ({ me, params }) => {
  const a = loadApp(me, params.id);
  const p = q('SELECT * FROM projects WHERE id = ?').get(a.project_id);
  if (p.author_id !== me.id) throw forbidden('Обрабатывать заявки может только автор проекта');
  if (a.status !== 'pending') throw bad('Заявка уже обработана');
  q("UPDATE applications SET status = 'rejected' WHERE id = ?").run(a.id);
  notify(a.user_id, `Заявка в проект «${p.title}» отклонена`, '#/my-applications');
  return { ok: true };
});

/* ---------- маршрутизатор ---------- */
function matchRoute(method, pathname) {
  for (const key of Object.keys(handlers)) {
    const [m, pattern] = key.split(' ');
    if (m !== method) continue;
    const names = [];
    const re = new RegExp('^' + pattern.replace(/:(\w+)/g, (_, n) => { names.push(n); return '([^/]+)'; }) + '$');
    const hit = pathname.match(re);
    if (hit) return { fn: handlers[key], params: Object.fromEntries(names.map((n, i) => [n, decodeURIComponent(hit[i + 1])])) };
  }
  return null;
}

// Читает тело HTTP-запроса, проверяет размер и разбирает JSON.
function readBody(req, limit = 100 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > limit) { reject(new HttpError(413, 'Слишком большой запрос')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { const v = JSON.parse(Buffer.concat(chunks).toString('utf8')); resolve(v && typeof v === 'object' ? v : {}); }
      catch { reject(bad('Некорректный JSON')); }
    });
    req.on('error', reject);
  });
}

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'same-origin',
  'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'"
};

// Находит подходящий API-маршрут, проверяет пользователя и запускает нужный обработчик.
async function handleApi(req, res, url) {
  const found = matchRoute(req.method, url.pathname);
  if (!found) throw notFound('Неизвестный адрес API');
  // защита от CSRF: изменяющие запросы принимаем только как JSON (чужие сайты так отправить не могут)
  if (req.method !== 'GET' && !String(req.headers['content-type'] || '').includes('application/json') && req.headers['content-length'] !== '0' && req.headers['content-length'] !== undefined) {
    throw new HttpError(415, 'Нужен Content-Type: application/json');
  }
  rateLimit(req, 'api', 300, 60 * 1000);
  const body = req.method === 'GET' ? {} : await readBody(req, url.pathname === '/api/avatar' ? 450 * 1024 : undefined);
  const me = currentUser(req);
  const out = await found.fn({ req, res, me, body, params: found.params });
  send(res, 200, out, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...SECURITY_HEADERS });
}

const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.jpg': 'image/jpeg', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.webp': 'image/webp' };

// Отдаёт браузеру файлы интерфейса из папки public (HTML, CSS, JS, изображения).
function serveStatic(req, res, url) {
  let rel = decodeURIComponent(url.pathname);
  let root = PUBLIC_DIR;
  const isUpload = rel.startsWith('/uploads/');
  if (isUpload) { root = UPLOAD_DIR; rel = rel.slice('/uploads'.length); }
  if (rel.endsWith('/')) rel += 'index.html';
  const file = path.normalize(path.join(root, rel));
  if (!file.startsWith(root + path.sep) || (isUpload && path.extname(file) !== '.jpg')) return send(res, 403, 'Forbidden');
  fs.readFile(file, (err, data) => {
    if (err) return send(res, 404, 'Not found', { 'Content-Type': 'text/plain; charset=utf-8' });
    send(res, 200, data, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': isUpload ? 'public, max-age=31536000, immutable' : 'no-cache', ...SECURITY_HEADERS });
  });
}

/*
 * ГЛАВНЫЙ HTTP-СЕРВЕР. Запросы /api/... идут в обработчики API,
 * остальные GET-запросы получают HTML, CSS, JavaScript и изображения из public/.
 */
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  try {
    if (url.pathname === '/healthz') send(res, 200, 'ok', { 'Content-Type': 'text/plain' });
    else if (url.pathname.startsWith('/api/')) await handleApi(req, res, url);
    else if (req.method === 'GET' || req.method === 'HEAD') serveStatic(req, res, url);
    else send(res, 405, 'Method not allowed');
  } catch (e) {
    if (e instanceof HttpError) {
      send(res, e.status, { ok: false, error: e.error, errors: e.errors }, { 'Content-Type': 'application/json; charset=utf-8' });
    } else {
      console.error(e);
      send(res, 500, { ok: false, error: 'Внутренняя ошибка сервера' }, { 'Content-Type': 'application/json; charset=utf-8' });
    }
  }
});

// чистим просроченные сессии при старте и раз в час
const cleanup = () => {
  q('DELETE FROM sessions WHERE expires_at < ?').run(now());
  q('DELETE FROM email_codes WHERE expires_at < ?').run(now());
  const t = Date.now();
  for (const [k, arr] of hits) if (!arr.some((x) => t - x < 15 * 60 * 1000)) hits.delete(k);
  for (const [id, row] of captchas) if ((row.pass ? row.passExp : row.exp) < t) captchas.delete(id);
};
cleanup(); setInterval(cleanup, 3600e3).unref();

for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => server.close(() => { db.close(); process.exit(0); }));

server.listen(PORT, HOST, () => {
  console.log(`Сборка запущена: http://localhost:${PORT}`);
  console.log(`База данных: ${DB_FILE}`);
});
