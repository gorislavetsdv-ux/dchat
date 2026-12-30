/*
 * Мини-мессенджер для своих. Один файл, без зависимостей.
 * Запуск:  node messenger.js
 * Дальше:  http://адрес-сервера:8080
 *
 * Настройки ниже. Пароль общий для всех участников.
 */

const http = require('http');
const https = require('https');
const os = require('os');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// ===== Настройки =====
const PORT = process.env.PORT || 8080;
const PASSWORD = process.env.CHAT_PASSWORD || 'privet1234'; // код входа для друзей
const DELETE_PASSWORD = process.env.CHAT_DELETE_PASSWORD || PASSWORD; // отдельный пароль для удаления истории (если не задан — как код входа)
// постоянное по времени сравнение секретов: сравниваем SHA-256, а не строки (crypto.timingSafeEqual)
function secEq(input, secret) {
  if (typeof input !== 'string' || typeof secret !== 'string') return false;
  try {
    const a = crypto.createHash('sha256').update(input).digest();
    const b = crypto.createHash('sha256').update(secret).digest();
    return crypto.timingSafeEqual(a, b);
  } catch (e) { return false; }
}
const pwOk = (pw) => secEq(pw, PASSWORD);
const dpOk = (pw) => secEq(pw, DELETE_PASSWORD);
const BASE = (process.env.CHAT_BASE || '').replace(/\/+$/, ''); // базовый путь для работы под подпутем прокси (например /chat)
const CONTACT = process.env.CHAT_CONTACT || 'mailto:chat@example.com';

// --- админка: пароль хранится хэшем в admin.json; сессии — токены в памяти ---
const ADMIN_FILE = path.join(__dirname, 'admin.json');
const adminSessions = new Map();
let adminLastFail = 0;
const ADMIN_STATE = (function () {
  let st = null;
  try { st = JSON.parse(fs.readFileSync(ADMIN_FILE, 'utf8')); } catch (e) { }
  const envPw = process.env.CHAT_ADMIN_PASSWORD || '';
  const envHash = envPw ? crypto.createHash('sha256').update(envPw).digest('hex') : '';
  if (!st || !st.salt || !st.hash) {
    const initPw = envPw || crypto.randomBytes(10).toString('base64url');
    const salt = crypto.randomBytes(16).toString('hex');
    st = { salt: salt, hash: crypto.createHash('sha256').update(salt + initPw).digest('hex'), envHash: envHash };
    try { fs.writeFileSync(ADMIN_FILE, JSON.stringify(st), { mode: 0o600 }); } catch (e) { }
    if (envPw) console.log('Админка: пароль взят из CHAT_ADMIN_PASSWORD (страница ' + (BASE || '') + '/admin)');
    else console.log('Админка: пароль сгенерирован автоматически: ' + initPw + ' — запиши его (страница ' + (BASE || '') + '/admin)');
  } else if (envHash && st.envHash !== envHash) {
    // пароль задали/сменили в chat.env — применяем его поверх admin.json
    st.salt = crypto.randomBytes(16).toString('hex');
    st.hash = crypto.createHash('sha256').update(st.salt + envPw).digest('hex');
    st.envHash = envHash;
    try { fs.writeFileSync(ADMIN_FILE, JSON.stringify(st), { mode: 0o600 }); } catch (e) { }
    console.log('Админка: пароль взят из CHAT_ADMIN_PASSWORD (обновлён admin.json)');
  }
  return st;
})();
function adminPwOk(pw) {
  try {
    const h = crypto.createHash('sha256').update(ADMIN_STATE.salt + String(pw || '')).digest('hex');
    return crypto.timingSafeEqual(Buffer.from(h), Buffer.from(ADMIN_STATE.hash));
  } catch (e) { return false; }
}
function adminSetPw(newPw) {
  ADMIN_STATE.salt = crypto.randomBytes(16).toString('hex');
  ADMIN_STATE.hash = crypto.createHash('sha256').update(ADMIN_STATE.salt + String(newPw)).digest('hex');
  try { fs.writeFileSync(ADMIN_FILE, JSON.stringify(ADMIN_STATE), { mode: 0o600 }); } catch (e) { }
  adminSessions.clear();
}
function adminAuth(req) {
  const t = String(req.headers['x-admin-token'] || '');
  return t && adminSessions.has(t);
}
async function adminNamesFor(key) { // точные варианты написания имени (для операций над сообщениями)
  if (dbMode === 'db') {
    const rows = await rfetch('GET', '/dchat_messages?select=name&limit=100000');
    const out = new Set();
    for (const r of (rows || [])) if (r.name && norm(r.name) === key) out.add(r.name);
    return [...out];
  }
  const out = new Set();
  for (const m of messages) if (m.name && norm(m.name) === key) out.add(m.name);
  return [...out];
}
// --- Зеркало чата в облачный Supabase (однонаправленное: локальные данные → облако) ---
const MIRROR_URL = (process.env.CHAT_MIRROR_URL || '').replace(/\/+$/, '');
const MIRROR_KEY = process.env.CHAT_MIRROR_KEY || '';
const MIRROR_SYNC_MS = parseInt(process.env.CHAT_MIRROR_SYNC_MS || '600000', 10) || 600000;
let mirrorPending = false;
function mirLog(m) { console.log('Зеркало: ' + m); }
async function mirFetch(method, p, body, prefer) {
  try {
    const r = await fetch(MIRROR_URL + p, {
      method: method,
      headers: Object.assign({ 'Content-Type': 'application/json', apikey: MIRROR_KEY, Authorization: 'Bearer ' + MIRROR_KEY }, prefer ? { Prefer: prefer } : {}),
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const t = await r.text();
    return t ? JSON.parse(t) : null;
  } catch (e) { mirrorPending = true; mirLog('ошибка ' + method + ' ' + p.split('?')[0] + ': ' + e.message); return null; }
}
async function mirUpsert(table, rows) {
  if (!MIRROR_URL || !rows || !rows.length) return;
  for (let i = 0; i < rows.length; i += 500) {
    await mirFetch('POST', '/' + table, rows.slice(i, i + 500), 'resolution=merge-duplicates');
  }
}
function mirDelete(table, filter) { return mirFetch('DELETE', '/' + table + filter); }
function mirGetAll(table, select) {
  return (async () => {
    const out = [];
    let off = 0;
    while (off < 200000) {
      const chunk = await mirFetch('GET', '/' + table + '?select=' + select + '&limit=1000&offset=' + off);
      if (!chunk || !chunk.length) break;
      out.push(...chunk);
      if (chunk.length < 1000) break;
      off += 1000;
    }
    return out;
  })();
}
function mirMsg(msg) {
  if (!MIRROR_URL) return;
  mirUpsert('dchat_messages', [{ id: String(msg.id), room: msg.room || 'general', name: msg.name, text: msg.text, ts: msg.ts, token: msg.token || '', edited: !!msg.edited }]).catch(() => { });
}
function mirMsgEdit(id, text) {
  if (!MIRROR_URL) return;
  mirFetch('PATCH', '/dchat_messages?id=eq.' + encodeURIComponent(String(id)), { text: text, edited: true }).catch(() => { });
}
function mirMsgDel(id) {
  if (!MIRROR_URL) return;
  mirDelete('dchat_messages', '?id=eq.' + encodeURIComponent(String(id))).catch(() => { });
}
function mirName(key, tok, phash) {
  if (!MIRROR_URL) return;
  const row = { name_norm: key, token: tok };
  if (phash !== undefined) row.phash = phash || null;
  mirUpsert('dchat_names', [row]).catch(() => { });
}
function mirNameDel(key) {
  if (!MIRROR_URL) return;
  mirDelete('dchat_names', '?name_norm=eq.' + encodeURIComponent(key)).catch(() => { });
}
function mirRoom(slug, title) {
  if (!MIRROR_URL) return;
  mirUpsert('dchat_rooms', [{ slug: slug, title: title }]).catch(() => { });
}
function mirRoomDel(slug) {
  if (!MIRROR_URL) return;
  mirDelete('dchat_messages', '?room=eq.' + encodeURIComponent(slug)).catch(() => { });
  mirDelete('dchat_rooms', '?slug=eq.' + encodeURIComponent(slug)).catch(() => { });
}
function mirClearRoom(slug) {
  if (!MIRROR_URL) return;
  mirDelete('dchat_messages', '?room=eq.' + encodeURIComponent(slug)).catch(() => { });
}
function mirUserDel(mnames, key) {
  if (!MIRROR_URL) return;
  (async () => {
    for (const nm of (mnames || [])) await mirDelete('dchat_messages', '?name=eq.' + encodeURIComponent(nm));
    await mirDelete('dchat_names', '?name_norm=eq.' + encodeURIComponent(key));
  })().catch(() => { });
}
function mirUserMerge(mnames, intoRaw, fromKey, fromPhash) {
  if (!MIRROR_URL) return;
  (async () => {
    for (const nm of (mnames || [])) await mirFetch('PATCH', '/dchat_messages?name=eq.' + encodeURIComponent(nm), { name: intoRaw }).catch(() => { });
    if (fromPhash) await mirFetch('PATCH', '/dchat_names?name_norm=eq.' + encodeURIComponent(norm(intoRaw)), { phash: fromPhash }).catch(() => { });
    await mirDelete('dchat_names', '?name_norm=eq.' + encodeURIComponent(fromKey));
  })().catch(() => { });
}
async function mirrorSyncAll() {
  if (!MIRROR_URL) return;
  try {
    for (const slug of roomDel) {
      try { await mirDelete('dchat_messages', '?room=eq.' + encodeURIComponent(slug)); } catch (e) { }
      try { await mirDelete('dchat_rooms', '?slug=eq.' + encodeURIComponent(slug)); } catch (e) { }
      if (dbMode === 'db') await purgeRoomRefs(slug);
    }
    await mirUpsert('dchat_rooms', [...rooms.entries()].map(r => ({ slug: r[0], title: r[1] })));
    let names = null;
    if (dbMode === 'db') { try { names = (await rfetch('GET', '/dchat_names?select=name_norm,token,phash&limit=10000')) || []; } catch (e) { dbDown(e); } }
    if (!names) names = Object.entries(nameRegistry).map(r => ({ name_norm: r[0], token: r[1], phash: namePw[r[0]] || null }));
    await mirUpsert('dchat_names', names);
    let msgs = null;
    if (dbMode === 'db') {
      try { msgs = await mirAllLocal(); } catch (e) { dbDown(e); }
    }
    if (!msgs) msgs = messages;
    const have = new Set((await mirGetAll('dchat_messages', 'room,name,text,ts')).map(r => (r.room || 'general') + '|' + r.name + '|' + r.text + '|' + r.ts));
    const fresh = msgs.filter(m => !have.has((m.room || 'general') + '|' + m.name + '|' + m.text + '|' + m.ts));
    await mirUpsert('dchat_messages', fresh.map(m => ({ id: String(m.id), room: m.room || 'general', name: m.name, text: m.text, ts: m.ts, token: m.token || '', edited: !!m.edited })));
    await mirFetch('DELETE', '/dchat_subs?endpoint=not.is.null');
    if (subs.length) {
      await mirUpsert('dchat_subs', subs.map(s => ({ endpoint: s.endpoint, p256dh: (s.keys && s.keys.p256dh) || '', auth: (s.keys && s.keys.auth) || '', name: s.name || '' })));
    }
    mirrorPending = false;
    mirLog('синхронизация завершена: сообщений ' + fresh.length + ' (уже в облаке: ' + (msgs.length - fresh.length) + '), имён ' + names.length + ', комнат ' + rooms.size + ', подписок ' + subs.length);
  } catch (e) { mirrorPending = true; mirLog('ошибка полной синхронизации: ' + e.message); }
}
async function mirAllLocal() {
  const out = [];
  let off = 0;
  while (off < 200000) {
    const chunk = (await rfetch('GET', '/dchat_messages?select=id,room,name,text,ts,token,edited&limit=1000&offset=' + off)) || [];
    out.push(...chunk);
    if (chunk.length < 1000) break;
    off += 1000;
  }
  return out;
}
async function mirrorRestore() {
  if (!MIRROR_URL) return;
  try {
    let haveLocal = 0;
    if (dbMode === 'db') {
      const m1 = await rfetch('GET', '/dchat_messages?select=id&limit=1');
      const n1 = await rfetch('GET', '/dchat_names?select=name_norm&limit=1');
      haveLocal = (m1 || []).length + (n1 || []).length;
    } else {
      haveLocal = messages.length + Object.keys(nameRegistry).length;
    }
    if (haveLocal > 0) return;
    const rowsAll = await mirGetAll('dchat_messages', 'id,room,name,text,ts,token,edited');
    const authR = roomsAuthoritative();
    const rows = rowsAll.filter(r => {
      const rr = r.room || 'general';
      return !roomDel.has(rr) && (!authR || authR.has(rr));
    });
    if (!rows.length) return;
    const nm = await mirGetAll('dchat_names', 'name_norm,token,phash');
    const rm = await mirGetAll('dchat_rooms', 'slug,title');
    if (dbMode === 'db') {
      for (let i = 0; i < rows.length; i += 500) {
        await rfetch('POST', '/dchat_messages', rows.slice(i, i + 500).map(r => ({ room: r.room || 'general', name: r.name, text: r.text, ts: r.ts, token: r.token || '', edited: !!r.edited })), { Prefer: 'return=minimal' });
      }
      if (nm.length) await rfetch('POST', '/dchat_names', nm, { Prefer: 'resolution=merge-duplicates' });
    } else {
      for (const r of rows) {
        messages.push({ id: nextId(), room: r.room || 'general', name: r.name, text: r.text, ts: r.ts, token: r.token || '', edited: !!r.edited });
      }
      for (const r of nm) { nameRegistry[r.name_norm] = r.token; if (r.phash) namePw[r.name_norm] = r.phash; }
      saveHistory();
      saveNames();
      saveNamesPw();
    }
    for (const r of rm) {
      const slug = r.slug;
      if (!slugOk(slug) || roomDel.has(slug) || (authR && !authR.has(slug))) continue;
      rooms.set(slug, String(r.title || slug).slice(0, 40));
    }
    if (dbMode !== 'db') saveRoomsFile();
    console.log('Зеркало: восстановлено из облака: сообщений ' + rows.length + ', имён ' + nm.length + ', комнат ' + rm.length);
  } catch (e) { console.log('Зеркало: восстановление не удалось: ' + e.message); }
}

async function adminDeleteUserMsgs(key) {
  if (dbMode === 'db') {
    for (const nm of await adminNamesFor(key)) {
      try { await rfetch('DELETE', '/dchat_messages?name=eq.' + encodeURIComponent(nm)); } catch (e) { dbDown(e); throw e; }
    }
    return;
  }
  const before = messages.length;
  messages = messages.filter(m => norm(m.name) !== key);
  if (before !== messages.length) saveHistory();
}
async function adminRenameUserMsgs(fromKey, newName) {
  if (dbMode === 'db') {
    for (const nm of await adminNamesFor(fromKey)) {
      try { await rfetch('PATCH', '/dchat_messages?name=eq.' + encodeURIComponent(nm), { name: newName }); } catch (e) { dbDown(e); throw e; }
    }
    return;
  }
  let changed = 0;
  for (const m of messages) if (norm(m.name) === fromKey) { m.name = newName; changed++; }
  if (changed) saveHistory();
}
async function adminDeleteRoom(slug) {
  if (dbMode === 'db') {
    try { await rfetch('DELETE', '/dchat_messages?room=eq.' + encodeURIComponent(slug)); await rfetch('DELETE', '/dchat_rooms?slug=eq.' + encodeURIComponent(slug)); } catch (e) { dbDown(e); }
  } else {
    const before = messages.length;
    messages = messages.filter(m => (m.room || 'general') !== slug);
    if (before !== messages.length) saveHistory();
  }
  rooms.delete(slug);
  markRoomDeleted(slug);
  saveRoomsFile();
}

// --- Web Push: ключи VAPID (генерируются при первом запуске и сохраняются рядом со скриптом) ---
const VAPID = (() => {
  let v;
  try { v = JSON.parse(fs.readFileSync(path.join(__dirname, 'vapid.json'), 'utf8')); }
  catch (e) {
    const kp = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    v = {
      public: kp.publicKey.export({ type: 'spki', format: 'der' }).toString('base64url'),
      private: kp.privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64url')
    };
    try { fs.writeFileSync(path.join(__dirname, 'vapid.json'), JSON.stringify(v)); } catch (e2) { }
  }
  // сырой публичный ключ (04 || X || Y, 65 байт) — именно его ждут браузеры
  // в pushManager.subscribe({ applicationServerKey }) и push-сервисы в заголовке VAPID k=...
  try {
    const buf = Buffer.from(v.public, 'base64url');
    v.raw = (buf.length === 65 && buf[0] === 0x04) ? v.public : buf.slice(-65).toString('base64url');
  } catch (e3) { v.raw = v.public; }
  return v;
})();
const ROOM_NAME = 'Наш чат';
const MAX_MESSAGES = 500;          // сколько сообщений хранить в истории (на комнату)
const DATA_FILE = path.join(__dirname, 'messages.json');

// ===== БД: PostgREST. Таблицы: dchat_rooms, dchat_messages, dchat_names, dchat_subs (схема public).
// Если PostgREST недоступен — автоматический откат на файловое хранилище (messages.json и др.) =====
const REST = (process.env.CHAT_PG_URL || 'http://127.0.0.1:3000').replace(/\/+$/, '');
const PGKEY = process.env.CHAT_PG_KEY || '';
let dbMode = 'file'; // 'db' | 'file'
let rooms = new Map([['general', 'Общий']]);
let dbRetryTimer = null;

async function rfetch(method, p, body, headers) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 5000);
  try {
    const r = await fetch(REST + p, {
      method,
      headers: Object.assign({ 'Content-Type': 'application/json' }, PGKEY ? { apikey: PGKEY, Authorization: 'Bearer ' + PGKEY } : {}, headers || {}),
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: ctl.signal
    });
    if (!r.ok) throw new Error('PostgREST ' + r.status);
    const txt = await r.text();
    return txt ? JSON.parse(txt) : null;
  } finally { clearTimeout(t); }
}
function dbDown(e) {
  console.error('БД недоступна (' + e.message + '): работаю на файлах до перезапуска или до восстановления БД');
  dbMode = 'file';
  if (!dbRetryTimer) dbRetryTimer = setTimeout(() => { dbRetryTimer = null; dbCheck().catch(() => { }); }, 60000);
}
function slugOk(s) { return typeof s === 'string' && /^[a-z0-9_-]{1,32}$/.test(s); }
function roomOf(r) { return slugOk(r) && rooms.has(r) ? r : 'general'; }

// список комнат: конфиг rooms.json {"slug": "Название"} + таблица dchat_rooms
const ROOMS_FILE = path.join(__dirname, 'rooms.json');
try {
  const j = JSON.parse(fs.readFileSync(ROOMS_FILE, 'utf8'));
  if (j && typeof j === 'object' && !Array.isArray(j)) for (const [k, v] of Object.entries(j)) if (slugOk(k)) rooms.set(k, String(v || k).slice(0, 40));
} catch (e) { }

// надгробия удалённых комнат: БД и зеркало могут «воскресить» удалённое после перезапуска — не даём.
// rooms.json при работающем сервере всегда актуален, поэтому «есть в таблице/облаке, но нет в rooms.json» = удалена.
const ROOMS_DEL_FILE = path.join(__dirname, 'rooms-deleted.json');
const roomDel = new Set();
try {
  const j = JSON.parse(fs.readFileSync(ROOMS_DEL_FILE, 'utf8'));
  if (Array.isArray(j)) for (const x of j) if (slugOk(x)) roomDel.add(x);
} catch (e) { }
function saveRoomsDel() {
  try { fs.writeFileSync(ROOMS_DEL_FILE, JSON.stringify([...roomDel], null, 2)); } catch (e) { console.error('Не удалось сохранить rooms-deleted.json:', e.message); }
}
function roomAlive(slug) { if (roomDel.has(slug)) { roomDel.delete(slug); saveRoomsDel(); } }
function markRoomDeleted(slug) { if (slugOk(slug) && slug !== 'general') { roomDel.add(slug); saveRoomsDel(); } }
async function purgeRoomRefs(slug) { // подчистить следы удалённой комнаты (локальная БД)
  try { await rfetch('DELETE', '/dchat_messages?room=eq.' + encodeURIComponent(slug)); } catch (e) { }
  try { await rfetch('DELETE', '/dchat_rooms?slug=eq.' + encodeURIComponent(slug)); } catch (e) { }
}
function roomsAuthoritative() { // валидный rooms.json (с «general») = эталонный список комнат
  try {
    const j = JSON.parse(fs.readFileSync(ROOMS_FILE, 'utf8'));
    if (j && typeof j === 'object' && !Array.isArray(j)) {
      const have = new Set(Object.keys(j).filter(slugOk));
      if (have.has('general')) return have;
    }
  } catch (e) { }
  return null;
}

async function syncRooms() { // долить комнаты из rooms.json в таблицу
  if (dbMode !== 'db') return;
  try {
    const have = new Set(((await rfetch('GET', '/dchat_rooms?select=slug')) || []).map(r => r.slug));
    const batch = [...rooms.entries()].filter(([s]) => !have.has(s)).map(([slug, title]) => ({ slug, title }));
    if (batch.length) await rfetch('POST', '/dchat_rooms', batch, { Prefer: 'resolution=merge-duplicates' });
  } catch (e) { dbDown(e); }
}
// slug из названия: латиница/цифры остаются, кириллица транслитерируется, прочее -> дефис; уникализация суффиксом
const TRANSLIT = { 'а':'a','б':'b','в':'v','г':'g','д':'d','е':'e','ё':'e','ж':'zh','з':'z','и':'i','й':'i','к':'k','л':'l','м':'m','н':'n','о':'o','п':'p','р':'r','с':'s','т':'t','у':'u','ф':'f','х':'h','ц':'ts','ч':'ch','ш':'sh','щ':'sch','ъ':'','ы':'y','ь':'','э':'e','ю':'yu','я':'ya' };
function slugFromTitle(t) {
  let s = String(t || '').toLowerCase().split('').map(c => {
    if (/[a-z0-9]/.test(c)) return c;
    if (c === ' ' || c === '-') return '-';
    if (Object.prototype.hasOwnProperty.call(TRANSLIT, c)) return TRANSLIT[c];
    return '-';
  }).join('').replace(/-+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32).replace(/^-+|-+$/g, '');
  if (!s) s = 'room';
  const base = s;
  let n = 2;
  while (rooms.has(s)) s = (base.slice(0, 29) + '-' + (n++));
  return s;
}
function saveRoomsFile() { // актуальный список комнат -> rooms.json (конфиг читается при старте)
  try { fs.writeFileSync(ROOMS_FILE, JSON.stringify(Object.fromEntries(rooms), null, 2)); } catch (e) { console.error('Не удалось сохранить rooms.json:', e.message); }
}

// одноразовый перенос старых json-файлов в БД (таблицы пустые -> импорт -> файлы переименовываются)
async function importLegacy() {
  const mFile = path.join(__dirname, 'messages.json');
  const nFile = path.join(__dirname, 'names.json');
  const sFile = path.join(__dirname, 'subscriptions.json');
  try {
    const mRows = await rfetch('GET', '/dchat_messages?select=id&limit=1');
    const nRows = await rfetch('GET', '/dchat_names?select=name_norm&limit=1');
    const sRows = await rfetch('GET', '/dchat_subs?select=endpoint&limit=1');
    if ((!mRows || !mRows.length) && fs.existsSync(mFile)) {
      try {
        const arr = JSON.parse(fs.readFileSync(mFile, 'utf8')) || [];
        if (Array.isArray(arr) && arr.length) {
          const batch = arr.slice(-5000).map(m => ({ room: roomOf(m.room), name: m.name || '', text: m.text || '', ts: Number(m.ts) || 0, token: m.token || '', edited: !!m.edited }));
          await rfetch('POST', '/dchat_messages', batch);
          console.log('Импортировано сообщений в БД: ' + batch.length);
        }
        fs.renameSync(mFile, mFile + '.imported');
      } catch (e) { console.error('Импорт messages.json не удался:', e.message); }
    }
    if ((!nRows || !nRows.length) && fs.existsSync(nFile)) {
      try {
        const j = JSON.parse(fs.readFileSync(nFile, 'utf8')) || {};
        const batch = Object.entries(j).slice(0, 2000).map(([name_norm, token]) => ({ name_norm, token: String(token || '') }));
        if (batch.length) await rfetch('POST', '/dchat_names', batch, { Prefer: 'resolution=merge-duplicates' });
        fs.renameSync(nFile, nFile + '.imported');
      } catch (e) { console.error('Импорт names.json не удался:', e.message); }
    }
    if ((!sRows || !sRows.length) && fs.existsSync(sFile)) {
      try {
        const arr = JSON.parse(fs.readFileSync(sFile, 'utf8')) || [];
        const batch = arr.slice(0, 2000).map(s => ({ endpoint: s.endpoint || '', p256dh: (s.keys && s.keys.p256dh) || '', auth: (s.keys && s.keys.auth) || '', name: s.name || '' })).filter(s => s.endpoint && s.p256dh && s.auth);
        if (batch.length) await rfetch('POST', '/dchat_subs', batch, { Prefer: 'resolution=merge-duplicates' });
        fs.renameSync(sFile, sFile + '.imported');
      } catch (e) { console.error('Импорт subscriptions.json не удался:', e.message); }
    }
  } catch (e) { dbDown(e); }
}

// одноразовое шифрование старых открытых сообщений в БД (пакетами по 200)
async function migratePlaintext() {
  try {
    let total = 0;
    for (let i = 0; i < 50; i++) {
      const rows = await rfetch('GET', '/dchat_messages?select=id,text&text=not.like.enc1.%25&limit=200');
      if (!Array.isArray(rows) || !rows.length) break;
      let n = 0;
      for (const r of rows) {
        if (typeof r.text !== 'string' || isEncPush(r.text)) continue;
        try { await rfetch('PATCH', '/dchat_messages?id=eq.' + encodeURIComponent(r.id), { text: serverEncrypt(r.text) }); n++; } catch (e) { }
      }
      total += n;
      if (!n) break;
    }
    if (total) console.log('Шифрование истории: зашифровано ' + total + ' сообщений в БД');
  } catch (e) { console.error('Шифрование истории не удалось:', e.message); }
}

// дожим сообщений, накопленных в файловом режиме, когда БД была недоступна
async function importPendingFileMessages() {
  const mFile = path.join(__dirname, 'messages.json');
  if (!fs.existsSync(mFile)) return;
  try {
    const arr = JSON.parse(fs.readFileSync(mFile, 'utf8')) || [];
    if (!Array.isArray(arr) || !arr.length) { try { fs.renameSync(mFile, mFile + '.imported'); } catch (e) { } return; }
    const have = new Set(((await rfetch('GET', '/dchat_messages?select=room,name,text,ts&limit=10000')) || []).map(r => (r.room || 'general') + '|' + r.name + '|' + r.text + '|' + r.ts));
    const batch = arr.filter(m => m.name && m.text && !have.has((m.room || 'general') + '|' + m.name + '|' + m.text + '|' + (Number(m.ts) || 0))).slice(0, 2000).map(m => ({ room: roomOf(m.room), name: m.name, text: m.text, ts: Number(m.ts) || 0, token: m.token || '', edited: !!m.edited }));
    if (batch.length) {
      await rfetch('POST', '/dchat_messages', batch);
      console.log('Дописано в БД из файла: ' + batch.length + ' сообщений');
    }
    fs.renameSync(mFile, mFile + '.imported');
  } catch (e) { console.error('Дожим messages.json не удался:', e.message); }
}

async function dbCheck() {
  try {
    const roomsRows = await rfetch('GET', '/dchat_rooms?select=slug,title');
    if (!Array.isArray(roomsRows)) throw new Error('неожиданный ответ PostgREST');
    const auth = roomsAuthoritative();
    const stale = [];
    for (const r of roomsRows) {
      const slug = r.slug;
      if (!slugOk(slug)) continue;
      if (roomDel.has(slug) || (auth && !auth.has(slug))) { if (!stale.includes(slug)) stale.push(slug); continue; }
      rooms.set(slug, String(r.title || r.slug).slice(0, 40));
    }
    if (stale.length) {
      console.log('Чищу удалённые комнаты из БД: ' + stale.join(', '));
      for (const slug of stale) { rooms.delete(slug); await purgeRoomRefs(slug); }
    }
    dbMode = 'db';
    console.log('Хранилище: PostgREST ' + REST + ' (' + rooms.size + ' комнат)');
    await importLegacy();
    if (dbMode === 'db') { try { await importPendingFileMessages(); } catch (e) { } }
    if (dbMode === 'db') await migratePlaintext();
    if (dbMode === 'db') {
      try {
        const rows = await dbListSubs();
        const mapped = (rows || []).filter(r => r.endpoint && r.p256dh && r.auth).map(r => ({ endpoint: r.endpoint, keys: { p256dh: r.p256dh, auth: r.auth }, name: r.name || '' }));
        if (mapped.length) {
          const have = new Set(subs.map(s => s.endpoint));
          subs = mapped.concat(subs.filter(s => !have.has(s.endpoint))).slice(0, 1000);
          console.log('Подписок push загружено из БД: ' + mapped.length);
        }
      } catch (e) { console.error('Загрузка подписок из БД не удалась:', e.message); }
    }
    if (dbMode === 'db') await syncRooms();
  } catch (e) {
    console.log('Хранилище: файлы (БД недоступна: ' + e.message + ')');
    dbDown(e);
  }
}

// ===== DB-операции =====
async function dbListMessages(room, limit) {
  const rows = await rfetch('GET', '/dchat_messages?select=id,room,name,text,ts,edited&room=eq.' + encodeURIComponent(room) + '&order=ts.desc,id.desc&limit=' + limit);
  return (rows || []).reverse();
}
async function dbInsertMessage(m) {
  const r = await rfetch('POST', '/dchat_messages', { room: m.room, name: m.name, text: m.text, ts: m.ts, token: m.token, edited: false }, { Prefer: 'return=representation' });
  if (r && r[0]) m.id = r[0].id;
  return m;
}
async function dbGetMessage(id, token) {
  const r = await rfetch('GET', '/dchat_messages?select=id,room&limit=1' + '&id=eq.' + encodeURIComponent(id) + '&token=eq.' + encodeURIComponent(token));
  return r && r[0] ? r[0] : null;
}
async function dbEditMessage(id, token, text) { await rfetch('PATCH', '/dchat_messages?id=eq.' + encodeURIComponent(id) + '&token=eq.' + encodeURIComponent(token), { text, edited: true }); }
async function dbDeleteMessage(id, token) { await rfetch('DELETE', '/dchat_messages?id=eq.' + encodeURIComponent(id) + '&token=eq.' + encodeURIComponent(token)); }

async function dbGetNameRow(key) { const r = await rfetch('GET', '/dchat_names?select=token,phash&name_norm=eq.' + encodeURIComponent(key)); return r && r[0] ? { token: r[0].token, phash: r[0].phash || null } : null; }
async function dbGetName(key) { const r = await dbGetNameRow(key); return r ? r.token : null; }
async function dbCountNames() { const r = await rfetch('GET', '/dchat_names?select=name_norm&limit=501'); return r ? r.length : 0; }
async function dbSetName(key, tok, phash) { const row = { name_norm: key, token: tok }; if (phash !== undefined) row.phash = phash || null; await rfetch('POST', '/dchat_names', row, { Prefer: 'resolution=merge-duplicates' }); }
async function dbDelName(key) { await rfetch('DELETE', '/dchat_names?name_norm=eq.' + encodeURIComponent(key)); }

async function dbListSubs() { return (await rfetch('GET', '/dchat_subs')) || []; }
async function dbUpsertSub(s) { await rfetch('POST', '/dchat_subs', { endpoint: s.endpoint, p256dh: s.keys.p256dh, auth: s.keys.auth, name: s.name || '' }, { Prefer: 'resolution=merge-duplicates' }); }
async function dbDelSub(ep) { await rfetch('DELETE', '/dchat_subs?endpoint=eq.' + encodeURIComponent(ep)); }

// ===== хранилище (режим файла; в db-режиме тоже используется как fallback) =====
let messages = [];
try {
  messages = (JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')) || []).map(m => (m.room ? m : Object.assign({}, m, { room: 'general' })));
} catch (e) { /* первый запуск */ }
// шифрование открытых текстов при старте (файловый режим): БД/файлы не должны содержать plaintext
try {
  let encFileN = 0;
  for (const m of messages) if (typeof m.text === 'string' && !isEncPush(m.text)) { m.text = serverEncrypt(m.text); encFileN++; }
  if (encFileN) { saveHistory(); console.log('Шифрование истории (файлы): зашифровано ' + encFileN + ' сообщений'); }
} catch (e) { console.error('Шифрование истории (файлы) не удалось:', e.message); }
function saveHistory() {
  const per = Math.max(200, Math.ceil(MAX_MESSAGES * 1.2) * Math.max(1, rooms.size));
  fs.writeFile(DATA_FILE, JSON.stringify(messages.slice(-per)), (e) => {
    if (e) console.error('Не удалось сохранить историю:', e.message);
  });
}

const clients = new Map(); // response -> { name, room, cid, lastPing }
// вычистка мёртвых сессий: клиент молчит дольше 3 минут — убираем из онлайна
const HEARTBEAT_MS = 60000;
const DEAD_MS = parseInt(process.env.CHAT_DEAD_MS || '180000', 10);
const SWEEP_MS = parseInt(process.env.CHAT_SWEEP_MS || '30000', 10);
setInterval(() => {
  if (process.env.CHAT_SWEEP_DEBUG) console.log('Свип-тик: клиентов ' + clients.size);
  const now = Date.now();
  let changed = false;
  for (const [res, meta] of clients) {
    // непингующие (старые вкладки без heartbeat) вычищаются уже через минуту тишины
    const limit = meta && meta.pinged ? DEAD_MS : 60000;
    if (meta && meta.lastPing && now - meta.lastPing > limit) {
      console.log('Онлайн-чистка: ' + meta.name + ' молчал ' + Math.round((now - meta.lastPing) / 1000) + ' с');
      try { res.end(); } catch (e) { }
      clients.delete(res);
      changed = true;
    }
  }
  if (changed) broadcast('online', onlineList());
}, SWEEP_MS).unref();

function validName(n) { return typeof n === 'string' && n.trim().length >= 1 && n.trim().length <= 24; }

function nextId() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 8); }

function broadcast(event, data, room) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const [res, meta] of clients) {
    if (room && meta && meta.room && meta.room !== room) continue;
    try { res.write(payload); } catch (e) { /* соединение умерло, уберётся в close */ }
  }
}

function onlineList() {
  const now = Date.now();
  // в онлайне показываем только тех, кто подтверждает жизнь пингом (свежий пинг в пределах 2 минут);
  // один ник = один человек, сколько бы устройств или вкладок он ни открыл
  const seen = new Map();
  for (const c of clients.values()) {
    if (!c.pinged || now - c.lastPing >= 120000) continue;
    const k = norm(c.name);
    if (!seen.has(k)) seen.set(k, c.name);
  }
  return [...seen.values()];
}

function safeText(t, max) {
  if (typeof t !== 'string') return null;
  t = t.replace(/\r\n/g, '\n').trim();
  if (!t) return null;
  if (t.length > (max || 2000)) t = t.slice(0, max || 2000);
  return t;
}

function send(res, code, body, type) {
  const hdrs = { 'Content-Type': type || 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY' };
  if ((type || '').startsWith('text/html')) hdrs['Content-Security-Policy'] = "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'";
  res.writeHead(code, hdrs);
  res.end(body);
}

const QR_B64 = 'Ly8tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0KLy8KLy8gUVIgQ29kZSBHZW5lcmF0b3IgZm9yIEphdmFTY3JpcHQKLy8KLy8gQ29weXJpZ2h0IChjKSAyMDA5IEthenVoaWtvIEFyYXNlCi8vCi8vIFVSTDogaHR0cDovL3d3dy5kLXByb2plY3QuY29tLwovLwovLyBMaWNlbnNlZCB1bmRlciB0aGUgTUlUIGxpY2Vuc2U6Ci8vICBodHRwOi8vd3d3Lm9wZW5zb3VyY2Uub3JnL2xpY2Vuc2VzL21pdC1saWNlbnNlLnBocAovLwovLyBUaGUgd29yZCAnUVIgQ29kZScgaXMgcmVnaXN0ZXJlZCB0cmFkZW1hcmsgb2YKLy8gREVOU08gV0FWRSBJTkNPUlBPUkFURUQKLy8gIGh0dHA6Ly93d3cuZGVuc28td2F2ZS5jb20vcXJjb2RlL2ZhcXBhdGVudC1lLmh0bWwKLy8KLy8tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0KCnZhciBxcmNvZGUgPSBmdW5jdGlvbigpIHsKCiAgLy8tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0KICAvLyBxcmNvZGUKICAvLy0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLQoKICAvKioKICAgKiBxcmNvZGUKICAgKiBAcGFyYW0gdHlwZU51bWJlciAxIHRvIDQwCiAgICogQHBhcmFtIGVycm9yQ29ycmVjdGlvbkxldmVsICdMJywnTScsJ1EnLCdIJwogICAqLwogIHZhciBxcmNvZGUgPSBmdW5jdGlvbih0eXBlTnVtYmVyLCBlcnJvckNvcnJlY3Rpb25MZXZlbCkgewoKICAgIHZhciBQQUQwID0gMHhFQzsKICAgIHZhciBQQUQxID0gMHgxMTsKCiAgICB2YXIgX3R5cGVOdW1iZXIgPSB0eXBlTnVtYmVyOwogICAgdmFyIF9lcnJvckNvcnJlY3Rpb25MZXZlbCA9IFFSRXJyb3JDb3JyZWN0aW9uTGV2ZWxbZXJyb3JDb3JyZWN0aW9uTGV2ZWxdOwogICAgdmFyIF9tb2R1bGVzID0gbnVsbDsKICAgIHZhciBfbW9kdWxlQ291bnQgPSAwOwogICAgdmFyIF9kYXRhQ2FjaGUgPSBudWxsOwogICAgdmFyIF9kYXRhTGlzdCA9IFtdOwoKICAgIHZhciBfdGhpcyA9IHt9OwoKICAgIHZhciBtYWtlSW1wbCA9IGZ1bmN0aW9uKHRlc3QsIG1hc2tQYXR0ZXJuKSB7CgogICAgICBfbW9kdWxlQ291bnQgPSBfdHlwZU51bWJlciAqIDQgKyAxNzsKICAgICAgX21vZHVsZXMgPSBmdW5jdGlvbihtb2R1bGVDb3VudCkgewogICAgICAgIHZhciBtb2R1bGVzID0gbmV3IEFycmF5KG1vZHVsZUNvdW50KTsKICAgICAgICBmb3IgKHZhciByb3cgPSAwOyByb3cgPCBtb2R1bGVDb3VudDsgcm93ICs9IDEpIHsKICAgICAgICAgIG1vZHVsZXNbcm93XSA9IG5ldyBBcnJheShtb2R1bGVDb3VudCk7CiAgICAgICAgICBmb3IgKHZhciBjb2wgPSAwOyBjb2wgPCBtb2R1bGVDb3VudDsgY29sICs9IDEpIHsKICAgICAgICAgICAgbW9kdWxlc1tyb3ddW2NvbF0gPSBudWxsOwogICAgICAgICAgfQogICAgICAgIH0KICAgICAgICByZXR1cm4gbW9kdWxlczsKICAgICAgfShfbW9kdWxlQ291bnQpOwoKICAgICAgc2V0dXBQb3NpdGlvblByb2JlUGF0dGVybigwLCAwKTsKICAgICAgc2V0dXBQb3NpdGlvblByb2JlUGF0dGVybihfbW9kdWxlQ291bnQgLSA3LCAwKTsKICAgICAgc2V0dXBQb3NpdGlvblByb2JlUGF0dGVybigwLCBfbW9kdWxlQ291bnQgLSA3KTsKICAgICAgc2V0dXBQb3NpdGlvbkFkanVzdFBhdHRlcm4oKTsKICAgICAgc2V0dXBUaW1pbmdQYXR0ZXJuKCk7CiAgICAgIHNldHVwVHlwZUluZm8odGVzdCwgbWFza1BhdHRlcm4pOwoKICAgICAgaWYgKF90eXBlTnVtYmVyID49IDcpIHsKICAgICAgICBzZXR1cFR5cGVOdW1iZXIodGVzdCk7CiAgICAgIH0KCiAgICAgIGlmIChfZGF0YUNhY2hlID09IG51bGwpIHsKICAgICAgICBfZGF0YUNhY2hlID0gY3JlYXRlRGF0YShfdHlwZU51bWJlciwgX2Vycm9yQ29ycmVjdGlvbkxldmVsLCBfZGF0YUxpc3QpOwogICAgICB9CgogICAgICBtYXBEYXRhKF9kYXRhQ2FjaGUsIG1hc2tQYXR0ZXJuKTsKICAgIH07CgogICAgdmFyIHNldHVwUG9zaXRpb25Qcm9iZVBhdHRlcm4gPSBmdW5jdGlvbihyb3csIGNvbCkgewoKICAgICAgZm9yICh2YXIgciA9IC0xOyByIDw9IDc7IHIgKz0gMSkgewoKICAgICAgICBpZiAocm93ICsgciA8PSAtMSB8fCBfbW9kdWxlQ291bnQgPD0gcm93ICsgcikgY29udGludWU7CgogICAgICAgIGZvciAodmFyIGMgPSAtMTsgYyA8PSA3OyBjICs9IDEpIHsKCiAgICAgICAgICBpZiAoY29sICsgYyA8PSAtMSB8fCBfbW9kdWxlQ291bnQgPD0gY29sICsgYykgY29udGludWU7CgogICAgICAgICAgaWYgKCAoMCA8PSByICYmIHIgPD0gNiAmJiAoYyA9PSAwIHx8IGMgPT0gNikgKQogICAgICAgICAgICAgIHx8ICgwIDw9IGMgJiYgYyA8PSA2ICYmIChyID09IDAgfHwgciA9PSA2KSApCiAgICAgICAgICAgICAgfHwgKDIgPD0gciAmJiByIDw9IDQgJiYgMiA8PSBjICYmIGMgPD0gNCkgKSB7CiAgICAgICAgICAgIF9tb2R1bGVzW3JvdyArIHJdW2NvbCArIGNdID0gdHJ1ZTsKICAgICAgICAgIH0gZWxzZSB7CiAgICAgICAgICAgIF9tb2R1bGVzW3JvdyArIHJdW2NvbCArIGNdID0gZmFsc2U7CiAgICAgICAgICB9CiAgICAgICAgfQogICAgICB9CiAgICB9OwoKICAgIHZhciBnZXRCZXN0TWFza1BhdHRlcm4gPSBmdW5jdGlvbigpIHsKCiAgICAgIHZhciBtaW5Mb3N0UG9pbnQgPSAwOwogICAgICB2YXIgcGF0dGVybiA9IDA7CgogICAgICBmb3IgKHZhciBpID0gMDsgaSA8IDg7IGkgKz0gMSkgewoKICAgICAgICBtYWtlSW1wbCh0cnVlLCBpKTsKCiAgICAgICAgdmFyIGxvc3RQb2ludCA9IFFSVXRpbC5nZXRMb3N0UG9pbnQoX3RoaXMpOwoKICAgICAgICBpZiAoaSA9PSAwIHx8IG1pbkxvc3RQb2ludCA+IGxvc3RQb2ludCkgewogICAgICAgICAgbWluTG9zdFBvaW50ID0gbG9zdFBvaW50OwogICAgICAgICAgcGF0dGVybiA9IGk7CiAgICAgICAgfQogICAgICB9CgogICAgICByZXR1cm4gcGF0dGVybjsKICAgIH07CgogICAgdmFyIHNldHVwVGltaW5nUGF0dGVybiA9IGZ1bmN0aW9uKCkgewoKICAgICAgZm9yICh2YXIgciA9IDg7IHIgPCBfbW9kdWxlQ291bnQgLSA4OyByICs9IDEpIHsKICAgICAgICBpZiAoX21vZHVsZXNbcl1bNl0gIT0gbnVsbCkgewogICAgICAgICAgY29udGludWU7CiAgICAgICAgfQogICAgICAgIF9tb2R1bGVzW3JdWzZdID0gKHIgJSAyID09IDApOwogICAgICB9CgogICAgICBmb3IgKHZhciBjID0gODsgYyA8IF9tb2R1bGVDb3VudCAtIDg7IGMgKz0gMSkgewogICAgICAgIGlmIChfbW9kdWxlc1s2XVtjXSAhPSBudWxsKSB7CiAgICAgICAgICBjb250aW51ZTsKICAgICAgICB9CiAgICAgICAgX21vZHVsZXNbNl1bY10gPSAoYyAlIDIgPT0gMCk7CiAgICAgIH0KICAgIH07CgogICAgdmFyIHNldHVwUG9zaXRpb25BZGp1c3RQYXR0ZXJuID0gZnVuY3Rpb24oKSB7CgogICAgICB2YXIgcG9zID0gUVJVdGlsLmdldFBhdHRlcm5Qb3NpdGlvbihfdHlwZU51bWJlcik7CgogICAgICBmb3IgKHZhciBpID0gMDsgaSA8IHBvcy5sZW5ndGg7IGkgKz0gMSkgewoKICAgICAgICBmb3IgKHZhciBqID0gMDsgaiA8IHBvcy5sZW5ndGg7IGogKz0gMSkgewoKICAgICAgICAgIHZhciByb3cgPSBwb3NbaV07CiAgICAgICAgICB2YXIgY29sID0gcG9zW2pdOwoKICAgICAgICAgIGlmIChfbW9kdWxlc1tyb3ddW2NvbF0gIT0gbnVsbCkgewogICAgICAgICAgICBjb250aW51ZTsKICAgICAgICAgIH0KCiAgICAgICAgICBmb3IgKHZhciByID0gLTI7IHIgPD0gMjsgciArPSAxKSB7CgogICAgICAgICAgICBmb3IgKHZhciBjID0gLTI7IGMgPD0gMjsgYyArPSAxKSB7CgogICAgICAgICAgICAgIGlmIChyID09IC0yIHx8IHIgPT0gMiB8fCBjID09IC0yIHx8IGMgPT0gMgogICAgICAgICAgICAgICAgICB8fCAociA9PSAwICYmIGMgPT0gMCkgKSB7CiAgICAgICAgICAgICAgICBfbW9kdWxlc1tyb3cgKyByXVtjb2wgKyBjXSA9IHRydWU7CiAgICAgICAgICAgICAgfSBlbHNlIHsKICAgICAgICAgICAgICAgIF9tb2R1bGVzW3JvdyArIHJdW2NvbCArIGNdID0gZmFsc2U7CiAgICAgICAgICAgICAgfQogICAgICAgICAgICB9CiAgICAgICAgICB9CiAgICAgICAgfQogICAgICB9CiAgICB9OwoKICAgIHZhciBzZXR1cFR5cGVOdW1iZXIgPSBmdW5jdGlvbih0ZXN0KSB7CgogICAgICB2YXIgYml0cyA9IFFSVXRpbC5nZXRCQ0hUeXBlTnVtYmVyKF90eXBlTnVtYmVyKTsKCiAgICAgIGZvciAodmFyIGkgPSAwOyBpIDwgMTg7IGkgKz0gMSkgewogICAgICAgIHZhciBtb2QgPSAoIXRlc3QgJiYgKCAoYml0cyA+PiBpKSAmIDEpID09IDEpOwogICAgICAgIF9tb2R1bGVzW01hdGguZmxvb3IoaSAvIDMpXVtpICUgMyArIF9tb2R1bGVDb3VudCAtIDggLSAzXSA9IG1vZDsKICAgICAgfQoKICAgICAgZm9yICh2YXIgaSA9IDA7IGkgPCAxODsgaSArPSAxKSB7CiAgICAgICAgdmFyIG1vZCA9ICghdGVzdCAmJiAoIChiaXRzID4+IGkpICYgMSkgPT0gMSk7CiAgICAgICAgX21vZHVsZXNbaSAlIDMgKyBfbW9kdWxlQ291bnQgLSA4IC0gM11bTWF0aC5mbG9vcihpIC8gMyldID0gbW9kOwogICAgICB9CiAgICB9OwoKICAgIHZhciBzZXR1cFR5cGVJbmZvID0gZnVuY3Rpb24odGVzdCwgbWFza1BhdHRlcm4pIHsKCiAgICAgIHZhciBkYXRhID0gKF9lcnJvckNvcnJlY3Rpb25MZXZlbCA8PCAzKSB8IG1hc2tQYXR0ZXJuOwogICAgICB2YXIgYml0cyA9IFFSVXRpbC5nZXRCQ0hUeXBlSW5mbyhkYXRhKTsKCiAgICAgIC8vIHZlcnRpY2FsCiAgICAgIGZvciAodmFyIGkgPSAwOyBpIDwgMTU7IGkgKz0gMSkgewoKICAgICAgICB2YXIgbW9kID0gKCF0ZXN0ICYmICggKGJpdHMgPj4gaSkgJiAxKSA9PSAxKTsKCiAgICAgICAgaWYgKGkgPCA2KSB7CiAgICAgICAgICBfbW9kdWxlc1tpXVs4XSA9IG1vZDsKICAgICAgICB9IGVsc2UgaWYgKGkgPCA4KSB7CiAgICAgICAgICBfbW9kdWxlc1tpICsgMV1bOF0gPSBtb2Q7CiAgICAgICAgfSBlbHNlIHsKICAgICAgICAgIF9tb2R1bGVzW19tb2R1bGVDb3VudCAtIDE1ICsgaV1bOF0gPSBtb2Q7CiAgICAgICAgfQogICAgICB9CgogICAgICAvLyBob3Jpem9udGFsCiAgICAgIGZvciAodmFyIGkgPSAwOyBpIDwgMTU7IGkgKz0gMSkgewoKICAgICAgICB2YXIgbW9kID0gKCF0ZXN0ICYmICggKGJpdHMgPj4gaSkgJiAxKSA9PSAxKTsKCiAgICAgICAgaWYgKGkgPCA4KSB7CiAgICAgICAgICBfbW9kdWxlc1s4XVtfbW9kdWxlQ291bnQgLSBpIC0gMV0gPSBtb2Q7CiAgICAgICAgfSBlbHNlIGlmIChpIDwgOSkgewogICAgICAgICAgX21vZHVsZXNbOF1bMTUgLSBpIC0gMSArIDFdID0gbW9kOwogICAgICAgIH0gZWxzZSB7CiAgICAgICAgICBfbW9kdWxlc1s4XVsxNSAtIGkgLSAxXSA9IG1vZDsKICAgICAgICB9CiAgICAgIH0KCiAgICAgIC8vIGZpeGVkIG1vZHVsZQogICAgICBfbW9kdWxlc1tfbW9kdWxlQ291bnQgLSA4XVs4XSA9ICghdGVzdCk7CiAgICB9OwoKICAgIHZhciBtYXBEYXRhID0gZnVuY3Rpb24oZGF0YSwgbWFza1BhdHRlcm4pIHsKCiAgICAgIHZhciBpbmMgPSAtMTsKICAgICAgdmFyIHJvdyA9IF9tb2R1bGVDb3VudCAtIDE7CiAgICAgIHZhciBiaXRJbmRleCA9IDc7CiAgICAgIHZhciBieXRlSW5kZXggPSAwOwogICAgICB2YXIgbWFza0Z1bmMgPSBRUlV0aWwuZ2V0TWFza0Z1bmN0aW9uKG1hc2tQYXR0ZXJuKTsKCiAgICAgIGZvciAodmFyIGNvbCA9IF9tb2R1bGVDb3VudCAtIDE7IGNvbCA+IDA7IGNvbCAtPSAyKSB7CgogICAgICAgIGlmIChjb2wgPT0gNikgY29sIC09IDE7CgogICAgICAgIHdoaWxlICh0cnVlKSB7CgogICAgICAgICAgZm9yICh2YXIgYyA9IDA7IGMgPCAyOyBjICs9IDEpIHsKCiAgICAgICAgICAgIGlmIChfbW9kdWxlc1tyb3ddW2NvbCAtIGNdID09IG51bGwpIHsKCiAgICAgICAgICAgICAgdmFyIGRhcmsgPSBmYWxzZTsKCiAgICAgICAgICAgICAgaWYgKGJ5dGVJbmRleCA8IGRhdGEubGVuZ3RoKSB7CiAgICAgICAgICAgICAgICBkYXJrID0gKCAoIChkYXRhW2J5dGVJbmRleF0gPj4+IGJpdEluZGV4KSAmIDEpID09IDEpOwogICAgICAgICAgICAgIH0KCiAgICAgICAgICAgICAgdmFyIG1hc2sgPSBtYXNrRnVuYyhyb3csIGNvbCAtIGMpOwoKICAgICAgICAgICAgICBpZiAobWFzaykgewogICAgICAgICAgICAgICAgZGFyayA9ICFkYXJrOwogICAgICAgICAgICAgIH0KCiAgICAgICAgICAgICAgX21vZHVsZXNbcm93XVtjb2wgLSBjXSA9IGRhcms7CiAgICAgICAgICAgICAgYml0SW5kZXggLT0gMTsKCiAgICAgICAgICAgICAgaWYgKGJpdEluZGV4ID09IC0xKSB7CiAgICAgICAgICAgICAgICBieXRlSW5kZXggKz0gMTsKICAgICAgICAgICAgICAgIGJpdEluZGV4ID0gNzsKICAgICAgICAgICAgICB9CiAgICAgICAgICAgIH0KICAgICAgICAgIH0KCiAgICAgICAgICByb3cgKz0gaW5jOwoKICAgICAgICAgIGlmIChyb3cgPCAwIHx8IF9tb2R1bGVDb3VudCA8PSByb3cpIHsKICAgICAgICAgICAgcm93IC09IGluYzsKICAgICAgICAgICAgaW5jID0gLWluYzsKICAgICAgICAgICAgYnJlYWs7CiAgICAgICAgICB9CiAgICAgICAgfQogICAgICB9CiAgICB9OwoKICAgIHZhciBjcmVhdGVCeXRlcyA9IGZ1bmN0aW9uKGJ1ZmZlciwgcnNCbG9ja3MpIHsKCiAgICAgIHZhciBvZmZzZXQgPSAwOwoKICAgICAgdmFyIG1heERjQ291bnQgPSAwOwogICAgICB2YXIgbWF4RWNDb3VudCA9IDA7CgogICAgICB2YXIgZGNkYXRhID0gbmV3IEFycmF5KHJzQmxvY2tzLmxlbmd0aCk7CiAgICAgIHZhciBlY2RhdGEgPSBuZXcgQXJyYXkocnNCbG9ja3MubGVuZ3RoKTsKCiAgICAgIGZvciAodmFyIHIgPSAwOyByIDwgcnNCbG9ja3MubGVuZ3RoOyByICs9IDEpIHsKCiAgICAgICAgdmFyIGRjQ291bnQgPSByc0Jsb2Nrc1tyXS5kYXRhQ291bnQ7CiAgICAgICAgdmFyIGVjQ291bnQgPSByc0Jsb2Nrc1tyXS50b3RhbENvdW50IC0gZGNDb3VudDsKCiAgICAgICAgbWF4RGNDb3VudCA9IE1hdGgubWF4KG1heERjQ291bnQsIGRjQ291bnQpOwogICAgICAgIG1heEVjQ291bnQgPSBNYXRoLm1heChtYXhFY0NvdW50LCBlY0NvdW50KTsKCiAgICAgICAgZGNkYXRhW3JdID0gbmV3IEFycmF5KGRjQ291bnQpOwoKICAgICAgICBmb3IgKHZhciBpID0gMDsgaSA8IGRjZGF0YVtyXS5sZW5ndGg7IGkgKz0gMSkgewogICAgICAgICAgZGNkYXRhW3JdW2ldID0gMHhmZiAmIGJ1ZmZlci5nZXRCdWZmZXIoKVtpICsgb2Zmc2V0XTsKICAgICAgICB9CiAgICAgICAgb2Zmc2V0ICs9IGRjQ291bnQ7CgogICAgICAgIHZhciByc1BvbHkgPSBRUlV0aWwuZ2V0RXJyb3JDb3JyZWN0UG9seW5vbWlhbChlY0NvdW50KTsKICAgICAgICB2YXIgcmF3UG9seSA9IHFyUG9seW5vbWlhbChkY2RhdGFbcl0sIHJzUG9seS5nZXRMZW5ndGgoKSAtIDEpOwoKICAgICAgICB2YXIgbW9kUG9seSA9IHJhd1BvbHkubW9kKHJzUG9seSk7CiAgICAgICAgZWNkYXRhW3JdID0gbmV3IEFycmF5KHJzUG9seS5nZXRMZW5ndGgoKSAtIDEpOwogICAgICAgIGZvciAodmFyIGkgPSAwOyBpIDwgZWNkYXRhW3JdLmxlbmd0aDsgaSArPSAxKSB7CiAgICAgICAgICB2YXIgbW9kSW5kZXggPSBpICsgbW9kUG9seS5nZXRMZW5ndGgoKSAtIGVjZGF0YVtyXS5sZW5ndGg7CiAgICAgICAgICBlY2RhdGFbcl1baV0gPSAobW9kSW5kZXggPj0gMCk/IG1vZFBvbHkuZ2V0QXQobW9kSW5kZXgpIDogMDsKICAgICAgICB9CiAgICAgIH0KCiAgICAgIHZhciB0b3RhbENvZGVDb3VudCA9IDA7CiAgICAgIGZvciAodmFyIGkgPSAwOyBpIDwgcnNCbG9ja3MubGVuZ3RoOyBpICs9IDEpIHsKICAgICAgICB0b3RhbENvZGVDb3VudCArPSByc0Jsb2Nrc1tpXS50b3RhbENvdW50OwogICAgICB9CgogICAgICB2YXIgZGF0YSA9IG5ldyBBcnJheSh0b3RhbENvZGVDb3VudCk7CiAgICAgIHZhciBpbmRleCA9IDA7CgogICAgICBmb3IgKHZhciBpID0gMDsgaSA8IG1heERjQ291bnQ7IGkgKz0gMSkgewogICAgICAgIGZvciAodmFyIHIgPSAwOyByIDwgcnNCbG9ja3MubGVuZ3RoOyByICs9IDEpIHsKICAgICAgICAgIGlmIChpIDwgZGNkYXRhW3JdLmxlbmd0aCkgewogICAgICAgICAgICBkYXRhW2luZGV4XSA9IGRjZGF0YVtyXVtpXTsKICAgICAgICAgICAgaW5kZXggKz0gMTsKICAgICAgICAgIH0KICAgICAgICB9CiAgICAgIH0KCiAgICAgIGZvciAodmFyIGkgPSAwOyBpIDwgbWF4RWNDb3VudDsgaSArPSAxKSB7CiAgICAgICAgZm9yICh2YXIgciA9IDA7IHIgPCByc0Jsb2Nrcy5sZW5ndGg7IHIgKz0gMSkgewogICAgICAgICAgaWYgKGkgPCBlY2RhdGFbcl0ubGVuZ3RoKSB7CiAgICAgICAgICAgIGRhdGFbaW5kZXhdID0gZWNkYXRhW3JdW2ldOwogICAgICAgICAgICBpbmRleCArPSAxOwogICAgICAgICAgfQogICAgICAgIH0KICAgICAgfQoKICAgICAgcmV0dXJuIGRhdGE7CiAgICB9OwoKICAgIHZhciBjcmVhdGVEYXRhID0gZnVuY3Rpb24odHlwZU51bWJlciwgZXJyb3JDb3JyZWN0aW9uTGV2ZWwsIGRhdGFMaXN0KSB7CgogICAgICB2YXIgcnNCbG9ja3MgPSBRUlJTQmxvY2suZ2V0UlNCbG9ja3ModHlwZU51bWJlciwgZXJyb3JDb3JyZWN0aW9uTGV2ZWwpOwoKICAgICAgdmFyIGJ1ZmZlciA9IHFyQml0QnVmZmVyKCk7CgogICAgICBmb3IgKHZhciBpID0gMDsgaSA8IGRhdGFMaXN0Lmxlbmd0aDsgaSArPSAxKSB7CiAgICAgICAgdmFyIGRhdGEgPSBkYXRhTGlzdFtpXTsKICAgICAgICBidWZmZXIucHV0KGRhdGEuZ2V0TW9kZSgpLCA0KTsKICAgICAgICBidWZmZXIucHV0KGRhdGEuZ2V0TGVuZ3RoKCksIFFSVXRpbC5nZXRMZW5ndGhJbkJpdHMoZGF0YS5nZXRNb2RlKCksIHR5cGVOdW1iZXIpICk7CiAgICAgICAgZGF0YS53cml0ZShidWZmZXIpOwogICAgICB9CgogICAgICAvLyBjYWxjIG51bSBtYXggZGF0YS4KICAgICAgdmFyIHRvdGFsRGF0YUNvdW50ID0gMDsKICAgICAgZm9yICh2YXIgaSA9IDA7IGkgPCByc0Jsb2Nrcy5sZW5ndGg7IGkgKz0gMSkgewogICAgICAgIHRvdGFsRGF0YUNvdW50ICs9IHJzQmxvY2tzW2ldLmRhdGFDb3VudDsKICAgICAgfQoKICAgICAgaWYgKGJ1ZmZlci5nZXRMZW5ndGhJbkJpdHMoKSA+IHRvdGFsRGF0YUNvdW50ICogOCkgewogICAgICAgIHRocm93ICdjb2RlIGxlbmd0aCBvdmVyZmxvdy4gKCcKICAgICAgICAgICsgYnVmZmVyLmdldExlbmd0aEluQml0cygpCiAgICAgICAgICArICc+JwogICAgICAgICAgKyB0b3RhbERhdGFDb3VudCAqIDgKICAgICAgICAgICsgJyknOwogICAgICB9CgogICAgICAvLyBlbmQgY29kZQogICAgICBpZiAoYnVmZmVyLmdldExlbmd0aEluQml0cygpICsgNCA8PSB0b3RhbERhdGFDb3VudCAqIDgpIHsKICAgICAgICBidWZmZXIucHV0KDAsIDQpOwogICAgICB9CgogICAgICAvLyBwYWRkaW5nCiAgICAgIHdoaWxlIChidWZmZXIuZ2V0TGVuZ3RoSW5CaXRzKCkgJSA4ICE9IDApIHsKICAgICAgICBidWZmZXIucHV0Qml0KGZhbHNlKTsKICAgICAgfQoKICAgICAgLy8gcGFkZGluZwogICAgICB3aGlsZSAodHJ1ZSkgewoKICAgICAgICBpZiAoYnVmZmVyLmdldExlbmd0aEluQml0cygpID49IHRvdGFsRGF0YUNvdW50ICogOCkgewogICAgICAgICAgYnJlYWs7CiAgICAgICAgfQogICAgICAgIGJ1ZmZlci5wdXQoUEFEMCwgOCk7CgogICAgICAgIGlmIChidWZmZXIuZ2V0TGVuZ3RoSW5CaXRzKCkgPj0gdG90YWxEYXRhQ291bnQgKiA4KSB7CiAgICAgICAgICBicmVhazsKICAgICAgICB9CiAgICAgICAgYnVmZmVyLnB1dChQQUQxLCA4KTsKICAgICAgfQoKICAgICAgcmV0dXJuIGNyZWF0ZUJ5dGVzKGJ1ZmZlciwgcnNCbG9ja3MpOwogICAgfTsKCiAgICBfdGhpcy5hZGREYXRhID0gZnVuY3Rpb24oZGF0YSwgbW9kZSkgewoKICAgICAgbW9kZSA9IG1vZGUgfHwgJ0J5dGUnOwoKICAgICAgdmFyIG5ld0RhdGEgPSBudWxsOwoKICAgICAgc3dpdGNoKG1vZGUpIHsKICAgICAgY2FzZSAnTnVtZXJpYycgOgogICAgICAgIG5ld0RhdGEgPSBxck51bWJlcihkYXRhKTsKICAgICAgICBicmVhazsKICAgICAgY2FzZSAnQWxwaGFudW1lcmljJyA6CiAgICAgICAgbmV3RGF0YSA9IHFyQWxwaGFOdW0oZGF0YSk7CiAgICAgICAgYnJlYWs7CiAgICAgIGNhc2UgJ0J5dGUnIDoKICAgICAgICBuZXdEYXRhID0gcXI4Qml0Qnl0ZShkYXRhKTsKICAgICAgICBicmVhazsKICAgICAgY2FzZSAnS2FuamknIDoKICAgICAgICBuZXdEYXRhID0gcXJLYW5qaShkYXRhKTsKICAgICAgICBicmVhazsKICAgICAgZGVmYXVsdCA6CiAgICAgICAgdGhyb3cgJ21vZGU6JyArIG1vZGU7CiAgICAgIH0KCiAgICAgIF9kYXRhTGlzdC5wdXNoKG5ld0RhdGEpOwogICAgICBfZGF0YUNhY2hlID0gbnVsbDsKICAgIH07CgogICAgX3RoaXMuaXNEYXJrID0gZnVuY3Rpb24ocm93LCBjb2wpIHsKICAgICAgaWYgKHJvdyA8IDAgfHwgX21vZHVsZUNvdW50IDw9IHJvdyB8fCBjb2wgPCAwIHx8IF9tb2R1bGVDb3VudCA8PSBjb2wpIHsKICAgICAgICB0aHJvdyByb3cgKyAnLCcgKyBjb2w7CiAgICAgIH0KICAgICAgcmV0dXJuIF9tb2R1bGVzW3Jvd11bY29sXTsKICAgIH07CgogICAgX3RoaXMuZ2V0TW9kdWxlQ291bnQgPSBmdW5jdGlvbigpIHsKICAgICAgcmV0dXJuIF9tb2R1bGVDb3VudDsKICAgIH07CgogICAgX3RoaXMubWFrZSA9IGZ1bmN0aW9uKCkgewogICAgICBpZiAoX3R5cGVOdW1iZXIgPCAxKSB7CiAgICAgICAgdmFyIHR5cGVOdW1iZXIgPSAxOwoKICAgICAgICBmb3IgKDsgdHlwZU51bWJlciA8IDQwOyB0eXBlTnVtYmVyKyspIHsKICAgICAgICAgIHZhciByc0Jsb2NrcyA9IFFSUlNCbG9jay5nZXRSU0Jsb2Nrcyh0eXBlTnVtYmVyLCBfZXJyb3JDb3JyZWN0aW9uTGV2ZWwpOwogICAgICAgICAgdmFyIGJ1ZmZlciA9IHFyQml0QnVmZmVyKCk7CgogICAgICAgICAgZm9yICh2YXIgaSA9IDA7IGkgPCBfZGF0YUxpc3QubGVuZ3RoOyBpKyspIHsKICAgICAgICAgICAgdmFyIGRhdGEgPSBfZGF0YUxpc3RbaV07CiAgICAgICAgICAgIGJ1ZmZlci5wdXQoZGF0YS5nZXRNb2RlKCksIDQpOwogICAgICAgICAgICBidWZmZXIucHV0KGRhdGEuZ2V0TGVuZ3RoKCksIFFSVXRpbC5nZXRMZW5ndGhJbkJpdHMoZGF0YS5nZXRNb2RlKCksIHR5cGVOdW1iZXIpICk7CiAgICAgICAgICAgIGRhdGEud3JpdGUoYnVmZmVyKTsKICAgICAgICAgIH0KCiAgICAgICAgICB2YXIgdG90YWxEYXRhQ291bnQgPSAwOwogICAgICAgICAgZm9yICh2YXIgaSA9IDA7IGkgPCByc0Jsb2Nrcy5sZW5ndGg7IGkrKykgewogICAgICAgICAgICB0b3RhbERhdGFDb3VudCArPSByc0Jsb2Nrc1tpXS5kYXRhQ291bnQ7CiAgICAgICAgICB9CgogICAgICAgICAgaWYgKGJ1ZmZlci5nZXRMZW5ndGhJbkJpdHMoKSA8PSB0b3RhbERhdGFDb3VudCAqIDgpIHsKICAgICAgICAgICAgYnJlYWs7CiAgICAgICAgICB9CiAgICAgICAgfQoKICAgICAgICBfdHlwZU51bWJlciA9IHR5cGVOdW1iZXI7CiAgICAgIH0KCiAgICAgIG1ha2VJbXBsKGZhbHNlLCBnZXRCZXN0TWFza1BhdHRlcm4oKSApOwogICAgfTsKCiAgICBfdGhpcy5jcmVhdGVUYWJsZVRhZyA9IGZ1bmN0aW9uKGNlbGxTaXplLCBtYXJnaW4pIHsKCiAgICAgIGNlbGxTaXplID0gY2VsbFNpemUgfHwgMjsKICAgICAgbWFyZ2luID0gKHR5cGVvZiBtYXJnaW4gPT0gJ3VuZGVmaW5lZCcpPyBjZWxsU2l6ZSAqIDQgOiBtYXJnaW47CgogICAgICB2YXIgcXJIdG1sID0gJyc7CgogICAgICBxckh0bWwgKz0gJzx0YWJsZSBzdHlsZT0iJzsKICAgICAgcXJIdG1sICs9ICcgYm9yZGVyLXdpZHRoOiAwcHg7IGJvcmRlci1zdHlsZTogbm9uZTsnOwogICAgICBxckh0bWwgKz0gJyBib3JkZXItY29sbGFwc2U6IGNvbGxhcHNlOyc7CiAgICAgIHFySHRtbCArPSAnIHBhZGRpbmc6IDBweDsgbWFyZ2luOiAnICsgbWFyZ2luICsgJ3B4Oyc7CiAgICAgIHFySHRtbCArPSAnIj4nOwogICAgICBxckh0bWwgKz0gJzx0Ym9keT4nOwoKICAgICAgZm9yICh2YXIgciA9IDA7IHIgPCBfdGhpcy5nZXRNb2R1bGVDb3VudCgpOyByICs9IDEpIHsKCiAgICAgICAgcXJIdG1sICs9ICc8dHI+JzsKCiAgICAgICAgZm9yICh2YXIgYyA9IDA7IGMgPCBfdGhpcy5nZXRNb2R1bGVDb3VudCgpOyBjICs9IDEpIHsKICAgICAgICAgIHFySHRtbCArPSAnPHRkIHN0eWxlPSInOwogICAgICAgICAgcXJIdG1sICs9ICcgYm9yZGVyLXdpZHRoOiAwcHg7IGJvcmRlci1zdHlsZTogbm9uZTsnOwogICAgICAgICAgcXJIdG1sICs9ICcgYm9yZGVyLWNvbGxhcHNlOiBjb2xsYXBzZTsnOwogICAgICAgICAgcXJIdG1sICs9ICcgcGFkZGluZzogMHB4OyBtYXJnaW46IDBweDsnOwogICAgICAgICAgcXJIdG1sICs9ICcgd2lkdGg6ICcgKyBjZWxsU2l6ZSArICdweDsnOwogICAgICAgICAgcXJIdG1sICs9ICcgaGVpZ2h0OiAnICsgY2VsbFNpemUgKyAncHg7JzsKICAgICAgICAgIHFySHRtbCArPSAnIGJhY2tncm91bmQtY29sb3I6ICc7CiAgICAgICAgICBxckh0bWwgKz0gX3RoaXMuaXNEYXJrKHIsIGMpPyAnIzAwMDAwMCcgOiAnI2ZmZmZmZic7CiAgICAgICAgICBxckh0bWwgKz0gJzsnOwogICAgICAgICAgcXJIdG1sICs9ICciLz4nOwogICAgICAgIH0KCiAgICAgICAgcXJIdG1sICs9ICc8L3RyPic7CiAgICAgIH0KCiAgICAgIHFySHRtbCArPSAnPC90Ym9keT4nOwogICAgICBxckh0bWwgKz0gJzwvdGFibGU+JzsKCiAgICAgIHJldHVybiBxckh0bWw7CiAgICB9OwoKICAgIF90aGlzLmNyZWF0ZVN2Z1RhZyA9IGZ1bmN0aW9uKGNlbGxTaXplLCBtYXJnaW4sIGFsdCwgdGl0bGUpIHsKCiAgICAgIHZhciBvcHRzID0ge307CiAgICAgIGlmICh0eXBlb2YgYXJndW1lbnRzWzBdID09ICdvYmplY3QnKSB7CiAgICAgICAgLy8gQ2FsbGVkIGJ5IG9wdGlvbnMuCiAgICAgICAgb3B0cyA9IGFyZ3VtZW50c1swXTsKICAgICAgICAvLyBvdmVyd3JpdGUgY2VsbFNpemUgYW5kIG1hcmdpbi4KICAgICAgICBjZWxsU2l6ZSA9IG9wdHMuY2VsbFNpemU7CiAgICAgICAgbWFyZ2luID0gb3B0cy5tYXJnaW47CiAgICAgICAgYWx0ID0gb3B0cy5hbHQ7CiAgICAgICAgdGl0bGUgPSBvcHRzLnRpdGxlOwogICAgICB9CgogICAgICBjZWxsU2l6ZSA9IGNlbGxTaXplIHx8IDI7CiAgICAgIG1hcmdpbiA9ICh0eXBlb2YgbWFyZ2luID09ICd1bmRlZmluZWQnKT8gY2VsbFNpemUgKiA0IDogbWFyZ2luOwoKICAgICAgLy8gQ29tcG9zZSBhbHQgcHJvcGVydHkgc3Vycm9nYXRlCiAgICAgIGFsdCA9ICh0eXBlb2YgYWx0ID09PSAnc3RyaW5nJykgPyB7dGV4dDogYWx0fSA6IGFsdCB8fCB7fTsKICAgICAgYWx0LnRleHQgPSBhbHQudGV4dCB8fCBudWxsOwogICAgICBhbHQuaWQgPSAoYWx0LnRleHQpID8gYWx0LmlkIHx8ICdxcmNvZGUtZGVzY3JpcHRpb24nIDogbnVsbDsKCiAgICAgIC8vIENvbXBvc2UgdGl0bGUgcHJvcGVydHkgc3Vycm9nYXRlCiAgICAgIHRpdGxlID0gKHR5cGVvZiB0aXRsZSA9PT0gJ3N0cmluZycpID8ge3RleHQ6IHRpdGxlfSA6IHRpdGxlIHx8IHt9OwogICAgICB0aXRsZS50ZXh0ID0gdGl0bGUudGV4dCB8fCBudWxsOwogICAgICB0aXRsZS5pZCA9ICh0aXRsZS50ZXh0KSA/IHRpdGxlLmlkIHx8ICdxcmNvZGUtdGl0bGUnIDogbnVsbDsKCiAgICAgIHZhciBzaXplID0gX3RoaXMuZ2V0TW9kdWxlQ291bnQoKSAqIGNlbGxTaXplICsgbWFyZ2luICogMjsKICAgICAgdmFyIGMsIG1jLCByLCBtciwgcXJTdmc9JycsIHJlY3Q7CgogICAgICByZWN0ID0gJ2wnICsgY2VsbFNpemUgKyAnLDAgMCwnICsgY2VsbFNpemUgKwogICAgICAgICcgLScgKyBjZWxsU2l6ZSArICcsMCAwLC0nICsgY2VsbFNpemUgKyAneiAnOwoKICAgICAgcXJTdmcgKz0gJzxzdmcgdmVyc2lvbj0iMS4xIiB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciJzsKICAgICAgcXJTdmcgKz0gIW9wdHMuc2NhbGFibGUgPyAnIHdpZHRoPSInICsgc2l6ZSArICdweCIgaGVpZ2h0PSInICsgc2l6ZSArICdweCInIDogJyc7CiAgICAgIHFyU3ZnICs9ICcgdmlld0JveD0iMCAwICcgKyBzaXplICsgJyAnICsgc2l6ZSArICciICc7CiAgICAgIHFyU3ZnICs9ICcgcHJlc2VydmVBc3BlY3RSYXRpbz0ieE1pbllNaW4gbWVldCInOwogICAgICBxclN2ZyArPSAodGl0bGUudGV4dCB8fCBhbHQudGV4dCkgPyAnIHJvbGU9ImltZyIgYXJpYS1sYWJlbGxlZGJ5PSInICsKICAgICAgICAgIGVzY2FwZVhtbChbdGl0bGUuaWQsIGFsdC5pZF0uam9pbignICcpLnRyaW0oKSApICsgJyInIDogJyc7CiAgICAgIHFyU3ZnICs9ICc+JzsKICAgICAgcXJTdmcgKz0gKHRpdGxlLnRleHQpID8gJzx0aXRsZSBpZD0iJyArIGVzY2FwZVhtbCh0aXRsZS5pZCkgKyAnIj4nICsKICAgICAgICAgIGVzY2FwZVhtbCh0aXRsZS50ZXh0KSArICc8L3RpdGxlPicgOiAnJzsKICAgICAgcXJTdmcgKz0gKGFsdC50ZXh0KSA/ICc8ZGVzY3JpcHRpb24gaWQ9IicgKyBlc2NhcGVYbWwoYWx0LmlkKSArICciPicgKwogICAgICAgICAgZXNjYXBlWG1sKGFsdC50ZXh0KSArICc8L2Rlc2NyaXB0aW9uPicgOiAnJzsKICAgICAgcXJTdmcgKz0gJzxyZWN0IHdpZHRoPSIxMDAlIiBoZWlnaHQ9IjEwMCUiIGZpbGw9IndoaXRlIiBjeD0iMCIgY3k9IjAiLz4nOwogICAgICBxclN2ZyArPSAnPHBhdGggZD0iJzsKCiAgICAgIGZvciAociA9IDA7IHIgPCBfdGhpcy5nZXRNb2R1bGVDb3VudCgpOyByICs9IDEpIHsKICAgICAgICBtciA9IHIgKiBjZWxsU2l6ZSArIG1hcmdpbjsKICAgICAgICBmb3IgKGMgPSAwOyBjIDwgX3RoaXMuZ2V0TW9kdWxlQ291bnQoKTsgYyArPSAxKSB7CiAgICAgICAgICBpZiAoX3RoaXMuaXNEYXJrKHIsIGMpICkgewogICAgICAgICAgICBtYyA9IGMqY2VsbFNpemUrbWFyZ2luOwogICAgICAgICAgICBxclN2ZyArPSAnTScgKyBtYyArICcsJyArIG1yICsgcmVjdDsKICAgICAgICAgIH0KICAgICAgICB9CiAgICAgIH0KCiAgICAgIHFyU3ZnICs9ICciIHN0cm9rZT0idHJhbnNwYXJlbnQiIGZpbGw9ImJsYWNrIi8+JzsKICAgICAgcXJTdmcgKz0gJzwvc3ZnPic7CgogICAgICByZXR1cm4gcXJTdmc7CiAgICB9OwoKICAgIF90aGlzLmNyZWF0ZURhdGFVUkwgPSBmdW5jdGlvbihjZWxsU2l6ZSwgbWFyZ2luKSB7CgogICAgICBjZWxsU2l6ZSA9IGNlbGxTaXplIHx8IDI7CiAgICAgIG1hcmdpbiA9ICh0eXBlb2YgbWFyZ2luID09ICd1bmRlZmluZWQnKT8gY2VsbFNpemUgKiA0IDogbWFyZ2luOwoKICAgICAgdmFyIHNpemUgPSBfdGhpcy5nZXRNb2R1bGVDb3VudCgpICogY2VsbFNpemUgKyBtYXJnaW4gKiAyOwogICAgICB2YXIgbWluID0gbWFyZ2luOwogICAgICB2YXIgbWF4ID0gc2l6ZSAtIG1hcmdpbjsKCiAgICAgIHJldHVybiBjcmVhdGVEYXRhVVJMKHNpemUsIHNpemUsIGZ1bmN0aW9uKHgsIHkpIHsKICAgICAgICBpZiAobWluIDw9IHggJiYgeCA8IG1heCAmJiBtaW4gPD0geSAmJiB5IDwgbWF4KSB7CiAgICAgICAgICB2YXIgYyA9IE1hdGguZmxvb3IoICh4IC0gbWluKSAvIGNlbGxTaXplKTsKICAgICAgICAgIHZhciByID0gTWF0aC5mbG9vciggKHkgLSBtaW4pIC8gY2VsbFNpemUpOwogICAgICAgICAgcmV0dXJuIF90aGlzLmlzRGFyayhyLCBjKT8gMCA6IDE7CiAgICAgICAgfSBlbHNlIHsKICAgICAgICAgIHJldHVybiAxOwogICAgICAgIH0KICAgICAgfSApOwogICAgfTsKCiAgICBfdGhpcy5jcmVhdGVJbWdUYWcgPSBmdW5jdGlvbihjZWxsU2l6ZSwgbWFyZ2luLCBhbHQpIHsKCiAgICAgIGNlbGxTaXplID0gY2VsbFNpemUgfHwgMjsKICAgICAgbWFyZ2luID0gKHR5cGVvZiBtYXJnaW4gPT0gJ3VuZGVmaW5lZCcpPyBjZWxsU2l6ZSAqIDQgOiBtYXJnaW47CgogICAgICB2YXIgc2l6ZSA9IF90aGlzLmdldE1vZHVsZUNvdW50KCkgKiBjZWxsU2l6ZSArIG1hcmdpbiAqIDI7CgogICAgICB2YXIgaW1nID0gJyc7CiAgICAgIGltZyArPSAnPGltZyc7CiAgICAgIGltZyArPSAnXHUwMDIwc3JjPSInOwogICAgICBpbWcgKz0gX3RoaXMuY3JlYXRlRGF0YVVSTChjZWxsU2l6ZSwgbWFyZ2luKTsKICAgICAgaW1nICs9ICciJzsKICAgICAgaW1nICs9ICdcdTAwMjB3aWR0aD0iJzsKICAgICAgaW1nICs9IHNpemU7CiAgICAgIGltZyArPSAnIic7CiAgICAgIGltZyArPSAnXHUwMDIwaGVpZ2h0PSInOwogICAgICBpbWcgKz0gc2l6ZTsKICAgICAgaW1nICs9ICciJzsKICAgICAgaWYgKGFsdCkgewogICAgICAgIGltZyArPSAnXHUwMDIwYWx0PSInOwogICAgICAgIGltZyArPSBlc2NhcGVYbWwoYWx0KTsKICAgICAgICBpbWcgKz0gJyInOwogICAgICB9CiAgICAgIGltZyArPSAnLz4nOwoKICAgICAgcmV0dXJuIGltZzsKICAgIH07CgogICAgdmFyIGVzY2FwZVhtbCA9IGZ1bmN0aW9uKHMpIHsKICAgICAgdmFyIGVzY2FwZWQgPSAnJzsKICAgICAgZm9yICh2YXIgaSA9IDA7IGkgPCBzLmxlbmd0aDsgaSArPSAxKSB7CiAgICAgICAgdmFyIGMgPSBzLmNoYXJBdChpKTsKICAgICAgICBzd2l0Y2goYykgewogICAgICAgIGNhc2UgJzwnOiBlc2NhcGVkICs9ICcmbHQ7JzsgYnJlYWs7CiAgICAgICAgY2FzZSAnPic6IGVzY2FwZWQgKz0gJyZndDsnOyBicmVhazsKICAgICAgICBjYXNlICcmJzogZXNjYXBlZCArPSAnJmFtcDsnOyBicmVhazsKICAgICAgICBjYXNlICciJzogZXNjYXBlZCArPSAnJnF1b3Q7JzsgYnJlYWs7CiAgICAgICAgZGVmYXVsdCA6IGVzY2FwZWQgKz0gYzsgYnJlYWs7CiAgICAgICAgfQogICAgICB9CiAgICAgIHJldHVybiBlc2NhcGVkOwogICAgfTsKCiAgICB2YXIgX2NyZWF0ZUhhbGZBU0NJSSA9IGZ1bmN0aW9uKG1hcmdpbikgewogICAgICB2YXIgY2VsbFNpemUgPSAxOwogICAgICBtYXJnaW4gPSAodHlwZW9mIG1hcmdpbiA9PSAndW5kZWZpbmVkJyk/IGNlbGxTaXplICogMiA6IG1hcmdpbjsKCiAgICAgIHZhciBzaXplID0gX3RoaXMuZ2V0TW9kdWxlQ291bnQoKSAqIGNlbGxTaXplICsgbWFyZ2luICogMjsKICAgICAgdmFyIG1pbiA9IG1hcmdpbjsKICAgICAgdmFyIG1heCA9IHNpemUgLSBtYXJnaW47CgogICAgICB2YXIgeSwgeCwgcjEsIHIyLCBwOwoKICAgICAgdmFyIGJsb2NrcyA9IHsKICAgICAgICAn4paI4paIJzogJ+KWiCcsCiAgICAgICAgJ+KWiCAnOiAn4paAJywKICAgICAgICAnIOKWiCc6ICfiloQnLAogICAgICAgICcgICc6ICcgJwogICAgICB9OwoKICAgICAgdmFyIGJsb2Nrc0xhc3RMaW5lTm9NYXJnaW4gPSB7CiAgICAgICAgJ+KWiOKWiCc6ICfiloAnLAogICAgICAgICfiloggJzogJ+KWgCcsCiAgICAgICAgJyDilognOiAnICcsCiAgICAgICAgJyAgJzogJyAnCiAgICAgIH07CgogICAgICB2YXIgYXNjaWkgPSAnJzsKICAgICAgZm9yICh5ID0gMDsgeSA8IHNpemU7IHkgKz0gMikgewogICAgICAgIHIxID0gTWF0aC5mbG9vcigoeSAtIG1pbikgLyBjZWxsU2l6ZSk7CiAgICAgICAgcjIgPSBNYXRoLmZsb29yKCh5ICsgMSAtIG1pbikgLyBjZWxsU2l6ZSk7CiAgICAgICAgZm9yICh4ID0gMDsgeCA8IHNpemU7IHggKz0gMSkgewogICAgICAgICAgcCA9ICfilognOwoKICAgICAgICAgIGlmIChtaW4gPD0geCAmJiB4IDwgbWF4ICYmIG1pbiA8PSB5ICYmIHkgPCBtYXggJiYgX3RoaXMuaXNEYXJrKHIxLCBNYXRoLmZsb29yKCh4IC0gbWluKSAvIGNlbGxTaXplKSkpIHsKICAgICAgICAgICAgcCA9ICcgJzsKICAgICAgICAgIH0KCiAgICAgICAgICBpZiAobWluIDw9IHggJiYgeCA8IG1heCAmJiBtaW4gPD0geSsxICYmIHkrMSA8IG1heCAmJiBfdGhpcy5pc0RhcmsocjIsIE1hdGguZmxvb3IoKHggLSBtaW4pIC8gY2VsbFNpemUpKSkgewogICAgICAgICAgICBwICs9ICcgJzsKICAgICAgICAgIH0KICAgICAgICAgIGVsc2UgewogICAgICAgICAgICBwICs9ICfilognOwogICAgICAgICAgfQoKICAgICAgICAgIC8vIE91dHB1dCAyIGNoYXJhY3RlcnMgcGVyIHBpeGVsLCB0byBjcmVhdGUgZnVsbCBzcXVhcmUuIDEgY2hhcmFjdGVyIHBlciBwaXhlbHMgZ2l2ZXMgb25seSBoYWxmIHdpZHRoIG9mIHNxdWFyZS4KICAgICAgICAgIGFzY2lpICs9IChtYXJnaW4gPCAxICYmIHkrMSA+PSBtYXgpID8gYmxvY2tzTGFzdExpbmVOb01hcmdpbltwXSA6IGJsb2Nrc1twXTsKICAgICAgICB9CgogICAgICAgIGFzY2lpICs9ICdcbic7CiAgICAgIH0KCiAgICAgIGlmIChzaXplICUgMiAmJiBtYXJnaW4gPiAwKSB7CiAgICAgICAgcmV0dXJuIGFzY2lpLnN1YnN0cmluZygwLCBhc2NpaS5sZW5ndGggLSBzaXplIC0gMSkgKyBBcnJheShzaXplKzEpLmpvaW4oJ+KWgCcpOwogICAgICB9CgogICAgICByZXR1cm4gYXNjaWkuc3Vic3RyaW5nKDAsIGFzY2lpLmxlbmd0aC0xKTsKICAgIH07CgogICAgX3RoaXMuY3JlYXRlQVNDSUkgPSBmdW5jdGlvbihjZWxsU2l6ZSwgbWFyZ2luKSB7CiAgICAgIGNlbGxTaXplID0gY2VsbFNpemUgfHwgMTsKCiAgICAgIGlmIChjZWxsU2l6ZSA8IDIpIHsKICAgICAgICByZXR1cm4gX2NyZWF0ZUhhbGZBU0NJSShtYXJnaW4pOwogICAgICB9CgogICAgICBjZWxsU2l6ZSAtPSAxOwogICAgICBtYXJnaW4gPSAodHlwZW9mIG1hcmdpbiA9PSAndW5kZWZpbmVkJyk/IGNlbGxTaXplICogMiA6IG1hcmdpbjsKCiAgICAgIHZhciBzaXplID0gX3RoaXMuZ2V0TW9kdWxlQ291bnQoKSAqIGNlbGxTaXplICsgbWFyZ2luICogMjsKICAgICAgdmFyIG1pbiA9IG1hcmdpbjsKICAgICAgdmFyIG1heCA9IHNpemUgLSBtYXJnaW47CgogICAgICB2YXIgeSwgeCwgciwgcDsKCiAgICAgIHZhciB3aGl0ZSA9IEFycmF5KGNlbGxTaXplKzEpLmpvaW4oJ+KWiOKWiCcpOwogICAgICB2YXIgYmxhY2sgPSBBcnJheShjZWxsU2l6ZSsxKS5qb2luKCcgICcpOwoKICAgICAgdmFyIGFzY2lpID0gJyc7CiAgICAgIHZhciBsaW5lID0gJyc7CiAgICAgIGZvciAoeSA9IDA7IHkgPCBzaXplOyB5ICs9IDEpIHsKICAgICAgICByID0gTWF0aC5mbG9vciggKHkgLSBtaW4pIC8gY2VsbFNpemUpOwogICAgICAgIGxpbmUgPSAnJzsKICAgICAgICBmb3IgKHggPSAwOyB4IDwgc2l6ZTsgeCArPSAxKSB7CiAgICAgICAgICBwID0gMTsKCiAgICAgICAgICBpZiAobWluIDw9IHggJiYgeCA8IG1heCAmJiBtaW4gPD0geSAmJiB5IDwgbWF4ICYmIF90aGlzLmlzRGFyayhyLCBNYXRoLmZsb29yKCh4IC0gbWluKSAvIGNlbGxTaXplKSkpIHsKICAgICAgICAgICAgcCA9IDA7CiAgICAgICAgICB9CgogICAgICAgICAgLy8gT3V0cHV0IDIgY2hhcmFjdGVycyBwZXIgcGl4ZWwsIHRvIGNyZWF0ZSBmdWxsIHNxdWFyZS4gMSBjaGFyYWN0ZXIgcGVyIHBpeGVscyBnaXZlcyBvbmx5IGhhbGYgd2lkdGggb2Ygc3F1YXJlLgogICAgICAgICAgbGluZSArPSBwID8gd2hpdGUgOiBibGFjazsKICAgICAgICB9CgogICAgICAgIGZvciAociA9IDA7IHIgPCBjZWxsU2l6ZTsgciArPSAxKSB7CiAgICAgICAgICBhc2NpaSArPSBsaW5lICsgJ1xuJzsKICAgICAgICB9CiAgICAgIH0KCiAgICAgIHJldHVybiBhc2NpaS5zdWJzdHJpbmcoMCwgYXNjaWkubGVuZ3RoLTEpOwogICAgfTsKCiAgICBfdGhpcy5yZW5kZXJUbzJkQ29udGV4dCA9IGZ1bmN0aW9uKGNvbnRleHQsIGNlbGxTaXplKSB7CiAgICAgIGNlbGxTaXplID0gY2VsbFNpemUgfHwgMjsKICAgICAgdmFyIGxlbmd0aCA9IF90aGlzLmdldE1vZHVsZUNvdW50KCk7CiAgICAgIGZvciAodmFyIHJvdyA9IDA7IHJvdyA8IGxlbmd0aDsgcm93KyspIHsKICAgICAgICBmb3IgKHZhciBjb2wgPSAwOyBjb2wgPCBsZW5ndGg7IGNvbCsrKSB7CiAgICAgICAgICBjb250ZXh0LmZpbGxTdHlsZSA9IF90aGlzLmlzRGFyayhyb3csIGNvbCkgPyAnYmxhY2snIDogJ3doaXRlJzsKICAgICAgICAgIGNvbnRleHQuZmlsbFJlY3Qocm93ICogY2VsbFNpemUsIGNvbCAqIGNlbGxTaXplLCBjZWxsU2l6ZSwgY2VsbFNpemUpOwogICAgICAgIH0KICAgICAgfQogICAgfQoKICAgIHJldHVybiBfdGhpczsKICB9OwoKICAvLy0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLQogIC8vIHFyY29kZS5zdHJpbmdUb0J5dGVzCiAgLy8tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0KCiAgcXJjb2RlLnN0cmluZ1RvQnl0ZXNGdW5jcyA9IHsKICAgICdkZWZhdWx0JyA6IGZ1bmN0aW9uKHMpIHsKICAgICAgdmFyIGJ5dGVzID0gW107CiAgICAgIGZvciAodmFyIGkgPSAwOyBpIDwgcy5sZW5ndGg7IGkgKz0gMSkgewogICAgICAgIHZhciBjID0gcy5jaGFyQ29kZUF0KGkpOwogICAgICAgIGJ5dGVzLnB1c2goYyAmIDB4ZmYpOwogICAgICB9CiAgICAgIHJldHVybiBieXRlczsKICAgIH0KICB9OwoKICBxcmNvZGUuc3RyaW5nVG9CeXRlcyA9IHFyY29kZS5zdHJpbmdUb0J5dGVzRnVuY3NbJ2RlZmF1bHQnXTsKCiAgLy8tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0KICAvLyBxcmNvZGUuY3JlYXRlU3RyaW5nVG9CeXRlcwogIC8vLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tCgogIC8qKgogICAqIEBwYXJhbSB1bmljb2RlRGF0YSBiYXNlNjQgc3RyaW5nIG9mIGJ5dGUgYXJyYXkuCiAgICogWzE2Yml0IFVuaWNvZGVdLFsxNmJpdCBCeXRlc10sIC4uLgogICAqIEBwYXJhbSBudW1DaGFycwogICAqLwogIHFyY29kZS5jcmVhdGVTdHJpbmdUb0J5dGVzID0gZnVuY3Rpb24odW5pY29kZURhdGEsIG51bUNoYXJzKSB7CgogICAgLy8gY3JlYXRlIGNvbnZlcnNpb24gbWFwLgoKICAgIHZhciB1bmljb2RlTWFwID0gZnVuY3Rpb24oKSB7CgogICAgICB2YXIgYmluID0gYmFzZTY0RGVjb2RlSW5wdXRTdHJlYW0odW5pY29kZURhdGEpOwogICAgICB2YXIgcmVhZCA9IGZ1bmN0aW9uKCkgewogICAgICAgIHZhciBiID0gYmluLnJlYWQoKTsKICAgICAgICBpZiAoYiA9PSAtMSkgdGhyb3cgJ2VvZic7CiAgICAgICAgcmV0dXJuIGI7CiAgICAgIH07CgogICAgICB2YXIgY291bnQgPSAwOwogICAgICB2YXIgdW5pY29kZU1hcCA9IHt9OwogICAgICB3aGlsZSAodHJ1ZSkgewogICAgICAgIHZhciBiMCA9IGJpbi5yZWFkKCk7CiAgICAgICAgaWYgKGIwID09IC0xKSBicmVhazsKICAgICAgICB2YXIgYjEgPSByZWFkKCk7CiAgICAgICAgdmFyIGIyID0gcmVhZCgpOwogICAgICAgIHZhciBiMyA9IHJlYWQoKTsKICAgICAgICB2YXIgayA9IFN0cmluZy5mcm9tQ2hhckNvZGUoIChiMCA8PCA4KSB8IGIxKTsKICAgICAgICB2YXIgdiA9IChiMiA8PCA4KSB8IGIzOwogICAgICAgIHVuaWNvZGVNYXBba10gPSB2OwogICAgICAgIGNvdW50ICs9IDE7CiAgICAgIH0KICAgICAgaWYgKGNvdW50ICE9IG51bUNoYXJzKSB7CiAgICAgICAgdGhyb3cgY291bnQgKyAnICE9ICcgKyBudW1DaGFyczsKICAgICAgfQoKICAgICAgcmV0dXJuIHVuaWNvZGVNYXA7CiAgICB9KCk7CgogICAgdmFyIHVua25vd25DaGFyID0gJz8nLmNoYXJDb2RlQXQoMCk7CgogICAgcmV0dXJuIGZ1bmN0aW9uKHMpIHsKICAgICAgdmFyIGJ5dGVzID0gW107CiAgICAgIGZvciAodmFyIGkgPSAwOyBpIDwgcy5sZW5ndGg7IGkgKz0gMSkgewogICAgICAgIHZhciBjID0gcy5jaGFyQ29kZUF0KGkpOwogICAgICAgIGlmIChjIDwgMTI4KSB7CiAgICAgICAgICBieXRlcy5wdXNoKGMpOwogICAgICAgIH0gZWxzZSB7CiAgICAgICAgICB2YXIgYiA9IHVuaWNvZGVNYXBbcy5jaGFyQXQoaSldOwogICAgICAgICAgaWYgKHR5cGVvZiBiID09ICdudW1iZXInKSB7CiAgICAgICAgICAgIGlmICggKGIgJiAweGZmKSA9PSBiKSB7CiAgICAgICAgICAgICAgLy8gMWJ5dGUKICAgICAgICAgICAgICBieXRlcy5wdXNoKGIpOwogICAgICAgICAgICB9IGVsc2UgewogICAgICAgICAgICAgIC8vIDJieXRlcwogICAgICAgICAgICAgIGJ5dGVzLnB1c2goYiA+Pj4gOCk7CiAgICAgICAgICAgICAgYnl0ZXMucHVzaChiICYgMHhmZik7CiAgICAgICAgICAgIH0KICAgICAgICAgIH0gZWxzZSB7CiAgICAgICAgICAgIGJ5dGVzLnB1c2godW5rbm93bkNoYXIpOwogICAgICAgICAgfQogICAgICAgIH0KICAgICAgfQogICAgICByZXR1cm4gYnl0ZXM7CiAgICB9OwogIH07CgogIC8vLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tCiAgLy8gUVJNb2RlCiAgLy8tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0KCiAgdmFyIFFSTW9kZSA9IHsKICAgIE1PREVfTlVNQkVSIDogICAgMSA8PCAwLAogICAgTU9ERV9BTFBIQV9OVU0gOiAxIDw8IDEsCiAgICBNT0RFXzhCSVRfQllURSA6IDEgPDwgMiwKICAgIE1PREVfS0FOSkkgOiAgICAgMSA8PCAzCiAgfTsKCiAgLy8tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0KICAvLyBRUkVycm9yQ29ycmVjdGlvbkxldmVsCiAgLy8tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0KCiAgdmFyIFFSRXJyb3JDb3JyZWN0aW9uTGV2ZWwgPSB7CiAgICBMIDogMSwKICAgIE0gOiAwLAogICAgUSA6IDMsCiAgICBIIDogMgogIH07CgogIC8vLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tCiAgLy8gUVJNYXNrUGF0dGVybgogIC8vLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tCgogIHZhciBRUk1hc2tQYXR0ZXJuID0gewogICAgUEFUVEVSTjAwMCA6IDAsCiAgICBQQVRURVJOMDAxIDogMSwKICAgIFBBVFRFUk4wMTAgOiAyLAogICAgUEFUVEVSTjAxMSA6IDMsCiAgICBQQVRURVJOMTAwIDogNCwKICAgIFBBVFRFUk4xMDEgOiA1LAogICAgUEFUVEVSTjExMCA6IDYsCiAgICBQQVRURVJOMTExIDogNwogIH07CgogIC8vLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tCiAgLy8gUVJVdGlsCiAgLy8tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0KCiAgdmFyIFFSVXRpbCA9IGZ1bmN0aW9uKCkgewoKICAgIHZhciBQQVRURVJOX1BPU0lUSU9OX1RBQkxFID0gWwogICAgICBbXSwKICAgICAgWzYsIDE4XSwKICAgICAgWzYsIDIyXSwKICAgICAgWzYsIDI2XSwKICAgICAgWzYsIDMwXSwKICAgICAgWzYsIDM0XSwKICAgICAgWzYsIDIyLCAzOF0sCiAgICAgIFs2LCAyNCwgNDJdLAogICAgICBbNiwgMjYsIDQ2XSwKICAgICAgWzYsIDI4LCA1MF0sCiAgICAgIFs2LCAzMCwgNTRdLAogICAgICBbNiwgMzIsIDU4XSwKICAgICAgWzYsIDM0LCA2Ml0sCiAgICAgIFs2LCAyNiwgNDYsIDY2XSwKICAgICAgWzYsIDI2LCA0OCwgNzBdLAogICAgICBbNiwgMjYsIDUwLCA3NF0sCiAgICAgIFs2LCAzMCwgNTQsIDc4XSwKICAgICAgWzYsIDMwLCA1NiwgODJdLAogICAgICBbNiwgMzAsIDU4LCA4Nl0sCiAgICAgIFs2LCAzNCwgNjIsIDkwXSwKICAgICAgWzYsIDI4LCA1MCwgNzIsIDk0XSwKICAgICAgWzYsIDI2LCA1MCwgNzQsIDk4XSwKICAgICAgWzYsIDMwLCA1NCwgNzgsIDEwMl0sCiAgICAgIFs2LCAyOCwgNTQsIDgwLCAxMDZdLAogICAgICBbNiwgMzIsIDU4LCA4NCwgMTEwXSwKICAgICAgWzYsIDMwLCA1OCwgODYsIDExNF0sCiAgICAgIFs2LCAzNCwgNjIsIDkwLCAxMThdLAogICAgICBbNiwgMjYsIDUwLCA3NCwgOTgsIDEyMl0sCiAgICAgIFs2LCAzMCwgNTQsIDc4LCAxMDIsIDEyNl0sCiAgICAgIFs2LCAyNiwgNTIsIDc4LCAxMDQsIDEzMF0sCiAgICAgIFs2LCAzMCwgNTYsIDgyLCAxMDgsIDEzNF0sCiAgICAgIFs2LCAzNCwgNjAsIDg2LCAxMTIsIDEzOF0sCiAgICAgIFs2LCAzMCwgNTgsIDg2LCAxMTQsIDE0Ml0sCiAgICAgIFs2LCAzNCwgNjIsIDkwLCAxMTgsIDE0Nl0sCiAgICAgIFs2LCAzMCwgNTQsIDc4LCAxMDIsIDEyNiwgMTUwXSwKICAgICAgWzYsIDI0LCA1MCwgNzYsIDEwMiwgMTI4LCAxNTRdLAogICAgICBbNiwgMjgsIDU0LCA4MCwgMTA2LCAxMzIsIDE1OF0sCiAgICAgIFs2LCAzMiwgNTgsIDg0LCAxMTAsIDEzNiwgMTYyXSwKICAgICAgWzYsIDI2LCA1NCwgODIsIDExMCwgMTM4LCAxNjZdLAogICAgICBbNiwgMzAsIDU4LCA4NiwgMTE0LCAxNDIsIDE3MF0KICAgIF07CiAgICB2YXIgRzE1ID0gKDEgPDwgMTApIHwgKDEgPDwgOCkgfCAoMSA8PCA1KSB8ICgxIDw8IDQpIHwgKDEgPDwgMikgfCAoMSA8PCAxKSB8ICgxIDw8IDApOwogICAgdmFyIEcxOCA9ICgxIDw8IDEyKSB8ICgxIDw8IDExKSB8ICgxIDw8IDEwKSB8ICgxIDw8IDkpIHwgKDEgPDwgOCkgfCAoMSA8PCA1KSB8ICgxIDw8IDIpIHwgKDEgPDwgMCk7CiAgICB2YXIgRzE1X01BU0sgPSAoMSA8PCAxNCkgfCAoMSA8PCAxMikgfCAoMSA8PCAxMCkgfCAoMSA8PCA0KSB8ICgxIDw8IDEpOwoKICAgIHZhciBfdGhpcyA9IHt9OwoKICAgIHZhciBnZXRCQ0hEaWdpdCA9IGZ1bmN0aW9uKGRhdGEpIHsKICAgICAgdmFyIGRpZ2l0ID0gMDsKICAgICAgd2hpbGUgKGRhdGEgIT0gMCkgewogICAgICAgIGRpZ2l0ICs9IDE7CiAgICAgICAgZGF0YSA+Pj49IDE7CiAgICAgIH0KICAgICAgcmV0dXJuIGRpZ2l0OwogICAgfTsKCiAgICBfdGhpcy5nZXRCQ0hUeXBlSW5mbyA9IGZ1bmN0aW9uKGRhdGEpIHsKICAgICAgdmFyIGQgPSBkYXRhIDw8IDEwOwogICAgICB3aGlsZSAoZ2V0QkNIRGlnaXQoZCkgLSBnZXRCQ0hEaWdpdChHMTUpID49IDApIHsKICAgICAgICBkIF49IChHMTUgPDwgKGdldEJDSERpZ2l0KGQpIC0gZ2V0QkNIRGlnaXQoRzE1KSApICk7CiAgICAgIH0KICAgICAgcmV0dXJuICggKGRhdGEgPDwgMTApIHwgZCkgXiBHMTVfTUFTSzsKICAgIH07CgogICAgX3RoaXMuZ2V0QkNIVHlwZU51bWJlciA9IGZ1bmN0aW9uKGRhdGEpIHsKICAgICAgdmFyIGQgPSBkYXRhIDw8IDEyOwogICAgICB3aGlsZSAoZ2V0QkNIRGlnaXQoZCkgLSBnZXRCQ0hEaWdpdChHMTgpID49IDApIHsKICAgICAgICBkIF49IChHMTggPDwgKGdldEJDSERpZ2l0KGQpIC0gZ2V0QkNIRGlnaXQoRzE4KSApICk7CiAgICAgIH0KICAgICAgcmV0dXJuIChkYXRhIDw8IDEyKSB8IGQ7CiAgICB9OwoKICAgIF90aGlzLmdldFBhdHRlcm5Qb3NpdGlvbiA9IGZ1bmN0aW9uKHR5cGVOdW1iZXIpIHsKICAgICAgcmV0dXJuIFBBVFRFUk5fUE9TSVRJT05fVEFCTEVbdHlwZU51bWJlciAtIDFdOwogICAgfTsKCiAgICBfdGhpcy5nZXRNYXNrRnVuY3Rpb24gPSBmdW5jdGlvbihtYXNrUGF0dGVybikgewoKICAgICAgc3dpdGNoIChtYXNrUGF0dGVybikgewoKICAgICAgY2FzZSBRUk1hc2tQYXR0ZXJuLlBBVFRFUk4wMDAgOgogICAgICAgIHJldHVybiBmdW5jdGlvbihpLCBqKSB7IHJldHVybiAoaSArIGopICUgMiA9PSAwOyB9OwogICAgICBjYXNlIFFSTWFza1BhdHRlcm4uUEFUVEVSTjAwMSA6CiAgICAgICAgcmV0dXJuIGZ1bmN0aW9uKGksIGopIHsgcmV0dXJuIGkgJSAyID09IDA7IH07CiAgICAgIGNhc2UgUVJNYXNrUGF0dGVybi5QQVRURVJOMDEwIDoKICAgICAgICByZXR1cm4gZnVuY3Rpb24oaSwgaikgeyByZXR1cm4gaiAlIDMgPT0gMDsgfTsKICAgICAgY2FzZSBRUk1hc2tQYXR0ZXJuLlBBVFRFUk4wMTEgOgogICAgICAgIHJldHVybiBmdW5jdGlvbihpLCBqKSB7IHJldHVybiAoaSArIGopICUgMyA9PSAwOyB9OwogICAgICBjYXNlIFFSTWFza1BhdHRlcm4uUEFUVEVSTjEwMCA6CiAgICAgICAgcmV0dXJuIGZ1bmN0aW9uKGksIGopIHsgcmV0dXJuIChNYXRoLmZsb29yKGkgLyAyKSArIE1hdGguZmxvb3IoaiAvIDMpICkgJSAyID09IDA7IH07CiAgICAgIGNhc2UgUVJNYXNrUGF0dGVybi5QQVRURVJOMTAxIDoKICAgICAgICByZXR1cm4gZnVuY3Rpb24oaSwgaikgeyByZXR1cm4gKGkgKiBqKSAlIDIgKyAoaSAqIGopICUgMyA9PSAwOyB9OwogICAgICBjYXNlIFFSTWFza1BhdHRlcm4uUEFUVEVSTjExMCA6CiAgICAgICAgcmV0dXJuIGZ1bmN0aW9uKGksIGopIHsgcmV0dXJuICggKGkgKiBqKSAlIDIgKyAoaSAqIGopICUgMykgJSAyID09IDA7IH07CiAgICAgIGNhc2UgUVJNYXNrUGF0dGVybi5QQVRURVJOMTExIDoKICAgICAgICByZXR1cm4gZnVuY3Rpb24oaSwgaikgeyByZXR1cm4gKCAoaSAqIGopICUgMyArIChpICsgaikgJSAyKSAlIDIgPT0gMDsgfTsKCiAgICAgIGRlZmF1bHQgOgogICAgICAgIHRocm93ICdiYWQgbWFza1BhdHRlcm46JyArIG1hc2tQYXR0ZXJuOwogICAgICB9CiAgICB9OwoKICAgIF90aGlzLmdldEVycm9yQ29ycmVjdFBvbHlub21pYWwgPSBmdW5jdGlvbihlcnJvckNvcnJlY3RMZW5ndGgpIHsKICAgICAgdmFyIGEgPSBxclBvbHlub21pYWwoWzFdLCAwKTsKICAgICAgZm9yICh2YXIgaSA9IDA7IGkgPCBlcnJvckNvcnJlY3RMZW5ndGg7IGkgKz0gMSkgewogICAgICAgIGEgPSBhLm11bHRpcGx5KHFyUG9seW5vbWlhbChbMSwgUVJNYXRoLmdleHAoaSldLCAwKSApOwogICAgICB9CiAgICAgIHJldHVybiBhOwogICAgfTsKCiAgICBfdGhpcy5nZXRMZW5ndGhJbkJpdHMgPSBmdW5jdGlvbihtb2RlLCB0eXBlKSB7CgogICAgICBpZiAoMSA8PSB0eXBlICYmIHR5cGUgPCAxMCkgewoKICAgICAgICAvLyAxIC0gOQoKICAgICAgICBzd2l0Y2gobW9kZSkgewogICAgICAgIGNhc2UgUVJNb2RlLk1PREVfTlVNQkVSICAgIDogcmV0dXJuIDEwOwogICAgICAgIGNhc2UgUVJNb2RlLk1PREVfQUxQSEFfTlVNIDogcmV0dXJuIDk7CiAgICAgICAgY2FzZSBRUk1vZGUuTU9ERV84QklUX0JZVEUgOiByZXR1cm4gODsKICAgICAgICBjYXNlIFFSTW9kZS5NT0RFX0tBTkpJICAgICA6IHJldHVybiA4OwogICAgICAgIGRlZmF1bHQgOgogICAgICAgICAgdGhyb3cgJ21vZGU6JyArIG1vZGU7CiAgICAgICAgfQoKICAgICAgfSBlbHNlIGlmICh0eXBlIDwgMjcpIHsKCiAgICAgICAgLy8gMTAgLSAyNgoKICAgICAgICBzd2l0Y2gobW9kZSkgewogICAgICAgIGNhc2UgUVJNb2RlLk1PREVfTlVNQkVSICAgIDogcmV0dXJuIDEyOwogICAgICAgIGNhc2UgUVJNb2RlLk1PREVfQUxQSEFfTlVNIDogcmV0dXJuIDExOwogICAgICAgIGNhc2UgUVJNb2RlLk1PREVfOEJJVF9CWVRFIDogcmV0dXJuIDE2OwogICAgICAgIGNhc2UgUVJNb2RlLk1PREVfS0FOSkkgICAgIDogcmV0dXJuIDEwOwogICAgICAgIGRlZmF1bHQgOgogICAgICAgICAgdGhyb3cgJ21vZGU6JyArIG1vZGU7CiAgICAgICAgfQoKICAgICAgfSBlbHNlIGlmICh0eXBlIDwgNDEpIHsKCiAgICAgICAgLy8gMjcgLSA0MAoKICAgICAgICBzd2l0Y2gobW9kZSkgewogICAgICAgIGNhc2UgUVJNb2RlLk1PREVfTlVNQkVSICAgIDogcmV0dXJuIDE0OwogICAgICAgIGNhc2UgUVJNb2RlLk1PREVfQUxQSEFfTlVNIDogcmV0dXJuIDEzOwogICAgICAgIGNhc2UgUVJNb2RlLk1PREVfOEJJVF9CWVRFIDogcmV0dXJuIDE2OwogICAgICAgIGNhc2UgUVJNb2RlLk1PREVfS0FOSkkgICAgIDogcmV0dXJuIDEyOwogICAgICAgIGRlZmF1bHQgOgogICAgICAgICAgdGhyb3cgJ21vZGU6JyArIG1vZGU7CiAgICAgICAgfQoKICAgICAgfSBlbHNlIHsKICAgICAgICB0aHJvdyAndHlwZTonICsgdHlwZTsKICAgICAgfQogICAgfTsKCiAgICBfdGhpcy5nZXRMb3N0UG9pbnQgPSBmdW5jdGlvbihxcmNvZGUpIHsKCiAgICAgIHZhciBtb2R1bGVDb3VudCA9IHFyY29kZS5nZXRNb2R1bGVDb3VudCgpOwoKICAgICAgdmFyIGxvc3RQb2ludCA9IDA7CgogICAgICAvLyBMRVZFTDEKCiAgICAgIGZvciAodmFyIHJvdyA9IDA7IHJvdyA8IG1vZHVsZUNvdW50OyByb3cgKz0gMSkgewogICAgICAgIGZvciAodmFyIGNvbCA9IDA7IGNvbCA8IG1vZHVsZUNvdW50OyBjb2wgKz0gMSkgewoKICAgICAgICAgIHZhciBzYW1lQ291bnQgPSAwOwogICAgICAgICAgdmFyIGRhcmsgPSBxcmNvZGUuaXNEYXJrKHJvdywgY29sKTsKCiAgICAgICAgICBmb3IgKHZhciByID0gLTE7IHIgPD0gMTsgciArPSAxKSB7CgogICAgICAgICAgICBpZiAocm93ICsgciA8IDAgfHwgbW9kdWxlQ291bnQgPD0gcm93ICsgcikgewogICAgICAgICAgICAgIGNvbnRpbnVlOwogICAgICAgICAgICB9CgogICAgICAgICAgICBmb3IgKHZhciBjID0gLTE7IGMgPD0gMTsgYyArPSAxKSB7CgogICAgICAgICAgICAgIGlmIChjb2wgKyBjIDwgMCB8fCBtb2R1bGVDb3VudCA8PSBjb2wgKyBjKSB7CiAgICAgICAgICAgICAgICBjb250aW51ZTsKICAgICAgICAgICAgICB9CgogICAgICAgICAgICAgIGlmIChyID09IDAgJiYgYyA9PSAwKSB7CiAgICAgICAgICAgICAgICBjb250aW51ZTsKICAgICAgICAgICAgICB9CgogICAgICAgICAgICAgIGlmIChkYXJrID09IHFyY29kZS5pc0Rhcmsocm93ICsgciwgY29sICsgYykgKSB7CiAgICAgICAgICAgICAgICBzYW1lQ291bnQgKz0gMTsKICAgICAgICAgICAgICB9CiAgICAgICAgICAgIH0KICAgICAgICAgIH0KCiAgICAgICAgICBpZiAoc2FtZUNvdW50ID4gNSkgewogICAgICAgICAgICBsb3N0UG9pbnQgKz0gKDMgKyBzYW1lQ291bnQgLSA1KTsKICAgICAgICAgIH0KICAgICAgICB9CiAgICAgIH07CgogICAgICAvLyBMRVZFTDIKCiAgICAgIGZvciAodmFyIHJvdyA9IDA7IHJvdyA8IG1vZHVsZUNvdW50IC0gMTsgcm93ICs9IDEpIHsKICAgICAgICBmb3IgKHZhciBjb2wgPSAwOyBjb2wgPCBtb2R1bGVDb3VudCAtIDE7IGNvbCArPSAxKSB7CiAgICAgICAgICB2YXIgY291bnQgPSAwOwogICAgICAgICAgaWYgKHFyY29kZS5pc0Rhcmsocm93LCBjb2wpICkgY291bnQgKz0gMTsKICAgICAgICAgIGlmIChxcmNvZGUuaXNEYXJrKHJvdyArIDEsIGNvbCkgKSBjb3VudCArPSAxOwogICAgICAgICAgaWYgKHFyY29kZS5pc0Rhcmsocm93LCBjb2wgKyAxKSApIGNvdW50ICs9IDE7CiAgICAgICAgICBpZiAocXJjb2RlLmlzRGFyayhyb3cgKyAxLCBjb2wgKyAxKSApIGNvdW50ICs9IDE7CiAgICAgICAgICBpZiAoY291bnQgPT0gMCB8fCBjb3VudCA9PSA0KSB7CiAgICAgICAgICAgIGxvc3RQb2ludCArPSAzOwogICAgICAgICAgfQogICAgICAgIH0KICAgICAgfQoKICAgICAgLy8gTEVWRUwzCgogICAgICBmb3IgKHZhciByb3cgPSAwOyByb3cgPCBtb2R1bGVDb3VudDsgcm93ICs9IDEpIHsKICAgICAgICBmb3IgKHZhciBjb2wgPSAwOyBjb2wgPCBtb2R1bGVDb3VudCAtIDY7IGNvbCArPSAxKSB7CiAgICAgICAgICBpZiAocXJjb2RlLmlzRGFyayhyb3csIGNvbCkKICAgICAgICAgICAgICAmJiAhcXJjb2RlLmlzRGFyayhyb3csIGNvbCArIDEpCiAgICAgICAgICAgICAgJiYgIHFyY29kZS5pc0Rhcmsocm93LCBjb2wgKyAyKQogICAgICAgICAgICAgICYmICBxcmNvZGUuaXNEYXJrKHJvdywgY29sICsgMykKICAgICAgICAgICAgICAmJiAgcXJjb2RlLmlzRGFyayhyb3csIGNvbCArIDQpCiAgICAgICAgICAgICAgJiYgIXFyY29kZS5pc0Rhcmsocm93LCBjb2wgKyA1KQogICAgICAgICAgICAgICYmICBxcmNvZGUuaXNEYXJrKHJvdywgY29sICsgNikgKSB7CiAgICAgICAgICAgIGxvc3RQb2ludCArPSA0MDsKICAgICAgICAgIH0KICAgICAgICB9CiAgICAgIH0KCiAgICAgIGZvciAodmFyIGNvbCA9IDA7IGNvbCA8IG1vZHVsZUNvdW50OyBjb2wgKz0gMSkgewogICAgICAgIGZvciAodmFyIHJvdyA9IDA7IHJvdyA8IG1vZHVsZUNvdW50IC0gNjsgcm93ICs9IDEpIHsKICAgICAgICAgIGlmIChxcmNvZGUuaXNEYXJrKHJvdywgY29sKQogICAgICAgICAgICAgICYmICFxcmNvZGUuaXNEYXJrKHJvdyArIDEsIGNvbCkKICAgICAgICAgICAgICAmJiAgcXJjb2RlLmlzRGFyayhyb3cgKyAyLCBjb2wpCiAgICAgICAgICAgICAgJiYgIHFyY29kZS5pc0Rhcmsocm93ICsgMywgY29sKQogICAgICAgICAgICAgICYmICBxcmNvZGUuaXNEYXJrKHJvdyArIDQsIGNvbCkKICAgICAgICAgICAgICAmJiAhcXJjb2RlLmlzRGFyayhyb3cgKyA1LCBjb2wpCiAgICAgICAgICAgICAgJiYgIHFyY29kZS5pc0Rhcmsocm93ICsgNiwgY29sKSApIHsKICAgICAgICAgICAgbG9zdFBvaW50ICs9IDQwOwogICAgICAgICAgfQogICAgICAgIH0KICAgICAgfQoKICAgICAgLy8gTEVWRUw0CgogICAgICB2YXIgZGFya0NvdW50ID0gMDsKCiAgICAgIGZvciAodmFyIGNvbCA9IDA7IGNvbCA8IG1vZHVsZUNvdW50OyBjb2wgKz0gMSkgewogICAgICAgIGZvciAodmFyIHJvdyA9IDA7IHJvdyA8IG1vZHVsZUNvdW50OyByb3cgKz0gMSkgewogICAgICAgICAgaWYgKHFyY29kZS5pc0Rhcmsocm93LCBjb2wpICkgewogICAgICAgICAgICBkYXJrQ291bnQgKz0gMTsKICAgICAgICAgIH0KICAgICAgICB9CiAgICAgIH0KCiAgICAgIHZhciByYXRpbyA9IE1hdGguYWJzKDEwMCAqIGRhcmtDb3VudCAvIG1vZHVsZUNvdW50IC8gbW9kdWxlQ291bnQgLSA1MCkgLyA1OwogICAgICBsb3N0UG9pbnQgKz0gcmF0aW8gKiAxMDsKCiAgICAgIHJldHVybiBsb3N0UG9pbnQ7CiAgICB9OwoKICAgIHJldHVybiBfdGhpczsKICB9KCk7CgogIC8vLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tCiAgLy8gUVJNYXRoCiAgLy8tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0KCiAgdmFyIFFSTWF0aCA9IGZ1bmN0aW9uKCkgewoKICAgIHZhciBFWFBfVEFCTEUgPSBuZXcgQXJyYXkoMjU2KTsKICAgIHZhciBMT0dfVEFCTEUgPSBuZXcgQXJyYXkoMjU2KTsKCiAgICAvLyBpbml0aWFsaXplIHRhYmxlcwogICAgZm9yICh2YXIgaSA9IDA7IGkgPCA4OyBpICs9IDEpIHsKICAgICAgRVhQX1RBQkxFW2ldID0gMSA8PCBpOwogICAgfQogICAgZm9yICh2YXIgaSA9IDg7IGkgPCAyNTY7IGkgKz0gMSkgewogICAgICBFWFBfVEFCTEVbaV0gPSBFWFBfVEFCTEVbaSAtIDRdCiAgICAgICAgXiBFWFBfVEFCTEVbaSAtIDVdCiAgICAgICAgXiBFWFBfVEFCTEVbaSAtIDZdCiAgICAgICAgXiBFWFBfVEFCTEVbaSAtIDhdOwogICAgfQogICAgZm9yICh2YXIgaSA9IDA7IGkgPCAyNTU7IGkgKz0gMSkgewogICAgICBMT0dfVEFCTEVbRVhQX1RBQkxFW2ldIF0gPSBpOwogICAgfQoKICAgIHZhciBfdGhpcyA9IHt9OwoKICAgIF90aGlzLmdsb2cgPSBmdW5jdGlvbihuKSB7CgogICAgICBpZiAobiA8IDEpIHsKICAgICAgICB0aHJvdyAnZ2xvZygnICsgbiArICcpJzsKICAgICAgfQoKICAgICAgcmV0dXJuIExPR19UQUJMRVtuXTsKICAgIH07CgogICAgX3RoaXMuZ2V4cCA9IGZ1bmN0aW9uKG4pIHsKCiAgICAgIHdoaWxlIChuIDwgMCkgewogICAgICAgIG4gKz0gMjU1OwogICAgICB9CgogICAgICB3aGlsZSAobiA+PSAyNTYpIHsKICAgICAgICBuIC09IDI1NTsKICAgICAgfQoKICAgICAgcmV0dXJuIEVYUF9UQUJMRVtuXTsKICAgIH07CgogICAgcmV0dXJuIF90aGlzOwogIH0oKTsKCiAgLy8tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0KICAvLyBxclBvbHlub21pYWwKICAvLy0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLQoKICBmdW5jdGlvbiBxclBvbHlub21pYWwobnVtLCBzaGlmdCkgewoKICAgIGlmICh0eXBlb2YgbnVtLmxlbmd0aCA9PSAndW5kZWZpbmVkJykgewogICAgICB0aHJvdyBudW0ubGVuZ3RoICsgJy8nICsgc2hpZnQ7CiAgICB9CgogICAgdmFyIF9udW0gPSBmdW5jdGlvbigpIHsKICAgICAgdmFyIG9mZnNldCA9IDA7CiAgICAgIHdoaWxlIChvZmZzZXQgPCBudW0ubGVuZ3RoICYmIG51bVtvZmZzZXRdID09IDApIHsKICAgICAgICBvZmZzZXQgKz0gMTsKICAgICAgfQogICAgICB2YXIgX251bSA9IG5ldyBBcnJheShudW0ubGVuZ3RoIC0gb2Zmc2V0ICsgc2hpZnQpOwogICAgICBmb3IgKHZhciBpID0gMDsgaSA8IG51bS5sZW5ndGggLSBvZmZzZXQ7IGkgKz0gMSkgewogICAgICAgIF9udW1baV0gPSBudW1baSArIG9mZnNldF07CiAgICAgIH0KICAgICAgcmV0dXJuIF9udW07CiAgICB9KCk7CgogICAgdmFyIF90aGlzID0ge307CgogICAgX3RoaXMuZ2V0QXQgPSBmdW5jdGlvbihpbmRleCkgewogICAgICByZXR1cm4gX251bVtpbmRleF07CiAgICB9OwoKICAgIF90aGlzLmdldExlbmd0aCA9IGZ1bmN0aW9uKCkgewogICAgICByZXR1cm4gX251bS5sZW5ndGg7CiAgICB9OwoKICAgIF90aGlzLm11bHRpcGx5ID0gZnVuY3Rpb24oZSkgewoKICAgICAgdmFyIG51bSA9IG5ldyBBcnJheShfdGhpcy5nZXRMZW5ndGgoKSArIGUuZ2V0TGVuZ3RoKCkgLSAxKTsKCiAgICAgIGZvciAodmFyIGkgPSAwOyBpIDwgX3RoaXMuZ2V0TGVuZ3RoKCk7IGkgKz0gMSkgewogICAgICAgIGZvciAodmFyIGogPSAwOyBqIDwgZS5nZXRMZW5ndGgoKTsgaiArPSAxKSB7CiAgICAgICAgICBudW1baSArIGpdIF49IFFSTWF0aC5nZXhwKFFSTWF0aC5nbG9nKF90aGlzLmdldEF0KGkpICkgKyBRUk1hdGguZ2xvZyhlLmdldEF0KGopICkgKTsKICAgICAgICB9CiAgICAgIH0KCiAgICAgIHJldHVybiBxclBvbHlub21pYWwobnVtLCAwKTsKICAgIH07CgogICAgX3RoaXMubW9kID0gZnVuY3Rpb24oZSkgewoKICAgICAgaWYgKF90aGlzLmdldExlbmd0aCgpIC0gZS5nZXRMZW5ndGgoKSA8IDApIHsKICAgICAgICByZXR1cm4gX3RoaXM7CiAgICAgIH0KCiAgICAgIHZhciByYXRpbyA9IFFSTWF0aC5nbG9nKF90aGlzLmdldEF0KDApICkgLSBRUk1hdGguZ2xvZyhlLmdldEF0KDApICk7CgogICAgICB2YXIgbnVtID0gbmV3IEFycmF5KF90aGlzLmdldExlbmd0aCgpICk7CiAgICAgIGZvciAodmFyIGkgPSAwOyBpIDwgX3RoaXMuZ2V0TGVuZ3RoKCk7IGkgKz0gMSkgewogICAgICAgIG51bVtpXSA9IF90aGlzLmdldEF0KGkpOwogICAgICB9CgogICAgICBmb3IgKHZhciBpID0gMDsgaSA8IGUuZ2V0TGVuZ3RoKCk7IGkgKz0gMSkgewogICAgICAgIG51bVtpXSBePSBRUk1hdGguZ2V4cChRUk1hdGguZ2xvZyhlLmdldEF0KGkpICkgKyByYXRpbyk7CiAgICAgIH0KCiAgICAgIC8vIHJlY3Vyc2l2ZSBjYWxsCiAgICAgIHJldHVybiBxclBvbHlub21pYWwobnVtLCAwKS5tb2QoZSk7CiAgICB9OwoKICAgIHJldHVybiBfdGhpczsKICB9OwoKICAvLy0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLQogIC8vIFFSUlNCbG9jawogIC8vLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tCgogIHZhciBRUlJTQmxvY2sgPSBmdW5jdGlvbigpIHsKCiAgICB2YXIgUlNfQkxPQ0tfVEFCTEUgPSBbCgogICAgICAvLyBMCiAgICAgIC8vIE0KICAgICAgLy8gUQogICAgICAvLyBICgogICAgICAvLyAxCiAgICAgIFsxLCAyNiwgMTldLAogICAgICBbMSwgMjYsIDE2XSwKICAgICAgWzEsIDI2LCAxM10sCiAgICAgIFsxLCAyNiwgOV0sCgogICAgICAvLyAyCiAgICAgIFsxLCA0NCwgMzRdLAogICAgICBbMSwgNDQsIDI4XSwKICAgICAgWzEsIDQ0LCAyMl0sCiAgICAgIFsxLCA0NCwgMTZdLAoKICAgICAgLy8gMwogICAgICBbMSwgNzAsIDU1XSwKICAgICAgWzEsIDcwLCA0NF0sCiAgICAgIFsyLCAzNSwgMTddLAogICAgICBbMiwgMzUsIDEzXSwKCiAgICAgIC8vIDQKICAgICAgWzEsIDEwMCwgODBdLAogICAgICBbMiwgNTAsIDMyXSwKICAgICAgWzIsIDUwLCAyNF0sCiAgICAgIFs0LCAyNSwgOV0sCgogICAgICAvLyA1CiAgICAgIFsxLCAxMzQsIDEwOF0sCiAgICAgIFsyLCA2NywgNDNdLAogICAgICBbMiwgMzMsIDE1LCAyLCAzNCwgMTZdLAogICAgICBbMiwgMzMsIDExLCAyLCAzNCwgMTJdLAoKICAgICAgLy8gNgogICAgICBbMiwgODYsIDY4XSwKICAgICAgWzQsIDQzLCAyN10sCiAgICAgIFs0LCA0MywgMTldLAogICAgICBbNCwgNDMsIDE1XSwKCiAgICAgIC8vIDcKICAgICAgWzIsIDk4LCA3OF0sCiAgICAgIFs0LCA0OSwgMzFdLAogICAgICBbMiwgMzIsIDE0LCA0LCAzMywgMTVdLAogICAgICBbNCwgMzksIDEzLCAxLCA0MCwgMTRdLAoKICAgICAgLy8gOAogICAgICBbMiwgMTIxLCA5N10sCiAgICAgIFsyLCA2MCwgMzgsIDIsIDYxLCAzOV0sCiAgICAgIFs0LCA0MCwgMTgsIDIsIDQxLCAxOV0sCiAgICAgIFs0LCA0MCwgMTQsIDIsIDQxLCAxNV0sCgogICAgICAvLyA5CiAgICAgIFsyLCAxNDYsIDExNl0sCiAgICAgIFszLCA1OCwgMzYsIDIsIDU5LCAzN10sCiAgICAgIFs0LCAzNiwgMTYsIDQsIDM3LCAxN10sCiAgICAgIFs0LCAzNiwgMTIsIDQsIDM3LCAxM10sCgogICAgICAvLyAxMAogICAgICBbMiwgODYsIDY4LCAyLCA4NywgNjldLAogICAgICBbNCwgNjksIDQzLCAxLCA3MCwgNDRdLAogICAgICBbNiwgNDMsIDE5LCAyLCA0NCwgMjBdLAogICAgICBbNiwgNDMsIDE1LCAyLCA0NCwgMTZdLAoKICAgICAgLy8gMTEKICAgICAgWzQsIDEwMSwgODFdLAogICAgICBbMSwgODAsIDUwLCA0LCA4MSwgNTFdLAogICAgICBbNCwgNTAsIDIyLCA0LCA1MSwgMjNdLAogICAgICBbMywgMzYsIDEyLCA4LCAzNywgMTNdLAoKICAgICAgLy8gMTIKICAgICAgWzIsIDExNiwgOTIsIDIsIDExNywgOTNdLAogICAgICBbNiwgNTgsIDM2LCAyLCA1OSwgMzddLAogICAgICBbNCwgNDYsIDIwLCA2LCA0NywgMjFdLAogICAgICBbNywgNDIsIDE0LCA0LCA0MywgMTVdLAoKICAgICAgLy8gMTMKICAgICAgWzQsIDEzMywgMTA3XSwKICAgICAgWzgsIDU5LCAzNywgMSwgNjAsIDM4XSwKICAgICAgWzgsIDQ0LCAyMCwgNCwgNDUsIDIxXSwKICAgICAgWzEyLCAzMywgMTEsIDQsIDM0LCAxMl0sCgogICAgICAvLyAxNAogICAgICBbMywgMTQ1LCAxMTUsIDEsIDE0NiwgMTE2XSwKICAgICAgWzQsIDY0LCA0MCwgNSwgNjUsIDQxXSwKICAgICAgWzExLCAzNiwgMTYsIDUsIDM3LCAxN10sCiAgICAgIFsxMSwgMzYsIDEyLCA1LCAzNywgMTNdLAoKICAgICAgLy8gMTUKICAgICAgWzUsIDEwOSwgODcsIDEsIDExMCwgODhdLAogICAgICBbNSwgNjUsIDQxLCA1LCA2NiwgNDJdLAogICAgICBbNSwgNTQsIDI0LCA3LCA1NSwgMjVdLAogICAgICBbMTEsIDM2LCAxMiwgNywgMzcsIDEzXSwKCiAgICAgIC8vIDE2CiAgICAgIFs1LCAxMjIsIDk4LCAxLCAxMjMsIDk5XSwKICAgICAgWzcsIDczLCA0NSwgMywgNzQsIDQ2XSwKICAgICAgWzE1LCA0MywgMTksIDIsIDQ0LCAyMF0sCiAgICAgIFszLCA0NSwgMTUsIDEzLCA0NiwgMTZdLAoKICAgICAgLy8gMTcKICAgICAgWzEsIDEzNSwgMTA3LCA1LCAxMzYsIDEwOF0sCiAgICAgIFsxMCwgNzQsIDQ2LCAxLCA3NSwgNDddLAogICAgICBbMSwgNTAsIDIyLCAxNSwgNTEsIDIzXSwKICAgICAgWzIsIDQyLCAxNCwgMTcsIDQzLCAxNV0sCgogICAgICAvLyAxOAogICAgICBbNSwgMTUwLCAxMjAsIDEsIDE1MSwgMTIxXSwKICAgICAgWzksIDY5LCA0MywgNCwgNzAsIDQ0XSwKICAgICAgWzE3LCA1MCwgMjIsIDEsIDUxLCAyM10sCiAgICAgIFsyLCA0MiwgMTQsIDE5LCA0MywgMTVdLAoKICAgICAgLy8gMTkKICAgICAgWzMsIDE0MSwgMTEzLCA0LCAxNDIsIDExNF0sCiAgICAgIFszLCA3MCwgNDQsIDExLCA3MSwgNDVdLAogICAgICBbMTcsIDQ3LCAyMSwgNCwgNDgsIDIyXSwKICAgICAgWzksIDM5LCAxMywgMTYsIDQwLCAxNF0sCgogICAgICAvLyAyMAogICAgICBbMywgMTM1LCAxMDcsIDUsIDEzNiwgMTA4XSwKICAgICAgWzMsIDY3LCA0MSwgMTMsIDY4LCA0Ml0sCiAgICAgIFsxNSwgNTQsIDI0LCA1LCA1NSwgMjVdLAogICAgICBbMTUsIDQzLCAxNSwgMTAsIDQ0LCAxNl0sCgogICAgICAvLyAyMQogICAgICBbNCwgMTQ0LCAxMTYsIDQsIDE0NSwgMTE3XSwKICAgICAgWzE3LCA2OCwgNDJdLAogICAgICBbMTcsIDUwLCAyMiwgNiwgNTEsIDIzXSwKICAgICAgWzE5LCA0NiwgMTYsIDYsIDQ3LCAxN10sCgogICAgICAvLyAyMgogICAgICBbMiwgMTM5LCAxMTEsIDcsIDE0MCwgMTEyXSwKICAgICAgWzE3LCA3NCwgNDZdLAogICAgICBbNywgNTQsIDI0LCAxNiwgNTUsIDI1XSwKICAgICAgWzM0LCAzNywgMTNdLAoKICAgICAgLy8gMjMKICAgICAgWzQsIDE1MSwgMTIxLCA1LCAxNTIsIDEyMl0sCiAgICAgIFs0LCA3NSwgNDcsIDE0LCA3NiwgNDhdLAogICAgICBbMTEsIDU0LCAyNCwgMTQsIDU1LCAyNV0sCiAgICAgIFsxNiwgNDUsIDE1LCAxNCwgNDYsIDE2XSwKCiAgICAgIC8vIDI0CiAgICAgIFs2LCAxNDcsIDExNywgNCwgMTQ4LCAxMThdLAogICAgICBbNiwgNzMsIDQ1LCAxNCwgNzQsIDQ2XSwKICAgICAgWzExLCA1NCwgMjQsIDE2LCA1NSwgMjVdLAogICAgICBbMzAsIDQ2LCAxNiwgMiwgNDcsIDE3XSwKCiAgICAgIC8vIDI1CiAgICAgIFs4LCAxMzIsIDEwNiwgNCwgMTMzLCAxMDddLAogICAgICBbOCwgNzUsIDQ3LCAxMywgNzYsIDQ4XSwKICAgICAgWzcsIDU0LCAyNCwgMjIsIDU1LCAyNV0sCiAgICAgIFsyMiwgNDUsIDE1LCAxMywgNDYsIDE2XSwKCiAgICAgIC8vIDI2CiAgICAgIFsxMCwgMTQyLCAxMTQsIDIsIDE0MywgMTE1XSwKICAgICAgWzE5LCA3NCwgNDYsIDQsIDc1LCA0N10sCiAgICAgIFsyOCwgNTAsIDIyLCA2LCA1MSwgMjNdLAogICAgICBbMzMsIDQ2LCAxNiwgNCwgNDcsIDE3XSwKCiAgICAgIC8vIDI3CiAgICAgIFs4LCAxNTIsIDEyMiwgNCwgMTUzLCAxMjNdLAogICAgICBbMjIsIDczLCA0NSwgMywgNzQsIDQ2XSwKICAgICAgWzgsIDUzLCAyMywgMjYsIDU0LCAyNF0sCiAgICAgIFsxMiwgNDUsIDE1LCAyOCwgNDYsIDE2XSwKCiAgICAgIC8vIDI4CiAgICAgIFszLCAxNDcsIDExNywgMTAsIDE0OCwgMTE4XSwKICAgICAgWzMsIDczLCA0NSwgMjMsIDc0LCA0Nl0sCiAgICAgIFs0LCA1NCwgMjQsIDMxLCA1NSwgMjVdLAogICAgICBbMTEsIDQ1LCAxNSwgMzEsIDQ2LCAxNl0sCgogICAgICAvLyAyOQogICAgICBbNywgMTQ2LCAxMTYsIDcsIDE0NywgMTE3XSwKICAgICAgWzIxLCA3MywgNDUsIDcsIDc0LCA0Nl0sCiAgICAgIFsxLCA1MywgMjMsIDM3LCA1NCwgMjRdLAogICAgICBbMTksIDQ1LCAxNSwgMjYsIDQ2LCAxNl0sCgogICAgICAvLyAzMAogICAgICBbNSwgMTQ1LCAxMTUsIDEwLCAxNDYsIDExNl0sCiAgICAgIFsxOSwgNzUsIDQ3LCAxMCwgNzYsIDQ4XSwKICAgICAgWzE1LCA1NCwgMjQsIDI1LCA1NSwgMjVdLAogICAgICBbMjMsIDQ1LCAxNSwgMjUsIDQ2LCAxNl0sCgogICAgICAvLyAzMQogICAgICBbMTMsIDE0NSwgMTE1LCAzLCAxNDYsIDExNl0sCiAgICAgIFsyLCA3NCwgNDYsIDI5LCA3NSwgNDddLAogICAgICBbNDIsIDU0LCAyNCwgMSwgNTUsIDI1XSwKICAgICAgWzIzLCA0NSwgMTUsIDI4LCA0NiwgMTZdLAoKICAgICAgLy8gMzIKICAgICAgWzE3LCAxNDUsIDExNV0sCiAgICAgIFsxMCwgNzQsIDQ2LCAyMywgNzUsIDQ3XSwKICAgICAgWzEwLCA1NCwgMjQsIDM1LCA1NSwgMjVdLAogICAgICBbMTksIDQ1LCAxNSwgMzUsIDQ2LCAxNl0sCgogICAgICAvLyAzMwogICAgICBbMTcsIDE0NSwgMTE1LCAxLCAxNDYsIDExNl0sCiAgICAgIFsxNCwgNzQsIDQ2LCAyMSwgNzUsIDQ3XSwKICAgICAgWzI5LCA1NCwgMjQsIDE5LCA1NSwgMjVdLAogICAgICBbMTEsIDQ1LCAxNSwgNDYsIDQ2LCAxNl0sCgogICAgICAvLyAzNAogICAgICBbMTMsIDE0NSwgMTE1LCA2LCAxNDYsIDExNl0sCiAgICAgIFsxNCwgNzQsIDQ2LCAyMywgNzUsIDQ3XSwKICAgICAgWzQ0LCA1NCwgMjQsIDcsIDU1LCAyNV0sCiAgICAgIFs1OSwgNDYsIDE2LCAxLCA0NywgMTddLAoKICAgICAgLy8gMzUKICAgICAgWzEyLCAxNTEsIDEyMSwgNywgMTUyLCAxMjJdLAogICAgICBbMTIsIDc1LCA0NywgMjYsIDc2LCA0OF0sCiAgICAgIFszOSwgNTQsIDI0LCAxNCwgNTUsIDI1XSwKICAgICAgWzIyLCA0NSwgMTUsIDQxLCA0NiwgMTZdLAoKICAgICAgLy8gMzYKICAgICAgWzYsIDE1MSwgMTIxLCAxNCwgMTUyLCAxMjJdLAogICAgICBbNiwgNzUsIDQ3LCAzNCwgNzYsIDQ4XSwKICAgICAgWzQ2LCA1NCwgMjQsIDEwLCA1NSwgMjVdLAogICAgICBbMiwgNDUsIDE1LCA2NCwgNDYsIDE2XSwKCiAgICAgIC8vIDM3CiAgICAgIFsxNywgMTUyLCAxMjIsIDQsIDE1MywgMTIzXSwKICAgICAgWzI5LCA3NCwgNDYsIDE0LCA3NSwgNDddLAogICAgICBbNDksIDU0LCAyNCwgMTAsIDU1LCAyNV0sCiAgICAgIFsyNCwgNDUsIDE1LCA0NiwgNDYsIDE2XSwKCiAgICAgIC8vIDM4CiAgICAgIFs0LCAxNTIsIDEyMiwgMTgsIDE1MywgMTIzXSwKICAgICAgWzEzLCA3NCwgNDYsIDMyLCA3NSwgNDddLAogICAgICBbNDgsIDU0LCAyNCwgMTQsIDU1LCAyNV0sCiAgICAgIFs0MiwgNDUsIDE1LCAzMiwgNDYsIDE2XSwKCiAgICAgIC8vIDM5CiAgICAgIFsyMCwgMTQ3LCAxMTcsIDQsIDE0OCwgMTE4XSwKICAgICAgWzQwLCA3NSwgNDcsIDcsIDc2LCA0OF0sCiAgICAgIFs0MywgNTQsIDI0LCAyMiwgNTUsIDI1XSwKICAgICAgWzEwLCA0NSwgMTUsIDY3LCA0NiwgMTZdLAoKICAgICAgLy8gNDAKICAgICAgWzE5LCAxNDgsIDExOCwgNiwgMTQ5LCAxMTldLAogICAgICBbMTgsIDc1LCA0NywgMzEsIDc2LCA0OF0sCiAgICAgIFszNCwgNTQsIDI0LCAzNCwgNTUsIDI1XSwKICAgICAgWzIwLCA0NSwgMTUsIDYxLCA0NiwgMTZdCiAgICBdOwoKICAgIHZhciBxclJTQmxvY2sgPSBmdW5jdGlvbih0b3RhbENvdW50LCBkYXRhQ291bnQpIHsKICAgICAgdmFyIF90aGlzID0ge307CiAgICAgIF90aGlzLnRvdGFsQ291bnQgPSB0b3RhbENvdW50OwogICAgICBfdGhpcy5kYXRhQ291bnQgPSBkYXRhQ291bnQ7CiAgICAgIHJldHVybiBfdGhpczsKICAgIH07CgogICAgdmFyIF90aGlzID0ge307CgogICAgdmFyIGdldFJzQmxvY2tUYWJsZSA9IGZ1bmN0aW9uKHR5cGVOdW1iZXIsIGVycm9yQ29ycmVjdGlvbkxldmVsKSB7CgogICAgICBzd2l0Y2goZXJyb3JDb3JyZWN0aW9uTGV2ZWwpIHsKICAgICAgY2FzZSBRUkVycm9yQ29ycmVjdGlvbkxldmVsLkwgOgogICAgICAgIHJldHVybiBSU19CTE9DS19UQUJMRVsodHlwZU51bWJlciAtIDEpICogNCArIDBdOwogICAgICBjYXNlIFFSRXJyb3JDb3JyZWN0aW9uTGV2ZWwuTSA6CiAgICAgICAgcmV0dXJuIFJTX0JMT0NLX1RBQkxFWyh0eXBlTnVtYmVyIC0gMSkgKiA0ICsgMV07CiAgICAgIGNhc2UgUVJFcnJvckNvcnJlY3Rpb25MZXZlbC5RIDoKICAgICAgICByZXR1cm4gUlNfQkxPQ0tfVEFCTEVbKHR5cGVOdW1iZXIgLSAxKSAqIDQgKyAyXTsKICAgICAgY2FzZSBRUkVycm9yQ29ycmVjdGlvbkxldmVsLkggOgogICAgICAgIHJldHVybiBSU19CTE9DS19UQUJMRVsodHlwZU51bWJlciAtIDEpICogNCArIDNdOwogICAgICBkZWZhdWx0IDoKICAgICAgICByZXR1cm4gdW5kZWZpbmVkOwogICAgICB9CiAgICB9OwoKICAgIF90aGlzLmdldFJTQmxvY2tzID0gZnVuY3Rpb24odHlwZU51bWJlciwgZXJyb3JDb3JyZWN0aW9uTGV2ZWwpIHsKCiAgICAgIHZhciByc0Jsb2NrID0gZ2V0UnNCbG9ja1RhYmxlKHR5cGVOdW1iZXIsIGVycm9yQ29ycmVjdGlvbkxldmVsKTsKCiAgICAgIGlmICh0eXBlb2YgcnNCbG9jayA9PSAndW5kZWZpbmVkJykgewogICAgICAgIHRocm93ICdiYWQgcnMgYmxvY2sgQCB0eXBlTnVtYmVyOicgKyB0eXBlTnVtYmVyICsKICAgICAgICAgICAgJy9lcnJvckNvcnJlY3Rpb25MZXZlbDonICsgZXJyb3JDb3JyZWN0aW9uTGV2ZWw7CiAgICAgIH0KCiAgICAgIHZhciBsZW5ndGggPSByc0Jsb2NrLmxlbmd0aCAvIDM7CgogICAgICB2YXIgbGlzdCA9IFtdOwoKICAgICAgZm9yICh2YXIgaSA9IDA7IGkgPCBsZW5ndGg7IGkgKz0gMSkgewoKICAgICAgICB2YXIgY291bnQgPSByc0Jsb2NrW2kgKiAzICsgMF07CiAgICAgICAgdmFyIHRvdGFsQ291bnQgPSByc0Jsb2NrW2kgKiAzICsgMV07CiAgICAgICAgdmFyIGRhdGFDb3VudCA9IHJzQmxvY2tbaSAqIDMgKyAyXTsKCiAgICAgICAgZm9yICh2YXIgaiA9IDA7IGogPCBjb3VudDsgaiArPSAxKSB7CiAgICAgICAgICBsaXN0LnB1c2gocXJSU0Jsb2NrKHRvdGFsQ291bnQsIGRhdGFDb3VudCkgKTsKICAgICAgICB9CiAgICAgIH0KCiAgICAgIHJldHVybiBsaXN0OwogICAgfTsKCiAgICByZXR1cm4gX3RoaXM7CiAgfSgpOwoKICAvLy0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLQogIC8vIHFyQml0QnVmZmVyCiAgLy8tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0KCiAgdmFyIHFyQml0QnVmZmVyID0gZnVuY3Rpb24oKSB7CgogICAgdmFyIF9idWZmZXIgPSBbXTsKICAgIHZhciBfbGVuZ3RoID0gMDsKCiAgICB2YXIgX3RoaXMgPSB7fTsKCiAgICBfdGhpcy5nZXRCdWZmZXIgPSBmdW5jdGlvbigpIHsKICAgICAgcmV0dXJuIF9idWZmZXI7CiAgICB9OwoKICAgIF90aGlzLmdldEF0ID0gZnVuY3Rpb24oaW5kZXgpIHsKICAgICAgdmFyIGJ1ZkluZGV4ID0gTWF0aC5mbG9vcihpbmRleCAvIDgpOwogICAgICByZXR1cm4gKCAoX2J1ZmZlcltidWZJbmRleF0gPj4+ICg3IC0gaW5kZXggJSA4KSApICYgMSkgPT0gMTsKICAgIH07CgogICAgX3RoaXMucHV0ID0gZnVuY3Rpb24obnVtLCBsZW5ndGgpIHsKICAgICAgZm9yICh2YXIgaSA9IDA7IGkgPCBsZW5ndGg7IGkgKz0gMSkgewogICAgICAgIF90aGlzLnB1dEJpdCggKCAobnVtID4+PiAobGVuZ3RoIC0gaSAtIDEpICkgJiAxKSA9PSAxKTsKICAgICAgfQogICAgfTsKCiAgICBfdGhpcy5nZXRMZW5ndGhJbkJpdHMgPSBmdW5jdGlvbigpIHsKICAgICAgcmV0dXJuIF9sZW5ndGg7CiAgICB9OwoKICAgIF90aGlzLnB1dEJpdCA9IGZ1bmN0aW9uKGJpdCkgewoKICAgICAgdmFyIGJ1ZkluZGV4ID0gTWF0aC5mbG9vcihfbGVuZ3RoIC8gOCk7CiAgICAgIGlmIChfYnVmZmVyLmxlbmd0aCA8PSBidWZJbmRleCkgewogICAgICAgIF9idWZmZXIucHVzaCgwKTsKICAgICAgfQoKICAgICAgaWYgKGJpdCkgewogICAgICAgIF9idWZmZXJbYnVmSW5kZXhdIHw9ICgweDgwID4+PiAoX2xlbmd0aCAlIDgpICk7CiAgICAgIH0KCiAgICAgIF9sZW5ndGggKz0gMTsKICAgIH07CgogICAgcmV0dXJuIF90aGlzOwogIH07CgogIC8vLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tCiAgLy8gcXJOdW1iZXIKICAvLy0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLQoKICB2YXIgcXJOdW1iZXIgPSBmdW5jdGlvbihkYXRhKSB7CgogICAgdmFyIF9tb2RlID0gUVJNb2RlLk1PREVfTlVNQkVSOwogICAgdmFyIF9kYXRhID0gZGF0YTsKCiAgICB2YXIgX3RoaXMgPSB7fTsKCiAgICBfdGhpcy5nZXRNb2RlID0gZnVuY3Rpb24oKSB7CiAgICAgIHJldHVybiBfbW9kZTsKICAgIH07CgogICAgX3RoaXMuZ2V0TGVuZ3RoID0gZnVuY3Rpb24oYnVmZmVyKSB7CiAgICAgIHJldHVybiBfZGF0YS5sZW5ndGg7CiAgICB9OwoKICAgIF90aGlzLndyaXRlID0gZnVuY3Rpb24oYnVmZmVyKSB7CgogICAgICB2YXIgZGF0YSA9IF9kYXRhOwoKICAgICAgdmFyIGkgPSAwOwoKICAgICAgd2hpbGUgKGkgKyAyIDwgZGF0YS5sZW5ndGgpIHsKICAgICAgICBidWZmZXIucHV0KHN0clRvTnVtKGRhdGEuc3Vic3RyaW5nKGksIGkgKyAzKSApLCAxMCk7CiAgICAgICAgaSArPSAzOwogICAgICB9CgogICAgICBpZiAoaSA8IGRhdGEubGVuZ3RoKSB7CiAgICAgICAgaWYgKGRhdGEubGVuZ3RoIC0gaSA9PSAxKSB7CiAgICAgICAgICBidWZmZXIucHV0KHN0clRvTnVtKGRhdGEuc3Vic3RyaW5nKGksIGkgKyAxKSApLCA0KTsKICAgICAgICB9IGVsc2UgaWYgKGRhdGEubGVuZ3RoIC0gaSA9PSAyKSB7CiAgICAgICAgICBidWZmZXIucHV0KHN0clRvTnVtKGRhdGEuc3Vic3RyaW5nKGksIGkgKyAyKSApLCA3KTsKICAgICAgICB9CiAgICAgIH0KICAgIH07CgogICAgdmFyIHN0clRvTnVtID0gZnVuY3Rpb24ocykgewogICAgICB2YXIgbnVtID0gMDsKICAgICAgZm9yICh2YXIgaSA9IDA7IGkgPCBzLmxlbmd0aDsgaSArPSAxKSB7CiAgICAgICAgbnVtID0gbnVtICogMTAgKyBjaGF0VG9OdW0ocy5jaGFyQXQoaSkgKTsKICAgICAgfQogICAgICByZXR1cm4gbnVtOwogICAgfTsKCiAgICB2YXIgY2hhdFRvTnVtID0gZnVuY3Rpb24oYykgewogICAgICBpZiAoJzAnIDw9IGMgJiYgYyA8PSAnOScpIHsKICAgICAgICByZXR1cm4gYy5jaGFyQ29kZUF0KDApIC0gJzAnLmNoYXJDb2RlQXQoMCk7CiAgICAgIH0KICAgICAgdGhyb3cgJ2lsbGVnYWwgY2hhciA6JyArIGM7CiAgICB9OwoKICAgIHJldHVybiBfdGhpczsKICB9OwoKICAvLy0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLQogIC8vIHFyQWxwaGFOdW0KICAvLy0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLQoKICB2YXIgcXJBbHBoYU51bSA9IGZ1bmN0aW9uKGRhdGEpIHsKCiAgICB2YXIgX21vZGUgPSBRUk1vZGUuTU9ERV9BTFBIQV9OVU07CiAgICB2YXIgX2RhdGEgPSBkYXRhOwoKICAgIHZhciBfdGhpcyA9IHt9OwoKICAgIF90aGlzLmdldE1vZGUgPSBmdW5jdGlvbigpIHsKICAgICAgcmV0dXJuIF9tb2RlOwogICAgfTsKCiAgICBfdGhpcy5nZXRMZW5ndGggPSBmdW5jdGlvbihidWZmZXIpIHsKICAgICAgcmV0dXJuIF9kYXRhLmxlbmd0aDsKICAgIH07CgogICAgX3RoaXMud3JpdGUgPSBmdW5jdGlvbihidWZmZXIpIHsKCiAgICAgIHZhciBzID0gX2RhdGE7CgogICAgICB2YXIgaSA9IDA7CgogICAgICB3aGlsZSAoaSArIDEgPCBzLmxlbmd0aCkgewogICAgICAgIGJ1ZmZlci5wdXQoCiAgICAgICAgICBnZXRDb2RlKHMuY2hhckF0KGkpICkgKiA0NSArCiAgICAgICAgICBnZXRDb2RlKHMuY2hhckF0KGkgKyAxKSApLCAxMSk7CiAgICAgICAgaSArPSAyOwogICAgICB9CgogICAgICBpZiAoaSA8IHMubGVuZ3RoKSB7CiAgICAgICAgYnVmZmVyLnB1dChnZXRDb2RlKHMuY2hhckF0KGkpICksIDYpOwogICAgICB9CiAgICB9OwoKICAgIHZhciBnZXRDb2RlID0gZnVuY3Rpb24oYykgewoKICAgICAgaWYgKCcwJyA8PSBjICYmIGMgPD0gJzknKSB7CiAgICAgICAgcmV0dXJuIGMuY2hhckNvZGVBdCgwKSAtICcwJy5jaGFyQ29kZUF0KDApOwogICAgICB9IGVsc2UgaWYgKCdBJyA8PSBjICYmIGMgPD0gJ1onKSB7CiAgICAgICAgcmV0dXJuIGMuY2hhckNvZGVBdCgwKSAtICdBJy5jaGFyQ29kZUF0KDApICsgMTA7CiAgICAgIH0gZWxzZSB7CiAgICAgICAgc3dpdGNoIChjKSB7CiAgICAgICAgY2FzZSAnICcgOiByZXR1cm4gMzY7CiAgICAgICAgY2FzZSAnJCcgOiByZXR1cm4gMzc7CiAgICAgICAgY2FzZSAnJScgOiByZXR1cm4gMzg7CiAgICAgICAgY2FzZSAnKicgOiByZXR1cm4gMzk7CiAgICAgICAgY2FzZSAnKycgOiByZXR1cm4gNDA7CiAgICAgICAgY2FzZSAnLScgOiByZXR1cm4gNDE7CiAgICAgICAgY2FzZSAnLicgOiByZXR1cm4gNDI7CiAgICAgICAgY2FzZSAnLycgOiByZXR1cm4gNDM7CiAgICAgICAgY2FzZSAnOicgOiByZXR1cm4gNDQ7CiAgICAgICAgZGVmYXVsdCA6CiAgICAgICAgICB0aHJvdyAnaWxsZWdhbCBjaGFyIDonICsgYzsKICAgICAgICB9CiAgICAgIH0KICAgIH07CgogICAgcmV0dXJuIF90aGlzOwogIH07CgogIC8vLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tCiAgLy8gcXI4Qml0Qnl0ZQogIC8vLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tCgogIHZhciBxcjhCaXRCeXRlID0gZnVuY3Rpb24oZGF0YSkgewoKICAgIHZhciBfbW9kZSA9IFFSTW9kZS5NT0RFXzhCSVRfQllURTsKICAgIHZhciBfZGF0YSA9IGRhdGE7CiAgICB2YXIgX2J5dGVzID0gcXJjb2RlLnN0cmluZ1RvQnl0ZXMoZGF0YSk7CgogICAgdmFyIF90aGlzID0ge307CgogICAgX3RoaXMuZ2V0TW9kZSA9IGZ1bmN0aW9uKCkgewogICAgICByZXR1cm4gX21vZGU7CiAgICB9OwoKICAgIF90aGlzLmdldExlbmd0aCA9IGZ1bmN0aW9uKGJ1ZmZlcikgewogICAgICByZXR1cm4gX2J5dGVzLmxlbmd0aDsKICAgIH07CgogICAgX3RoaXMud3JpdGUgPSBmdW5jdGlvbihidWZmZXIpIHsKICAgICAgZm9yICh2YXIgaSA9IDA7IGkgPCBfYnl0ZXMubGVuZ3RoOyBpICs9IDEpIHsKICAgICAgICBidWZmZXIucHV0KF9ieXRlc1tpXSwgOCk7CiAgICAgIH0KICAgIH07CgogICAgcmV0dXJuIF90aGlzOwogIH07CgogIC8vLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tCiAgLy8gcXJLYW5qaQogIC8vLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tCgogIHZhciBxckthbmppID0gZnVuY3Rpb24oZGF0YSkgewoKICAgIHZhciBfbW9kZSA9IFFSTW9kZS5NT0RFX0tBTkpJOwogICAgdmFyIF9kYXRhID0gZGF0YTsKCiAgICB2YXIgc3RyaW5nVG9CeXRlcyA9IHFyY29kZS5zdHJpbmdUb0J5dGVzRnVuY3NbJ1NKSVMnXTsKICAgIGlmICghc3RyaW5nVG9CeXRlcykgewogICAgICB0aHJvdyAnc2ppcyBub3Qgc3VwcG9ydGVkLic7CiAgICB9CiAgICAhZnVuY3Rpb24oYywgY29kZSkgewogICAgICAvLyBzZWxmIHRlc3QgZm9yIHNqaXMgc3VwcG9ydC4KICAgICAgdmFyIHRlc3QgPSBzdHJpbmdUb0J5dGVzKGMpOwogICAgICBpZiAodGVzdC5sZW5ndGggIT0gMiB8fCAoICh0ZXN0WzBdIDw8IDgpIHwgdGVzdFsxXSkgIT0gY29kZSkgewogICAgICAgIHRocm93ICdzamlzIG5vdCBzdXBwb3J0ZWQuJzsKICAgICAgfQogICAgfSgnXHU1M2NiJywgMHg5NzQ2KTsKCiAgICB2YXIgX2J5dGVzID0gc3RyaW5nVG9CeXRlcyhkYXRhKTsKCiAgICB2YXIgX3RoaXMgPSB7fTsKCiAgICBfdGhpcy5nZXRNb2RlID0gZnVuY3Rpb24oKSB7CiAgICAgIHJldHVybiBfbW9kZTsKICAgIH07CgogICAgX3RoaXMuZ2V0TGVuZ3RoID0gZnVuY3Rpb24oYnVmZmVyKSB7CiAgICAgIHJldHVybiB+fihfYnl0ZXMubGVuZ3RoIC8gMik7CiAgICB9OwoKICAgIF90aGlzLndyaXRlID0gZnVuY3Rpb24oYnVmZmVyKSB7CgogICAgICB2YXIgZGF0YSA9IF9ieXRlczsKCiAgICAgIHZhciBpID0gMDsKCiAgICAgIHdoaWxlIChpICsgMSA8IGRhdGEubGVuZ3RoKSB7CgogICAgICAgIHZhciBjID0gKCAoMHhmZiAmIGRhdGFbaV0pIDw8IDgpIHwgKDB4ZmYgJiBkYXRhW2kgKyAxXSk7CgogICAgICAgIGlmICgweDgxNDAgPD0gYyAmJiBjIDw9IDB4OUZGQykgewogICAgICAgICAgYyAtPSAweDgxNDA7CiAgICAgICAgfSBlbHNlIGlmICgweEUwNDAgPD0gYyAmJiBjIDw9IDB4RUJCRikgewogICAgICAgICAgYyAtPSAweEMxNDA7CiAgICAgICAgfSBlbHNlIHsKICAgICAgICAgIHRocm93ICdpbGxlZ2FsIGNoYXIgYXQgJyArIChpICsgMSkgKyAnLycgKyBjOwogICAgICAgIH0KCiAgICAgICAgYyA9ICggKGMgPj4+IDgpICYgMHhmZikgKiAweEMwICsgKGMgJiAweGZmKTsKCiAgICAgICAgYnVmZmVyLnB1dChjLCAxMyk7CgogICAgICAgIGkgKz0gMjsKICAgICAgfQoKICAgICAgaWYgKGkgPCBkYXRhLmxlbmd0aCkgewogICAgICAgIHRocm93ICdpbGxlZ2FsIGNoYXIgYXQgJyArIChpICsgMSk7CiAgICAgIH0KICAgIH07CgogICAgcmV0dXJuIF90aGlzOwogIH07CgogIC8vPT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09CiAgLy8gR0lGIFN1cHBvcnQgZXRjLgogIC8vCgogIC8vLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tCiAgLy8gYnl0ZUFycmF5T3V0cHV0U3RyZWFtCiAgLy8tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0KCiAgdmFyIGJ5dGVBcnJheU91dHB1dFN0cmVhbSA9IGZ1bmN0aW9uKCkgewoKICAgIHZhciBfYnl0ZXMgPSBbXTsKCiAgICB2YXIgX3RoaXMgPSB7fTsKCiAgICBfdGhpcy53cml0ZUJ5dGUgPSBmdW5jdGlvbihiKSB7CiAgICAgIF9ieXRlcy5wdXNoKGIgJiAweGZmKTsKICAgIH07CgogICAgX3RoaXMud3JpdGVTaG9ydCA9IGZ1bmN0aW9uKGkpIHsKICAgICAgX3RoaXMud3JpdGVCeXRlKGkpOwogICAgICBfdGhpcy53cml0ZUJ5dGUoaSA+Pj4gOCk7CiAgICB9OwoKICAgIF90aGlzLndyaXRlQnl0ZXMgPSBmdW5jdGlvbihiLCBvZmYsIGxlbikgewogICAgICBvZmYgPSBvZmYgfHwgMDsKICAgICAgbGVuID0gbGVuIHx8IGIubGVuZ3RoOwogICAgICBmb3IgKHZhciBpID0gMDsgaSA8IGxlbjsgaSArPSAxKSB7CiAgICAgICAgX3RoaXMud3JpdGVCeXRlKGJbaSArIG9mZl0pOwogICAgICB9CiAgICB9OwoKICAgIF90aGlzLndyaXRlU3RyaW5nID0gZnVuY3Rpb24ocykgewogICAgICBmb3IgKHZhciBpID0gMDsgaSA8IHMubGVuZ3RoOyBpICs9IDEpIHsKICAgICAgICBfdGhpcy53cml0ZUJ5dGUocy5jaGFyQ29kZUF0KGkpICk7CiAgICAgIH0KICAgIH07CgogICAgX3RoaXMudG9CeXRlQXJyYXkgPSBmdW5jdGlvbigpIHsKICAgICAgcmV0dXJuIF9ieXRlczsKICAgIH07CgogICAgX3RoaXMudG9TdHJpbmcgPSBmdW5jdGlvbigpIHsKICAgICAgdmFyIHMgPSAnJzsKICAgICAgcyArPSAnWyc7CiAgICAgIGZvciAodmFyIGkgPSAwOyBpIDwgX2J5dGVzLmxlbmd0aDsgaSArPSAxKSB7CiAgICAgICAgaWYgKGkgPiAwKSB7CiAgICAgICAgICBzICs9ICcsJzsKICAgICAgICB9CiAgICAgICAgcyArPSBfYnl0ZXNbaV07CiAgICAgIH0KICAgICAgcyArPSAnXSc7CiAgICAgIHJldHVybiBzOwogICAgfTsKCiAgICByZXR1cm4gX3RoaXM7CiAgfTsKCiAgLy8tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0KICAvLyBiYXNlNjRFbmNvZGVPdXRwdXRTdHJlYW0KICAvLy0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLQoKICB2YXIgYmFzZTY0RW5jb2RlT3V0cHV0U3RyZWFtID0gZnVuY3Rpb24oKSB7CgogICAgdmFyIF9idWZmZXIgPSAwOwogICAgdmFyIF9idWZsZW4gPSAwOwogICAgdmFyIF9sZW5ndGggPSAwOwogICAgdmFyIF9iYXNlNjQgPSAnJzsKCiAgICB2YXIgX3RoaXMgPSB7fTsKCiAgICB2YXIgd3JpdGVFbmNvZGVkID0gZnVuY3Rpb24oYikgewogICAgICBfYmFzZTY0ICs9IFN0cmluZy5mcm9tQ2hhckNvZGUoZW5jb2RlKGIgJiAweDNmKSApOwogICAgfTsKCiAgICB2YXIgZW5jb2RlID0gZnVuY3Rpb24obikgewogICAgICBpZiAobiA8IDApIHsKICAgICAgICAvLyBlcnJvci4KICAgICAgfSBlbHNlIGlmIChuIDwgMjYpIHsKICAgICAgICByZXR1cm4gMHg0MSArIG47CiAgICAgIH0gZWxzZSBpZiAobiA8IDUyKSB7CiAgICAgICAgcmV0dXJuIDB4NjEgKyAobiAtIDI2KTsKICAgICAgfSBlbHNlIGlmIChuIDwgNjIpIHsKICAgICAgICByZXR1cm4gMHgzMCArIChuIC0gNTIpOwogICAgICB9IGVsc2UgaWYgKG4gPT0gNjIpIHsKICAgICAgICByZXR1cm4gMHgyYjsKICAgICAgfSBlbHNlIGlmIChuID09IDYzKSB7CiAgICAgICAgcmV0dXJuIDB4MmY7CiAgICAgIH0KICAgICAgdGhyb3cgJ246JyArIG47CiAgICB9OwoKICAgIF90aGlzLndyaXRlQnl0ZSA9IGZ1bmN0aW9uKG4pIHsKCiAgICAgIF9idWZmZXIgPSAoX2J1ZmZlciA8PCA4KSB8IChuICYgMHhmZik7CiAgICAgIF9idWZsZW4gKz0gODsKICAgICAgX2xlbmd0aCArPSAxOwoKICAgICAgd2hpbGUgKF9idWZsZW4gPj0gNikgewogICAgICAgIHdyaXRlRW5jb2RlZChfYnVmZmVyID4+PiAoX2J1ZmxlbiAtIDYpICk7CiAgICAgICAgX2J1ZmxlbiAtPSA2OwogICAgICB9CiAgICB9OwoKICAgIF90aGlzLmZsdXNoID0gZnVuY3Rpb24oKSB7CgogICAgICBpZiAoX2J1ZmxlbiA+IDApIHsKICAgICAgICB3cml0ZUVuY29kZWQoX2J1ZmZlciA8PCAoNiAtIF9idWZsZW4pICk7CiAgICAgICAgX2J1ZmZlciA9IDA7CiAgICAgICAgX2J1ZmxlbiA9IDA7CiAgICAgIH0KCiAgICAgIGlmIChfbGVuZ3RoICUgMyAhPSAwKSB7CiAgICAgICAgLy8gcGFkZGluZwogICAgICAgIHZhciBwYWRsZW4gPSAzIC0gX2xlbmd0aCAlIDM7CiAgICAgICAgZm9yICh2YXIgaSA9IDA7IGkgPCBwYWRsZW47IGkgKz0gMSkgewogICAgICAgICAgX2Jhc2U2NCArPSAnPSc7CiAgICAgICAgfQogICAgICB9CiAgICB9OwoKICAgIF90aGlzLnRvU3RyaW5nID0gZnVuY3Rpb24oKSB7CiAgICAgIHJldHVybiBfYmFzZTY0OwogICAgfTsKCiAgICByZXR1cm4gX3RoaXM7CiAgfTsKCiAgLy8tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0KICAvLyBiYXNlNjREZWNvZGVJbnB1dFN0cmVhbQogIC8vLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tCgogIHZhciBiYXNlNjREZWNvZGVJbnB1dFN0cmVhbSA9IGZ1bmN0aW9uKHN0cikgewoKICAgIHZhciBfc3RyID0gc3RyOwogICAgdmFyIF9wb3MgPSAwOwogICAgdmFyIF9idWZmZXIgPSAwOwogICAgdmFyIF9idWZsZW4gPSAwOwoKICAgIHZhciBfdGhpcyA9IHt9OwoKICAgIF90aGlzLnJlYWQgPSBmdW5jdGlvbigpIHsKCiAgICAgIHdoaWxlIChfYnVmbGVuIDwgOCkgewoKICAgICAgICBpZiAoX3BvcyA+PSBfc3RyLmxlbmd0aCkgewogICAgICAgICAgaWYgKF9idWZsZW4gPT0gMCkgewogICAgICAgICAgICByZXR1cm4gLTE7CiAgICAgICAgICB9CiAgICAgICAgICB0aHJvdyAndW5leHBlY3RlZCBlbmQgb2YgZmlsZS4vJyArIF9idWZsZW47CiAgICAgICAgfQoKICAgICAgICB2YXIgYyA9IF9zdHIuY2hhckF0KF9wb3MpOwogICAgICAgIF9wb3MgKz0gMTsKCiAgICAgICAgaWYgKGMgPT0gJz0nKSB7CiAgICAgICAgICBfYnVmbGVuID0gMDsKICAgICAgICAgIHJldHVybiAtMTsKICAgICAgICB9IGVsc2UgaWYgKGMubWF0Y2goL15ccyQvKSApIHsKICAgICAgICAgIC8vIGlnbm9yZSBpZiB3aGl0ZXNwYWNlLgogICAgICAgICAgY29udGludWU7CiAgICAgICAgfQoKICAgICAgICBfYnVmZmVyID0gKF9idWZmZXIgPDwgNikgfCBkZWNvZGUoYy5jaGFyQ29kZUF0KDApICk7CiAgICAgICAgX2J1ZmxlbiArPSA2OwogICAgICB9CgogICAgICB2YXIgbiA9IChfYnVmZmVyID4+PiAoX2J1ZmxlbiAtIDgpICkgJiAweGZmOwogICAgICBfYnVmbGVuIC09IDg7CiAgICAgIHJldHVybiBuOwogICAgfTsKCiAgICB2YXIgZGVjb2RlID0gZnVuY3Rpb24oYykgewogICAgICBpZiAoMHg0MSA8PSBjICYmIGMgPD0gMHg1YSkgewogICAgICAgIHJldHVybiBjIC0gMHg0MTsKICAgICAgfSBlbHNlIGlmICgweDYxIDw9IGMgJiYgYyA8PSAweDdhKSB7CiAgICAgICAgcmV0dXJuIGMgLSAweDYxICsgMjY7CiAgICAgIH0gZWxzZSBpZiAoMHgzMCA8PSBjICYmIGMgPD0gMHgzOSkgewogICAgICAgIHJldHVybiBjIC0gMHgzMCArIDUyOwogICAgICB9IGVsc2UgaWYgKGMgPT0gMHgyYikgewogICAgICAgIHJldHVybiA2MjsKICAgICAgfSBlbHNlIGlmIChjID09IDB4MmYpIHsKICAgICAgICByZXR1cm4gNjM7CiAgICAgIH0gZWxzZSB7CiAgICAgICAgdGhyb3cgJ2M6JyArIGM7CiAgICAgIH0KICAgIH07CgogICAgcmV0dXJuIF90aGlzOwogIH07CgogIC8vLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tCiAgLy8gZ2lmSW1hZ2UgKEIvVykKICAvLy0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLQoKICB2YXIgZ2lmSW1hZ2UgPSBmdW5jdGlvbih3aWR0aCwgaGVpZ2h0KSB7CgogICAgdmFyIF93aWR0aCA9IHdpZHRoOwogICAgdmFyIF9oZWlnaHQgPSBoZWlnaHQ7CiAgICB2YXIgX2RhdGEgPSBuZXcgQXJyYXkod2lkdGggKiBoZWlnaHQpOwoKICAgIHZhciBfdGhpcyA9IHt9OwoKICAgIF90aGlzLnNldFBpeGVsID0gZnVuY3Rpb24oeCwgeSwgcGl4ZWwpIHsKICAgICAgX2RhdGFbeSAqIF93aWR0aCArIHhdID0gcGl4ZWw7CiAgICB9OwoKICAgIF90aGlzLndyaXRlID0gZnVuY3Rpb24ob3V0KSB7CgogICAgICAvLy0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLQogICAgICAvLyBHSUYgU2lnbmF0dXJlCgogICAgICBvdXQud3JpdGVTdHJpbmcoJ0dJRjg3YScpOwoKICAgICAgLy8tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0KICAgICAgLy8gU2NyZWVuIERlc2NyaXB0b3IKCiAgICAgIG91dC53cml0ZVNob3J0KF93aWR0aCk7CiAgICAgIG91dC53cml0ZVNob3J0KF9oZWlnaHQpOwoKICAgICAgb3V0LndyaXRlQnl0ZSgweDgwKTsgLy8gMmJpdAogICAgICBvdXQud3JpdGVCeXRlKDApOwogICAgICBvdXQud3JpdGVCeXRlKDApOwoKICAgICAgLy8tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0KICAgICAgLy8gR2xvYmFsIENvbG9yIE1hcAoKICAgICAgLy8gYmxhY2sKICAgICAgb3V0LndyaXRlQnl0ZSgweDAwKTsKICAgICAgb3V0LndyaXRlQnl0ZSgweDAwKTsKICAgICAgb3V0LndyaXRlQnl0ZSgweDAwKTsKCiAgICAgIC8vIHdoaXRlCiAgICAgIG91dC53cml0ZUJ5dGUoMHhmZik7CiAgICAgIG91dC53cml0ZUJ5dGUoMHhmZik7CiAgICAgIG91dC53cml0ZUJ5dGUoMHhmZik7CgogICAgICAvLy0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLQogICAgICAvLyBJbWFnZSBEZXNjcmlwdG9yCgogICAgICBvdXQud3JpdGVTdHJpbmcoJywnKTsKICAgICAgb3V0LndyaXRlU2hvcnQoMCk7CiAgICAgIG91dC53cml0ZVNob3J0KDApOwogICAgICBvdXQud3JpdGVTaG9ydChfd2lkdGgpOwogICAgICBvdXQud3JpdGVTaG9ydChfaGVpZ2h0KTsKICAgICAgb3V0LndyaXRlQnl0ZSgwKTsKCiAgICAgIC8vLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tCiAgICAgIC8vIExvY2FsIENvbG9yIE1hcAoKICAgICAgLy8tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0KICAgICAgLy8gUmFzdGVyIERhdGEKCiAgICAgIHZhciBsendNaW5Db2RlU2l6ZSA9IDI7CiAgICAgIHZhciByYXN0ZXIgPSBnZXRMWldSYXN0ZXIobHp3TWluQ29kZVNpemUpOwoKICAgICAgb3V0LndyaXRlQnl0ZShsendNaW5Db2RlU2l6ZSk7CgogICAgICB2YXIgb2Zmc2V0ID0gMDsKCiAgICAgIHdoaWxlIChyYXN0ZXIubGVuZ3RoIC0gb2Zmc2V0ID4gMjU1KSB7CiAgICAgICAgb3V0LndyaXRlQnl0ZSgyNTUpOwogICAgICAgIG91dC53cml0ZUJ5dGVzKHJhc3Rlciwgb2Zmc2V0LCAyNTUpOwogICAgICAgIG9mZnNldCArPSAyNTU7CiAgICAgIH0KCiAgICAgIG91dC53cml0ZUJ5dGUocmFzdGVyLmxlbmd0aCAtIG9mZnNldCk7CiAgICAgIG91dC53cml0ZUJ5dGVzKHJhc3Rlciwgb2Zmc2V0LCByYXN0ZXIubGVuZ3RoIC0gb2Zmc2V0KTsKICAgICAgb3V0LndyaXRlQnl0ZSgweDAwKTsKCiAgICAgIC8vLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tCiAgICAgIC8vIEdJRiBUZXJtaW5hdG9yCiAgICAgIG91dC53cml0ZVN0cmluZygnOycpOwogICAgfTsKCiAgICB2YXIgYml0T3V0cHV0U3RyZWFtID0gZnVuY3Rpb24ob3V0KSB7CgogICAgICB2YXIgX291dCA9IG91dDsKICAgICAgdmFyIF9iaXRMZW5ndGggPSAwOwogICAgICB2YXIgX2JpdEJ1ZmZlciA9IDA7CgogICAgICB2YXIgX3RoaXMgPSB7fTsKCiAgICAgIF90aGlzLndyaXRlID0gZnVuY3Rpb24oZGF0YSwgbGVuZ3RoKSB7CgogICAgICAgIGlmICggKGRhdGEgPj4+IGxlbmd0aCkgIT0gMCkgewogICAgICAgICAgdGhyb3cgJ2xlbmd0aCBvdmVyJzsKICAgICAgICB9CgogICAgICAgIHdoaWxlIChfYml0TGVuZ3RoICsgbGVuZ3RoID49IDgpIHsKICAgICAgICAgIF9vdXQud3JpdGVCeXRlKDB4ZmYgJiAoIChkYXRhIDw8IF9iaXRMZW5ndGgpIHwgX2JpdEJ1ZmZlcikgKTsKICAgICAgICAgIGxlbmd0aCAtPSAoOCAtIF9iaXRMZW5ndGgpOwogICAgICAgICAgZGF0YSA+Pj49ICg4IC0gX2JpdExlbmd0aCk7CiAgICAgICAgICBfYml0QnVmZmVyID0gMDsKICAgICAgICAgIF9iaXRMZW5ndGggPSAwOwogICAgICAgIH0KCiAgICAgICAgX2JpdEJ1ZmZlciA9IChkYXRhIDw8IF9iaXRMZW5ndGgpIHwgX2JpdEJ1ZmZlcjsKICAgICAgICBfYml0TGVuZ3RoID0gX2JpdExlbmd0aCArIGxlbmd0aDsKICAgICAgfTsKCiAgICAgIF90aGlzLmZsdXNoID0gZnVuY3Rpb24oKSB7CiAgICAgICAgaWYgKF9iaXRMZW5ndGggPiAwKSB7CiAgICAgICAgICBfb3V0LndyaXRlQnl0ZShfYml0QnVmZmVyKTsKICAgICAgICB9CiAgICAgIH07CgogICAgICByZXR1cm4gX3RoaXM7CiAgICB9OwoKICAgIHZhciBnZXRMWldSYXN0ZXIgPSBmdW5jdGlvbihsendNaW5Db2RlU2l6ZSkgewoKICAgICAgdmFyIGNsZWFyQ29kZSA9IDEgPDwgbHp3TWluQ29kZVNpemU7CiAgICAgIHZhciBlbmRDb2RlID0gKDEgPDwgbHp3TWluQ29kZVNpemUpICsgMTsKICAgICAgdmFyIGJpdExlbmd0aCA9IGx6d01pbkNvZGVTaXplICsgMTsKCiAgICAgIC8vIFNldHVwIExaV1RhYmxlCiAgICAgIHZhciB0YWJsZSA9IGx6d1RhYmxlKCk7CgogICAgICBmb3IgKHZhciBpID0gMDsgaSA8IGNsZWFyQ29kZTsgaSArPSAxKSB7CiAgICAgICAgdGFibGUuYWRkKFN0cmluZy5mcm9tQ2hhckNvZGUoaSkgKTsKICAgICAgfQogICAgICB0YWJsZS5hZGQoU3RyaW5nLmZyb21DaGFyQ29kZShjbGVhckNvZGUpICk7CiAgICAgIHRhYmxlLmFkZChTdHJpbmcuZnJvbUNoYXJDb2RlKGVuZENvZGUpICk7CgogICAgICB2YXIgYnl0ZU91dCA9IGJ5dGVBcnJheU91dHB1dFN0cmVhbSgpOwogICAgICB2YXIgYml0T3V0ID0gYml0T3V0cHV0U3RyZWFtKGJ5dGVPdXQpOwoKICAgICAgLy8gY2xlYXIgY29kZQogICAgICBiaXRPdXQud3JpdGUoY2xlYXJDb2RlLCBiaXRMZW5ndGgpOwoKICAgICAgdmFyIGRhdGFJbmRleCA9IDA7CgogICAgICB2YXIgcyA9IFN0cmluZy5mcm9tQ2hhckNvZGUoX2RhdGFbZGF0YUluZGV4XSk7CiAgICAgIGRhdGFJbmRleCArPSAxOwoKICAgICAgd2hpbGUgKGRhdGFJbmRleCA8IF9kYXRhLmxlbmd0aCkgewoKICAgICAgICB2YXIgYyA9IFN0cmluZy5mcm9tQ2hhckNvZGUoX2RhdGFbZGF0YUluZGV4XSk7CiAgICAgICAgZGF0YUluZGV4ICs9IDE7CgogICAgICAgIGlmICh0YWJsZS5jb250YWlucyhzICsgYykgKSB7CgogICAgICAgICAgcyA9IHMgKyBjOwoKICAgICAgICB9IGVsc2UgewoKICAgICAgICAgIGJpdE91dC53cml0ZSh0YWJsZS5pbmRleE9mKHMpLCBiaXRMZW5ndGgpOwoKICAgICAgICAgIGlmICh0YWJsZS5zaXplKCkgPCAweGZmZikgewoKICAgICAgICAgICAgaWYgKHRhYmxlLnNpemUoKSA9PSAoMSA8PCBiaXRMZW5ndGgpICkgewogICAgICAgICAgICAgIGJpdExlbmd0aCArPSAxOwogICAgICAgICAgICB9CgogICAgICAgICAgICB0YWJsZS5hZGQocyArIGMpOwogICAgICAgICAgfQoKICAgICAgICAgIHMgPSBjOwogICAgICAgIH0KICAgICAgfQoKICAgICAgYml0T3V0LndyaXRlKHRhYmxlLmluZGV4T2YocyksIGJpdExlbmd0aCk7CgogICAgICAvLyBlbmQgY29kZQogICAgICBiaXRPdXQud3JpdGUoZW5kQ29kZSwgYml0TGVuZ3RoKTsKCiAgICAgIGJpdE91dC5mbHVzaCgpOwoKICAgICAgcmV0dXJuIGJ5dGVPdXQudG9CeXRlQXJyYXkoKTsKICAgIH07CgogICAgdmFyIGx6d1RhYmxlID0gZnVuY3Rpb24oKSB7CgogICAgICB2YXIgX21hcCA9IHt9OwogICAgICB2YXIgX3NpemUgPSAwOwoKICAgICAgdmFyIF90aGlzID0ge307CgogICAgICBfdGhpcy5hZGQgPSBmdW5jdGlvbihrZXkpIHsKICAgICAgICBpZiAoX3RoaXMuY29udGFpbnMoa2V5KSApIHsKICAgICAgICAgIHRocm93ICdkdXAga2V5OicgKyBrZXk7CiAgICAgICAgfQogICAgICAgIF9tYXBba2V5XSA9IF9zaXplOwogICAgICAgIF9zaXplICs9IDE7CiAgICAgIH07CgogICAgICBfdGhpcy5zaXplID0gZnVuY3Rpb24oKSB7CiAgICAgICAgcmV0dXJuIF9zaXplOwogICAgICB9OwoKICAgICAgX3RoaXMuaW5kZXhPZiA9IGZ1bmN0aW9uKGtleSkgewogICAgICAgIHJldHVybiBfbWFwW2tleV07CiAgICAgIH07CgogICAgICBfdGhpcy5jb250YWlucyA9IGZ1bmN0aW9uKGtleSkgewogICAgICAgIHJldHVybiB0eXBlb2YgX21hcFtrZXldICE9ICd1bmRlZmluZWQnOwogICAgICB9OwoKICAgICAgcmV0dXJuIF90aGlzOwogICAgfTsKCiAgICByZXR1cm4gX3RoaXM7CiAgfTsKCiAgdmFyIGNyZWF0ZURhdGFVUkwgPSBmdW5jdGlvbih3aWR0aCwgaGVpZ2h0LCBnZXRQaXhlbCkgewogICAgdmFyIGdpZiA9IGdpZkltYWdlKHdpZHRoLCBoZWlnaHQpOwogICAgZm9yICh2YXIgeSA9IDA7IHkgPCBoZWlnaHQ7IHkgKz0gMSkgewogICAgICBmb3IgKHZhciB4ID0gMDsgeCA8IHdpZHRoOyB4ICs9IDEpIHsKICAgICAgICBnaWYuc2V0UGl4ZWwoeCwgeSwgZ2V0UGl4ZWwoeCwgeSkgKTsKICAgICAgfQogICAgfQoKICAgIHZhciBiID0gYnl0ZUFycmF5T3V0cHV0U3RyZWFtKCk7CiAgICBnaWYud3JpdGUoYik7CgogICAgdmFyIGJhc2U2NCA9IGJhc2U2NEVuY29kZU91dHB1dFN0cmVhbSgpOwogICAgdmFyIGJ5dGVzID0gYi50b0J5dGVBcnJheSgpOwogICAgZm9yICh2YXIgaSA9IDA7IGkgPCBieXRlcy5sZW5ndGg7IGkgKz0gMSkgewogICAgICBiYXNlNjQud3JpdGVCeXRlKGJ5dGVzW2ldKTsKICAgIH0KICAgIGJhc2U2NC5mbHVzaCgpOwoKICAgIHJldHVybiAnZGF0YTppbWFnZS9naWY7YmFzZTY0LCcgKyBiYXNlNjQ7CiAgfTsKCiAgLy8tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0KICAvLyByZXR1cm5zIHFyY29kZSBmdW5jdGlvbi4KCiAgcmV0dXJuIHFyY29kZTsKfSgpOwoKLy8gbXVsdGlieXRlIHN1cHBvcnQKIWZ1bmN0aW9uKCkgewoKICBxcmNvZGUuc3RyaW5nVG9CeXRlc0Z1bmNzWydVVEYtOCddID0gZnVuY3Rpb24ocykgewogICAgLy8gaHR0cDovL3N0YWNrb3ZlcmZsb3cuY29tL3F1ZXN0aW9ucy8xODcyOTQwNS9ob3ctdG8tY29udmVydC11dGY4LXN0cmluZy10by1ieXRlLWFycmF5CiAgICBmdW5jdGlvbiB0b1VURjhBcnJheShzdHIpIHsKICAgICAgdmFyIHV0ZjggPSBbXTsKICAgICAgZm9yICh2YXIgaT0wOyBpIDwgc3RyLmxlbmd0aDsgaSsrKSB7CiAgICAgICAgdmFyIGNoYXJjb2RlID0gc3RyLmNoYXJDb2RlQXQoaSk7CiAgICAgICAgaWYgKGNoYXJjb2RlIDwgMHg4MCkgdXRmOC5wdXNoKGNoYXJjb2RlKTsKICAgICAgICBlbHNlIGlmIChjaGFyY29kZSA8IDB4ODAwKSB7CiAgICAgICAgICB1dGY4LnB1c2goMHhjMCB8IChjaGFyY29kZSA+PiA2KSwKICAgICAgICAgICAgICAweDgwIHwgKGNoYXJjb2RlICYgMHgzZikpOwogICAgICAgIH0KICAgICAgICBlbHNlIGlmIChjaGFyY29kZSA8IDB4ZDgwMCB8fCBjaGFyY29kZSA+PSAweGUwMDApIHsKICAgICAgICAgIHV0ZjgucHVzaCgweGUwIHwgKGNoYXJjb2RlID4+IDEyKSwKICAgICAgICAgICAgICAweDgwIHwgKChjaGFyY29kZT4+NikgJiAweDNmKSwKICAgICAgICAgICAgICAweDgwIHwgKGNoYXJjb2RlICYgMHgzZikpOwogICAgICAgIH0KICAgICAgICAvLyBzdXJyb2dhdGUgcGFpcgogICAgICAgIGVsc2UgewogICAgICAgICAgaSsrOwogICAgICAgICAgLy8gVVRGLTE2IGVuY29kZXMgMHgxMDAwMC0weDEwRkZGRiBieQogICAgICAgICAgLy8gc3VidHJhY3RpbmcgMHgxMDAwMCBhbmQgc3BsaXR0aW5nIHRoZQogICAgICAgICAgLy8gMjAgYml0cyBvZiAweDAtMHhGRkZGRiBpbnRvIHR3byBoYWx2ZXMKICAgICAgICAgIGNoYXJjb2RlID0gMHgxMDAwMCArICgoKGNoYXJjb2RlICYgMHgzZmYpPDwxMCkKICAgICAgICAgICAgfCAoc3RyLmNoYXJDb2RlQXQoaSkgJiAweDNmZikpOwogICAgICAgICAgdXRmOC5wdXNoKDB4ZjAgfCAoY2hhcmNvZGUgPj4xOCksCiAgICAgICAgICAgICAgMHg4MCB8ICgoY2hhcmNvZGU+PjEyKSAmIDB4M2YpLAogICAgICAgICAgICAgIDB4ODAgfCAoKGNoYXJjb2RlPj42KSAmIDB4M2YpLAogICAgICAgICAgICAgIDB4ODAgfCAoY2hhcmNvZGUgJiAweDNmKSk7CiAgICAgICAgfQogICAgICB9CiAgICAgIHJldHVybiB1dGY4OwogICAgfQogICAgcmV0dXJuIHRvVVRGOEFycmF5KHMpOwogIH07Cgp9KCk7CgooZnVuY3Rpb24gKGZhY3RvcnkpIHsKICBpZiAodHlwZW9mIGRlZmluZSA9PT0gJ2Z1bmN0aW9uJyAmJiBkZWZpbmUuYW1kKSB7CiAgICAgIGRlZmluZShbXSwgZmFjdG9yeSk7CiAgfSBlbHNlIGlmICh0eXBlb2YgZXhwb3J0cyA9PT0gJ29iamVjdCcpIHsKICAgICAgbW9kdWxlLmV4cG9ydHMgPSBmYWN0b3J5KCk7CiAgfQp9KGZ1bmN0aW9uICgpIHsKICAgIHJldHVybiBxcmNvZGU7Cn0pKTsK';

const QR_HTML = "<!doctype html>\n<html lang=\"ru\">\n<head>\n<meta charset=\"utf-8\">\n<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n<title>Подключить друга</title>\n<style>\n  body { font-family:-apple-system,'Segoe UI',Roboto,sans-serif; background:#0f1420; color:#e8ecf3; display:flex; align-items:center; justify-content:center; min-height:100vh; margin:0; padding:16px; }\n  .card { background:#1a2130; border:1px solid #2a3547; border-radius:14px; padding:28px; text-align:center; max-width:420px; }\n  h2 { margin:0 0 6px; font-size:18px; }\n  p { color:#8b98ad; font-size:13px; margin:10px 0 4px; }\n  #qr { margin:14px auto; background:#fff; padding:12px; border-radius:10px; width:min(260px,80vw); }\n  #qr svg { width:100%; height:auto; display:block; }\n  #addr { font-family:monospace; font-size:14px; color:#4f8cff; word-break:break-all; margin:4px 0; }\n  #note { color:#ffb767; font-size:13px; min-height:1em; }\n</style>\n</head>\n<body>\n<div class=\"card\">\n  <h2>Подключить друга</h2>\n  <p>Пусть отсканирует код камерой смартфона</p>\n  <div id=\"qr\"></div>\n  <p>или откройте адрес вручную:</p>\n  <div id=\"addr\"></div>\n  <div id=\"note\"></div>\n</div>\n<script src=\"__BASE__/qrcode.js\"></script>\n<script>\nconst url = location.origin + '__BASE__';\ndocument.getElementById('addr').textContent = url;\ntry {\n  const q = qrcode(0, 'M');\n  q.addData(url);\n  q.make();\n  document.getElementById('qr').innerHTML = q.createSvgTag({ cellSize: 6, margin: 0 });\n} catch (e) {\n  document.getElementById('note').textContent = 'QR не сгенерировался — откройте адрес вручную.';\n}\nif (location.hostname === 'localhost' || location.hostname === '127.0.0.1') {\n  document.getElementById('note').textContent = 'Вы открыли страницу как localhost — такой QR сработает только на этом же устройстве. Откройте адрес, который вывел сервер при запуске (вида http://192.168.x.x).';\n}\n</script>\n</body>\n</html>";

const ICON192_B64 = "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";

const ICON512_B64 = "iVBORw0KGgoAAAANSUhEUgAAAgAAAAIACAYAAAD0eNT6AABc3UlEQVR4nO3dd5xkVZ338c8591bq3NMTGDIoIEEFQcUAyLprAEXXtGtAXbPoGlfUfTZgWHF9zO6z6q4JVjGgrouKrquuCQMGgggSHMKQJnWq7q6uqnvPef44t7p7RmBCV3VX+L5fr2GGCd3Vt27f8z3pd8zw2kM9IiIi0lPsar8AERERWXkKACIiIj1IAUBERKQHKQCIiIj0IAUAERGRHqQAICIi0oMUAERERHqQAoCIiEgPUgAQERHpQQoAIiIiPUgBQEREpAcpAIiIiPQgBQAREZEepAAgIiLSgxQAREREepACgIiISA9SABAREelBCgAiIiI9SAFARESkBykAiIiI9CAFABERkR6kACAiItKDFABERER6kAKAiIhID1IAEBER6UEKACIiIj1IAUBERKQHKQCIiIj0IAUAERGRHqQAICIi0oMUAERERHqQAoCIiEgPUgAQERHpQQoAIiIiPUgBQEREpAcpAIiIiPQgBQAREZEepAAgIiLSgxQAREREepACgIiISA9SABAREelBCgAiIiI9SAFARESkBykAiIiI9CAFABERkR6kACAiItKDFABERER6kAKAiIhID1IAEBER6UEKACIiIj1IAUBERKQHKQCIiIj0IAUAERGRHqQAICIi0oMUAERERHqQAoCIiEgPUgAQERHpQQoAIiIiPUgBQEREpAcpAIiIiPQgBQAREZEepAAgIiLSgxQAREREepACgIiISA9SABAREelBCgAiIiI9SAFARESkBykAiIiI9CAFABERkR6kACAiItKDFABERER6kAKAiIhID1IAEBER6UEKACIiIj0oXu0XICKtZRb+s3e8b/YrEZF2ogAg0kEajbkBjFn8zaXtu/M7//0khTTxS/7BbniwFnIxLM0AZpfP0wgIfumvFRpEOoYCgEibMUsb+OzXjYY1SSFNwTlPtRb+3DkPafaPLcQ5A1l77xwMDRhGhyO82/1AgAeMhWrVs23CYWzjN0OI8Es+j40MeE8uNsSxwRjIx4tfA9nrbgQEhQOR9qIAILKKrMka/KzBdB6SBJLUU60vNu4mBmsMwwOGoUHLUMlwv0Ni6lXP4QfGHHxA+PXYsOXYI3Lh35gQFjaui9iwLoLU71kCsDA767lxc0Jks4Y7Nmy+I+HmOxJyBcPklOOqG+rEebh7W8pd21OSFLZNOPCQ1n0ICRbi2JDPGXJRCBeNQKNgILK6zPDaQ/XtJ7ICjFls8L2H1EGtnjX0SWic49gwOmRZP2Y5eEPMYftHbNwQc9iGiAM2RmwcjVi/NqIYQWmNBQfEBqLskzhCQ7/0kyY+/Ngb1kCenecA7C6fJ2vk0xnP9Jxjds5z0x0J5RnH1X9ImJlxXL2pzvbxlNvvTtkx7ajWPDiwEeRiQz6fBQOzGAic27frKyJ7RwFApEWsDW2mJzRq1ZqnWvO4FEwEQ/2WA/eLOGRjzDGH5jj84IijD81xv/1j1q6xlIayDxAThvi9h4TQmHtwSfg8jd50w65T/eYefm93ls7rL/3NXfMAhMYcm/1GLvtkMQthxM16dkw6brwzYdPmhJtuTbh6U53b70655c6E8WlHWvcYC/mcoVgwRDabwvAaJRBpFQUAkSaxdrGhTVOYr4YGHwOlouHQ/WMecGiO44/I8eAjcxx1WI5DNkahoY+zyf7EQ53QcCaLDfE9Lf7b20a9VXz2n4XQsCQoWJMFhCgbUYgWv850znPnlpTrb61z5Y11rrihzvU317nptoTyrMOlkMsCQS5eEgjczkFERPaNAoDIPjIma/QJw/mV+azBB0YGLfc7OObEY/I86oQCxxyW45hDY/pGssa+MYSejQg0Vu431gPsS6+9XTUCglvSk7fZtSNnIJ9NLaSQzDpuvC3h+lvr/OyqGj//bZXf35ywfSJdCASloiHOVi85p9EBkX2lACCyFxqNPkCtDrMVh0+hVDIcc3iOk47N88jjCzz0mDxHHBwTD2Z/udHYJ6EhbDTwSxcA9pqliwB9tmshskDBhGBggTnP5rsSfvP7GpddVeMX19S4+voak9NhoUCpZCjmDTYbHdD6AZE9pwAgshuNuXznYb7mqVTCfPWGsYhTH1Lg1BMLPPzYPCcclScaaqQDD1VPmm2b6/XGfk95siH+bBohtoQRgkIWCCqe6zbV+eXvavz0yir/e/k8m+5ISRJPIR9GBxo7F1KFAZH7pAAgcg8avdGlQ/txbDj8gIg/eXiRxz+qxEOPznHAQXEY0q97mPekyeK/b2x5k+VZOu8fW6CYTRsA5S0pv76+xncvr/Ktn1S4blOdSsUT5wz9JUMcaWRA5N4oAIhkFob3s57+XMVTLBiOuV+OJz66xJ8+rMCJR+UZ3BCF1qjqcVWP89n2PjX4K8K5xWmUKEcIBLEhnXJccUONy66scckPK/z62hpTZbfTyECqNQMiCxQApOdFFjBhTn9mzhHZ0NN//KNKPPfMPk46Ok88ZMMK/XlPWg//bumqf1kdPltciIcoAkrZ+oGK57qb63z1uxW+8t05fn9zGBkolQylQlhl6VLtJpDepgAgPWnpEP/MnCdJPfuNRZx5aok/f2yJU48vMLguCo1+JZvLX1LIR9pPY/2A8+G9NdlUQVp2/PLaGl//YYUv/0+Fm25P8M4z2G/JxYsjCiK9RgFAeorNytPOV2F2zlEqGE5+cIGzz+zjcY8qccCBcRhbnnOkdc3ld7LGFsGlIwPlrSk/uqLKBV+f5Xu/mGd8wlEohvUCaOGg9BgFAOkJkQ09xLmKpzrvOfTAmDMfU+J5Z/Rx8oMLYZV5xZNWw7eDhve7x9KRgTgHlMJOjRturHHxdypc/J05rr6hhrWGgb6wcFBrBaQXKABI1zKE3l+SQnnWEUeGE47O8xdP6OO5T+hj/UEx1D1+zuOcGv1e0DhrwBiwRQNFQ3XS8ZXvV/j8pbP88FdVyrOOwX5LPqcgIN1NAUC6TmN+v57A9Ex4mJ96UoHXP2+Qx5xUIBqwMOtJa36nwj7SWxrbC6MYGLBQ91xzfZ3/9/ky//n9Clt2pPSVwg4C57SVULqPAoB0jUbDP1/zzM54RoYtf/nEPs75i0Ee+IBcqEM/60hSFg6bEfGEHQHWgOkzEBnuuD3hgktm+fiXZ7jt9iSsE+gzOq1QuooCgHS8XRv+ww6K+csn9vG8M/o55rg81Dy+4nFkW/5E7sXCwsGCgT7D1tsTLvrWHBddOscvr6lSyId1AiouJN1AAUA61k4N/6znkANiXvr0AV769H7WHxiHPftzGuaXvdfo6Ud5AwOG2pTjC9+e4yOfK/Ora2uLQUBbCKWDKQBIR4qjULinXHYccmDMS54+wMue3s/6A2KY9SRVv7DlT2RfNc4UiCNg0FIvOz6/JAgUC2FqIE21WFA6jwKAdJQogjSFqWnHfusiXv2cQV76tMWGP615reaXpmusE4iyIFArO77433O87zNlrrquRv9gOJUwVXVB6SAKANIRGvv4p8qOoX7Lsx7fx5teOMT9j85BWQ2/rIydgsCQZXpbyocvKvOJr85y650JQ4M21BFIV/uViuyeAoC0tcY8//Ssxzt48mkl3vmaYY45Jg9VTzLniSI1/LLy0jQ7jGjAsu2uhHd/oswnvjLDTMUxPBjmnrRQUNqZAoC0pUYRn8YCv1NPKvKP5wzxJycXQ8nWOY+xYeuWyGrxPgSBOCsqdN3va/zzJ6f53DfnsBELCwW1PkDakQKAtJ3GIT1TM46DNsS89SVDvPQZ/cRFiyuHLpUW90k7Wdg10Gcghu/8oMLffniK31xXo68U1gckmhaQNqMAIG1jYbh/xlPIG172jAHe8pJB1m2IYcaFIddotV+lyL1rDPnbAUt93vGJr8xy/r9PsXlryuiQpgWkvSgASFtY2NY34zjlxALvP3eUk04sLK7sj3Qin3SOdMmOgbvuSHjLByb53DfmyOWgv6TRAGkPCgCyqqwJPf+Jace60YjzzhkOw/15Qzqjlf3SuRZ2DBQMFOA7P5znTe+b5OrrawwP2YWpLpHVogAgqyaOoFL1VKvwpNOKvPeNI9z/qDxMu4XT+UQ6nfehWmA0ZJmeSHnbv07x71+eZb7mGRo0JMlqv0LpVQoAsuIac/07Jh2H7R/znjeO8Iwz+6AOacVrnl+60tJtg7/6dZU3/PMEP/5NlZFhizUaDZCVpwAgKyqKwjG95WnH857cz3vfNMKG/WPclFb3S/db2C0wYEhrnn/+xDRv+/g0xsKA1gbIClMAkBUTxzBV9qwZtLzt1cO84tkDkEBS8cTxar86kZXjHBgLZtjyvf+t8Pr3TPLbG2usGbF4HTAkK0QBQFrOWsDDxITjTx5R5OPnreH+R+Rwkw5DeBCK9JqFg4aGLOXplDe/d5KPfnGGgQFDIafRAGk9BQBpqTiCuXlPmsI/vnyIN79kiCg2JLPq9YvAkrUBJcOXvznH6949wd3jjpEhLRCU1lIAkJaJ48WFfv9+3hoee3oJprTCX2RXC2sDRi2bbqrz0n8Y5/u/mGd0NJyCpSkBaQU9hqXpGnv7d+xwnHVqiZ99dgOPPbVEssPhvRp/kV0ZExbIJuOOww+K+c4n1vHmFw9RnvHUEk+snTHSAhoBkKZqHOCT1OG8Vwzz1lcMQQrpfKu39+2uWpBuc+kMCwsEhyz/+c1ZXv3OCbZOOkYGDXVNCUgTKQBI0+RimCh79huNuOBdYcjfTTpoWq9/10Z+ycZpv5tN1DutNNz1xehbQNrLwimDo5ZNm+q88K07+PGvq6wdsySJ7lhpDgUAWTZDmO/fviPU8f/M+WMcfliOZNItY6Hf0sbeZw28z35kf2ZzLDTmUR/3PgrgIZ3Lfu3A1Rd/P+xDyALCLp9TZJUlCcQDhpmK52/On+DjX5phdI3WBUhzKADIsjR69hPjjpc/a4D3vnU0FDSZ2ZdV/o0GuHGAugu/Z3JgC6GRj0oQ9YOJw++Z7JPYHPcZABqNvk/AVcPP6SyklRAOXBV8PfxdGgcQ2MV/L7JKXAo2DxQM/++CMm947yS5vKGYR1sFZVkUAGSfRRaq9VDL/4PnjvCq5w9C1eNqYPd4vn9po5/18k0+NPbxIMRDEA2EJ6CJsr+f3bLeL/6apb++p89hFn9tlvwaDz4FV4N0BpJpSMohFPgai6MDCgOyerzPoumw5Xs/qPD8t+5gy4RjdEjrAmTfKQDIPokjKM95xoYs/+/vRvnzJ/XjJhxmaft6n5Y0vvjQwMfDkBsLP9tC1uD7JaMBu96q+3pM4D19nEav32SBoArJFNR3hJ9dIwzsEkJEVlCSQLzG8ttrarzk73Zw+bU1xkas6gXIPlEAkL2Wi2FyxnPg2oivfnAtJ5xUINm+p/P9jYY/AWzo4RfWQ24N2CILDfBOPfqVOg946ecziwHEzUN9HKpbwwgBLpt6UBCQlZckEA8ZpiYdT3vNdr7/y3nGRixpqrtR9o4CgOyV3JLFfhd/cC0b1kZ7ON9vCMP8aWg88+uhsCEEAGzW6Lslf7cdNL41bBYGXAgA1S1Q2xpCjInCn+vRKysoTSHKG9IIXvfOCf7lc2VGx2yYKtCtKHtIAUD2WBTB+JTnrFOKXHD+GCPDlnRud/v7l/T4bQEK+0N+bVjIB0t6++3S6N+b7DWa7ItNZ6G2Hap3hukCjQjICnMu3I6maHjreyd534Vl+koGa7RDQPaMAoDs1tJtfn/97EE+/LZRmPe4+u7295vFXnJ+PZQOBtsHpFnD3/jonST7djEREIGbg8pt2YhANrqhECArxGfbAaMxywWfLfPi8yYYHDAYEwKCyH1RAJD71FjUN7Hd8ddnD/Lh80ZJZz3mPuv5N4b7HeTHoHQoRINLhvk7rdG/N40tgxGkZajcArUdS3YN6FtLVkY9gdyY5YLPz/BX/zBOXwkKOUOqECD3QQFA7lVjKLEy7xfK+rp5j/H3tdLfhP30tgh9h4ee/8Jq/25p+HflF3cH1LbC3KawcNDkUAiQlZKkEI9YvnbpLOe8Y4KJGUdfyZCqVoDcCwUAuUeNxn9m1vPJ89bwgrMHSLe7hYN+7pVPQqPfd78QAnyj6l63Nv4NjamBXGj85/4QwoDRmceycpIE4rWWK35V5YxztjE56+grKgTIPdO5bPJH/qjxf84A9a2OyN5b499Y/Oah7/4wcExoCH2dnYvwdLNGDYF6+NoHjgnXYtfyxSItFMdQ3+Y44fgCl350HSP9lrmWH8QlnUoBQHZyT41/Mu7I3WtHdslCv8EHQfGgbI9/rzZ6S3Y9FA8K18RE2TXpxeshKy2Xg2TSccKDFQLkvikAyIJ7a/zv/SzyrMcbD8HgCaGC30Kvv9c1rs1wdm2GdG1kxcSxQoDsngKAAPva+CdZA3ccREX1cv9Ido2iYrhG8bCukawYhQDZHQUACXuG96nxHwoNm4m7fJX/cpjF+gCDx2UjAQoBsjLuMQRUPJGe/IICQM8zhABQmd+XYX81/nvmnkKApgNkZewUAv51HWuGLLVkd0W8pBfoFuhxcRyK/Lz9FcO84OwB6jt21/ini8P+avz3wq4hYFjXTlZMHEN90nHCiQUuOn+MuYrHuTD1J71LAaCHRVEo7/uaswc59xVDe3CinwvH9g4co8Z/nywJAQPHhGuJSrXJysjFkOxwnPboIp9+2xpmZj3uPot6SbdTAOhRcQwT056/fvYgHzpvFD/vicweNOcDR4dDfdT476MsBNhCuJYiKyiOIZ32PP/ZA3zyvDVU5n0o973aL0xWhQJAD8rFsGOH48mPLvLht2W1/Xdb3jeB0mEQj2gR27I1FlGOhGuq6ykrKIqgvsPxgrMHePsrhpnY7rQzoEcpAPSYOIKpGc+pJxb49PljuEo42Ge3tf3zG6B4oBavNU12XYsHhmur6yorKI4h2e449xVDvObsQcan/W6m/6QbKQD0kMhCec6z/9qIr3xwLWuGLex2NbADWwoH+/huOsmvHZhwTfsOD9dY6wFkhRggMuDnPR86b5QnP7rIjh33VfFTupECQI+wBqp1WDNo+eoH17J2bUQ653fT+Gfz1aVDwsE+aqBawIVrWzpE6ypkRZns1G5X8Xz6/DEe/ZACk2V/H7uApNsoAPQAk/1nvur5+N+v4SEnFUhmdlcRLJunzq2BgoaoWyebCihsCNda6wFkBVkL1GHNqOWz7x5j3YhlvqYaAb1Cb3MPiGOYGHd85NwRzjqzj/put/stUTwQNUgrwWTXWmRl2QjSsueQQ2Iu+dBanAN3n+uCpFsoAHS5XBz2+r/iWQO88vmDJJN7Ms+3pPefG1WvtOUa13tUowCyKqIYkrLnpIcW+ehbRpgqOxUJ6gEKAF0simCy7DnlxALve+soLtvrv2cMFA9ADdFK0jWX1RNHkEw5XvCcAV73nEHGp+6rKqh0AwWALmUNVGuwftTyH+eP0Vc0UN+TYb0lp/yp97+ClowC6NRAWSWRCdMB73vLCH/6sCKTZZ0e2M0UALqUB+p1z0XvGuOQw2LSWY/d429kD4X16PZYDTa79n61X4j0IGMIdUE8XPSeMQ7eL6JS1aLAbqW3tQvFEUxOhgN+TntMiWTSE+3x/t6s3n9uVNvSVly27TI3qnMCZNVYC64K6/aL+NR5a0gTj1ce7UoKAF0mjmB82vOU00uc+4oh0qm9WPHfKEwTD2vf/6rJ6gLEwyq8JKsmiiCZ9jzm9BJvf8Uwk5NaD9CNFAC6iLUwV4VDN0b823lrIAk1/veOh9wYanhWk8neA3W7ZPXEEaSToVzwU04vhXLBCgFdRQGgy6SJ51PnrWH9xgi313N3PhxVGw+o97lqGqMwA+G9UAiQVWQ8kHj+7bw1HLpR6wG6jd7KLpGLYWLC8baXD/OY00sk03u7ejerC2pLqku/6nZ9HxTEZHU01gOs3xjWA9TqWg/QTRQAukBjv/9jH17kjS8ZJJ1yRPvyznoH8aB6nquuMRIzmI3EiKyehfUAjynxprMHmZzWeoBuoQDQ4YyBegKjg5ZPvG0Nudjs5njf3YhKTX19sgx6L6RNRBbSacc7XjfMKScUmJ71+9bJkLait7DDRRbK047zXz3MoUfkwn7/fX5XDUR9qPffDnz2Xmj4X1Zf4+TAKDb8y1tGyceGVOcFdDwFgA4WRzA+5Xj+k/t58bMHSCbdXuz3vzf6jm4fei+kfUQW0lnPg04o8N7XDTNV3sepRmkbevs6lDVQqcIhG2Ped+4Ivu6X+WZ6MLmwB9171PisJhPeA1sM74lGZKRNRFGYCnjF2YOcdaq2BnY6BYAOZSxUq54PvHGEtfu05W9XPnxQLQBsE9lCQGPR+yHtxPhQsPKDbx5l3YillmgqoFMpAHSgOIKJac9Zp5V46pl9pFPNPLBDjU370Hsh7cdaSOc8hx2V480vGKQ87XRgUIdSAOgwxkAtgbXDlvf+zTC+psF6EVlZUQzplOPVzx/klBMLTM9oV0An0lvWYSIL5bLjXa8a5vAj87j55az6FxHZe4ZwamC+EHYFFGJDqgGrjqOmo4NEFqZnPac8pMALn9lPOuX24ojfPaXv4vah90Lal7WQznge9JACr3zmAFNTKhDUaRQAOkjqoJDtw41jg/HNHP7Pan6mFS08W3XZgsy0Et4TfZtKm7IW0rLj7181xHFH5JipaESyk+it6hBxBFMznlc+c4AHPaSwzII/90UNf/vQeyHtzRgggcERyzvPGSZNtCapkygAdABjYL4GB66PeOtLB3GzrnWNf1pB38LtwGTvhUKAtLdQG8DzlDP6ePwji0yWVRugUygAdIDIwuys4x9eOsTo+iis/G9VG+3mW/SBZa/pvZAOYQCfwDvPGaavaEjS1X5FsicUANpcZKE85zntpCJ/9Yx+3IxvwcK/BgNJGR0F3A5c9l5oNEban7Xg5jzHn1Tglc8YYGpGowCdQAGgzXnApfBP5wwRFw0+bVWT4MFEkM5lQ8/67l09UXgP0rnwnmgaQDqAteBmHX/70kEO3hAx38qRSmkKBYA2Ftmw8O+s00o86uQiabmZFf/uiQFfg3Q2+85Vw7PyfLj26Wx4LzQCIB3CZI+PkQ0xr/nLAWZndVhQu9Pb08ZSB4N9hne/Zji0Cyv1iesTqOFZTSZ7D0Q6i43AlR1//fxBTjw2H7YF6lHSthQA2lQcwdS04zmP7+OIY/KkcyuxvzabBqhPgquh22M12HDt65Ma/peOYwgHBeUHLG987iBV1QVoa3pr2pAxUKvDfmsj/uaFg/h5H2rzrAgLrgLJlAoCrbisAFAyFd4DfXtKB2qMAjztiX2c9tAi5ZbVLJHl0tvShiIL5RnH6547yOFH50lXYxitthVNA6wGk117kc7UGAUo9Bn+6ZwhvPoQbUsBoM00iv4csn/MS57ejyuv9FGbjWmAcUjLaDfASorCNa+Pa/hfOloUQVr2POrkIk94ZFGnBbYpvSVtplH055XPGGBs/7i1RX/ulQlVPebv1DTAismG/+fvDNdeoy/SDSy86fmDWKOnSDtSAGgjO/X+n9GPb1nJ393xYOIwFL0wCqBv39bxLPT+a1vDtdf1lg4XWXAznlMeqVGAdqW3o41EFmZnFnv/blULaew6CiAtpd6/dCEPYDQK0K70ZG8Tjd7/YQetdu+/wYPJQfXubE5avdLWyEZb6uPhWpscus7SLRZGAR5R5IxHhx0BGgVoH3or2kRj7v+5T+xn7ICYtJ3KaFZuAe9Qz7QVTLi2lVtW+4WItIQHiOCcZwyQpitZ0Ux2RwGgTdRTGBmyPO+MPnzbFM/IdgQkUzC/WaMATZf1/uc3Z3UXtNZCuo+14Gc9pzy8yEOOzjO7IkXNZE/obWgDcQTTM57nPKGPo47L49qqfGY2FVC5Feo7FAKapjH0vyNcWw39S5cyhAPNSsOhOmCt7ttndLPHKQC0gSQNNf9f8+wBfK0dvzmyA2pmbwBXJdw2aqz2nSdUXKyGa6qDl6TL2Qh82fG0J/Tx4CPzzFZoo05O71IAWGWRhZk5z2NOKnDkUfk2Gv7fVdZgzVyXNVj67t13JlzDmeuWBCqR7mWANIXCoOUvH9dHdX61FzkL6Mmz6jwhBPzN8wYxtp37gdmQdTIJszdm89WyT0wUrmEyqSkV6RmRBT/neMnT+zlk/5j5dlro3KMUAFaRtTBX8Zx4dJ5HnlTAz7X7FpnG1sA7s6FrhYC9ZqJw7ap3at5feoox4aDLsf1jnnp6idmKa/PnXffT5V9F1kB13vPsJ/QRD1jSdLVf0Z5QCNhnavyl1xnwdc/ZZ/RRyBlSfQusKgWAVbJQ9veAmL98Yh9+tpPS8L2FAH03/7HsmqjxF8mmATwnHF/gz04uUlZ54FWlS79KIguzc46nnl5i3YGrXfZ3X+wSArBod8CustX+WDX+IhnnweYNL3hSP96pMNBqUgBYJamDUsFw9hl9+FqnfhMsCQHlq8Ih4FrUlskWTfo0XBs1/iJANgow63jCo4sccXCOSrXTOj/dQwFgFTS2/j3iwQVOeHABX+nkYbAsBCRTUL4yq2iXW/yzntMY8r+na9KL10NkZ8ZAWoeBdRHP+NM+KnOdNP3ZXXTZV4OBNPU8/8x+bMHg3Gq/oOXKertpBcpXZ2WDox4sbesXv+75zeFapBWNiojswhqg6nnuE0sMD1qSjlgA3X0UAFaYMVCrw4Y1EU98VAG6ZitM1vhhYO4mKP82a/x6YTRgSa8/rYSvfe4mQsGfXgtBIrtnLbiK5+gH5DnpmDyzHT0K2rl0yVdYWPznefJpJdYfmCPtqvmvJQ1hfRymrwx17hu/t/TvdIUlXy+Er3X6yuz45G78ekWax3kgZzj7zD6SpFPXQXW2eLVfQK/xPqTfZzy2ROg1r/YraoVsSoAUKpugtg2KB0BhA2EjcBr+Tsd+8dlrbwztV++C+TsgLWdTABryF9mdyALzjic+qsjGdRHlOU8chWekrAyNAKwgY6BSg8MPiHnE8QVoq1P/mq3RSOYgnYXZ34eh8foEi41npx2Cs7ThN+FrKf82fG3pbNbr77SvSWR1NCoDrj8g5tHHF5jr6udhe1IAWEGRhUolJN7BdRFpvZuG/++NB2OzaYGswSxfCdW7s22DufDnjb/bdhrD/NnX4NPw2stXLgaaha+hHV+/SPtyWamMZzy2L3T9u/552F40BbCCUgfFguH5Z/ZBz815+cWh8WQGkuvBFiG/LvyIBwh51IF3LDamy79IjSHFPQtbSz6vaRQ3cuE117aFH25+yZ+rx99t9u5+keWILDDnOfPUIvc/OMfmrSmFnKYBVooCwAqxBmbn4UH3z/HAo/Mdvvd/Xy0piwvgazB/WyiSEw1Cfg3kRsH2LYYF74GlgQD2NBQ4F/6NzYUL7ROPc54oavz7XT+mXTzq2KdhWL8+AbXxML/vkyVz/I1/rydVt2hsx7XZ+k2fhB5q732frpxGTYD+tRGPfViBj148Q19B2wJXigLACrEWajXHGY8ukR+yJBOOuGfP0Vnay84K5CSTkEyExjUagHgQ4qHwa1vYudH1jYb33htgl4Ltj8FAeXuV1HlGRvNEhRg/k2KMWWzsITT4bh7SGUimISmHX/uEhe18C8V81Oh3G+fAlgj3y3gYrRsZgSgPfmbJLJU0nwGc56mPKfGJ/5zF6dtrxSgArBDnIY4Nf/qwAiRew4sLGqMCSxr4ZCoEgkZAiEoQ9YUwEJXC1IGJsx+NFLV4QVMH0bDh6ivG+dBnbuGaG2ZIU8/BG4u86FkH8aQnrMXN1jDpPMZVQkOfzoU9/L7O4mK/RqPfeJ16MnWj1IVb6+rfeT70ecc1mxxpCgdvMLzoLMuTHmtxc+EO0/dt81kDzHsedlyejesidkw5crGmAVaCAsAKaJz8d9j+MQ96QA7mtdr1jy35bjdLb8s09MaTqcYfZmO0JnTZGgEgHgQMSeqJRy0Xf6nKue+9nWotoa8YgYGtO6pcdsU0L/9Vibe/GtxcHXwjjGXD/zt9bjX63S5JIR6Biy9xnPuRlGod+gqE+2XCc9nVKS+/1vP2v45wFcJSFn3vNpUx4OowvC7i4cfl+cr3KhQGdVTwSlAAWAGRhfl5x5+d3M/w+ph00hH17PD/nthlbt5YYMkF89kEYTK9+HfrO0jTMGvw5S84Xvf+lP6+mL5ijjQbU8z3xQwaz0cvnscnEe94bUxagYUlAWrwe8rC/XJJdr+UoK8YRgQA8jEM9sFHv+zwDt7xmijcL6v7srtSY4T0qaeX+PJ355SyVohmtlZAGFA2nPGoYrjTdW/vpV3n/LO5+8aCPBPjfI5oIMdVV8e86V8s/X05ogiS1OOzZQOp8yQprB8z/Ot/Oi78ako04ElTNfy9xrkwq3TVVZ43fSQ0/uF+Ycn9Qna/wL9+1XHhVx3RQAgO0lyNokCnn1hg3WhEPVEGWAkKAC22UPt/zPKQo3NQ1fB/84SG2+PBempVz7kfSUidJ478vR6ylKawdhje/umUm28KMwmdfyCT7CkPYKFWg3M/kpI6iKN7vwd0v7TeQlGgjTEPOiJHRdOkK0IBoMWsgbmK57QTC2w8KMbVlGybzaVgB+DSH3iuuskz2Lc4jHtPvA8P/JkK/Nt/ppi8Fhz1Et0v7ck5iEqGs04rkWih9IpQAGgxY8J+9NNOLEJktMWlyTxgI6jOwMe+llLIs0fXOElhqB+++kPHphvC5gL16rqf7pf2ZQxQ85xyQp6+or3PUCbNoQDQYqmDUtHysONyUNewVrOlKZh++O8fe668wTOwFw/mXARTM/Cpr6egXl1P0P3SvmwWAI44NMchGyOqGi1tOQWAFrIG5qpw7OExxx6Zx897rK54U1kDOPjmZSnW7t1DOXVh1ff//toxuwMilSDterpf2tdCVcA1EaedWGC+6lSFscV0eVvIWqjXHA87Nk9hyOK0eripvAebh213wS+u9fQV92w4d+m/L+bh1rvhl7/zsJf/XjqL7pf25wEMnHJCIRT9XO0X1OUUAFrIZ/955PG6mVshdUABfnKVZ8sOyO9Dj8yYML/7379w4btBb1LX0v3S/qwFqo6HHptnaFBnArSaAkALJSkMDVoedmweak7D/01msv9c/juHN/tWXsE5KOThihscyUxYICbdSfdL+7MmnBF2yEExRx4UM19D66ZaSE1Si9is/O+RB8UcclCM143cdDaC+gxccaOjkNu3VdnOhwf6zXfC5jvB5LW6u1vpfukMLoX8oOWkY/PU1XFqKV3aFrEWalXHScfmyQ9q/r/ZnA/n9GzbBndszYZz9/FjxRGU5+D3t3mINarbjXS/dI7G1OmjNHXacgoALeIJ84WP1mKWlvAeiOG2bZ7JmfBQ3tcV2YawPWzT7R6W8XGkfel+6RzWAjXHw4/NMzykdQCtpADQIs5BsWA55rAYEu3/bzbvgQhuvM2TLLNuuPehDvz1t3lItfe4G+l+6RwGoA4H7Bex/9qIWl3Tp62iANACjfn/ww+IOOLQUP9fD4kWMLBtojnnK1kL2yY9PtFZTV1L90tHMCaMsJRGLCcenada0/OzVRQAWiAcAOR5wKE5+kfC/L9u4OayBqjDNZsccby8YVjnoZCDm+/0lCfBqsBL19H90lnCiI3h+KPykCoAtIoCQAsYAy7xPOiIHMSq/98yJju6tUkfznmI9KDpXrpfOoYxQOJ50BExVs/QllEAaAEPmMjw4CNz4JReW8FYqM7BlvFQo325z4fIhpXdd48TFnY140VK29D90lmMAbJR1DXZQkA9R5tPAaAFwslhhmMODwcA6cZtLu/BRDA/C3eP+/BAX8YTuLGoazr7eFrZ3V10v3Qea8DXYf36aPFgoNV+UV1IAaDJrIFaHQ7eEHPgxgivG7dljMm2czXp49ns40l30v3SWVwK+X7DcffLUU/UkWoFBYAmaywAPHT/iNKgxWvoqqWa3fNST6676X7pHB4gMhx1aA6vhYAtoQDQZMaAS8PclRYAiojsG2OA1POAw2JsZLTOogUUAJrME4b8739wvNovpSc0u1OgTkZ30/3SOQxACoftH9NXNOE0R2kqBYAm8x6i2PCAQ2PtX20x72nqQ6HZH0/ai+6XztLYCXDoxoixYbvsCo7yxxQAmqhxVviaIcth+0faAdBC3kMuD4N9oezyci9z45S3wT6gCR9P2ovul85jDPgE+oZt2Amg52nTKQA0kQHqCWxYE7F2TaQyoS2y+GCAw/Y31JbZMzAGkgTGso+HehpdRfdL53IOckXDYQfEpKmep82mANBEjR0AB+0XURrSDoCW8yFwNUvqQg1y6VK6XzpOYyfAkQdrJ0ArKAA0mXdh0QpW1cFayWXHux5zmAk9g2X26GoJHLqfoX849Bb1oOkuul86kzGA8xyyfxR2Auih2lQKAE1kDPjUc+CGCGLdrC1nYN2IWXbSMoTe3NgQxHnt7e5aul86k4OD94vCWQ6r/Vq6jAJAE3kPNjYctCHSDoAWC3uE4chDDFHMsuotGANpAkcdYmGZH0vak+6XzhQOBYJ1o5aRAbvs0RvZmQJAE3kAAwdvjEDbg1rKACRw4DrDQGl527E84Xz3Q/dH71uX0v3SmUItAM/+ayMGSqoF0GwKAE1iTFgQNDJgWTdqQStWW8pk57sfuAH2G4N6PTvzfR84B6UCHH1IWNG9rx9H2pful87lHeRKhv3WRiSp13O1iRQAmih1MNhnOGBdBDq8oqUagaswBA883FKt79vQoDFQrcNB6+GwAwzs48eR9qb7pTOFdVVQGrBsWGOXvYVTdqYA0ETOQX/JgFarrgjvAQsnHbPvK7utgWoNjjvcUBoJc7t6wHQn3S+dbajfYvRcbSoFgCaxBqp1z5EHxwyOWm0NWgHWAjU49cGWkUGo78uebBMahsc+NFr4tXQn3S+dKWzhNBx/VA6nxdVNpQDQZPM1r4VBK8QacFU47DA4/ghDZR6ivbijQ+Em2LAGTj3eQHXv/r10Ft0vna1SVdpqNt2+TeQdHH5ADJH2q64U58AU4HEP3/t5XWtgbh4efoxh7f6Q1jRq0+10v3SeRjGgww+IVQyoyRQAmsQY8M5z+IE5rQFYQZEFPwd/frrlkP1gfi8eyh6ILfzVk5TYeoXulw7l4PADYyJd+qZSAGgyDVOtLGPA1WDNRnjBGREzlT0blo0slGfh9BMNJ59kcLMazu0Ful8613zVqw5Ak+kWbhJPeLiMDesQgJVms17dc8+w7L829Op2uzfbhG2b5zxdJUZ7je6XzmIAHAwPGEp5o8qLTaQA0CTeQxQbHnRErDLAK6zRqxtdC3//wtCrM/dxZ+di2DYBLzrT8vATDal6cz1F90tnCUWcPPc/OGbdqCXRDqum0W3cZImGqFZFFEE6A097kuWVf27ZOh4e3Et7dgbIx7BjCh79IMPfvSLC7UnvT7qO7pfO45y2XTabAkCT6eGweqwJD/Xz/jriFU+z3LU9HNtqbfjhPNy1A04+1nDBO2NKOUC9iZ6l+6Xz6No3lwJAEzkHSYIOAVglxoQb2lXgnX8d8YE3RKwdMczNw8wc5HPw6mdaPvuumKFSGAa2+g7oWbpfOovPnq8KAc1jhtceqkGVZTIm9BZia/jpZ9Zz1BE53LzXaMBq8dmizAGY2wHXbPIkKdzvANhwoIF5QqVGPcwFdL90AG+g6uC0F27lqhvr9BVDh0uWJ17tF9At0hTGhgz7r7NQ14lVq8qEQZi0DH198LATs3ejDm4mBDY9zGWB7pe251MoDobn6y+v9fQX9YRtBgWAJtIUQHuJbHhwuNnw/9ZoCFfune6XNqcpgKZTAGgy3ZztxYTDGUX2iO6X9qbna3Mp34qIiPQgBQAREZEepAAgIiLSgxQAREREepACgIiISA9SABAREelBCgAiIiI9SAGgyVRXWUSkNfR8bS4FgCYyRueEi4i0hJ6vTafL2STWwHzNMz3rwSqpiog0izGQZM9Xq+dr0ygANIH3EMewbcJx020J5Axed6iIyLJ5DyaGcvZ8Lej52jQKAE1kdHiIiEhL6PnafLqcTaZkKiLSfHq2Np8CQJPlcqv9CkREukw2zaoRgObS5WwSY8A5uPmONKwIFBGRZfMAOcOd2xxTM54oWu1X1D0UAJrEAC71bLo9CbsANFwlIrJs3gMx3LE1ZbLsiPR8bRoFgCYrFdT7FxFpKg/FPOr9N5kCQBMZAzumHPgwIiAiIk2QPVud07O1mRQAmsR7MJHh6hvqUPcY3aUiIsvmPRAZrrohIU30bG0mBYAm8h4KeUDDVCIiTaXp1eZTAGgS7yGfCwtVKmWHibRQRURkuYwBUs8fbq9jrKoANpMCQJN4II4Md2131OY8RldWRGTZDICH2+5K9VxtMl3OJjIGktRTntOBQCIiTWGgXvVUqjoIqNkUAJrEe8jFsHXCcfOdOhBIRGS5vAcbQ2XacdNmHQTUbAoALTBZ1l4VEZHl8gAWpmc9Ne0AaDoFgCayBtLEc+0fEoiUVEVElsN7IGe4+c6EbROOXKzF1c2kANBkxsDkjAMNAoiILJ+ByWm32q+iKykANFGjYMW1m+rgNFwlIrIcjWfqdTeHIkA6Z625FACayAO5CLbscFRntRVQRGQ5DICD27ZoC2Ar6JI2USgGZNi8JWF6MsVovkpEZJ8ZC67uueHWOlbrqppOAaCJvIc4CodWbLozhZzB6YYVEdlr3oONYG7KccudKQU9T5tOAaDJrIV63XPTZu0EEBHZVx4gB3duTdk+mRJrRLXpFACazADOwQ23Jrq6IiL7yHsgNtxyZ8LUjCfW87TpdEmbrHEs8HWb6qBVqyIi+2RhV9XNCT7VrqpWUABoMg/kYsOtd6c6FEhEZB81DgG6aXOC13O0JXRZm8x7KOTh5jsStm5NMTm0cEVEZC9ZC2nF8dsba8SxFgC2ggJAkzV2AoxPO35/S12HAomI7CXvweRgYrtj0x0pxbyeo62gANAC1oBLPFffmECsG1dEZG+47AyAGzcnbJ3QDoBWUQBoAe8Ba7jqhhqkXmcCiIjshcYOgN/eWKde80R6iLaEAkALeCCXM1x3c536rMdGq/2KREQ6R6O9v+rGOur4t44CQAs4B6UC3HBbws23JZhC+D0REdk9G0Gt7Lj8mir5gtXzs0UUAFokiqA867n+1npYB7DaL0hEpAO4bAHgtm0pt92dUsih52eLKAC0SKgI6PnpVTWwWggoIrInvAfyhiuur7Nj0pGLtACwVRQAWsR5iHOGX/y2hpt3RLrSIiK71agAeNmVVVKnCoCtpGapRbyHUt5w7c117r4rxeSVYkVEdiey4CqOX/y2RqwTAFtKAaBFvIdcDNsmHL/5fR3yupFFRO6L92DycPddKdfeXKekAkAtpQDQQsaEdQCXXVnVOgARkd1w2fz/b66rs23CkVMBoJZSAGghrQMQEdlzjfn/n15dxWn+v+XUJLWQc9BXNFxxQ41Nm7J6AEqzIiL3KIqgNu343i/myeetnpctpgDQYnEEk9OOy39Xg7wKWoiI3BOXzf/fujnh+tsSiiqg1nIKAC1mCGsBfnJlFQw6F0BE5B44BxQsl/+uxnTZEauEesspALRY6qBYtHzv8ipTWxOinBa1iIjsyhrwieeSH1Qw1qj83wpQAGgx76GYh013JFz9+zoUtR1QRGQp78HmYGpbys+vqVHSc3JFKACsAGsgSTzfvbwazgXQjS0issB5oGi4/Joad21LyWukdEUoAKwA5yCft1z6kwrVKUekuS0RkUUeMIb//N8K9cRjtVhqRSgArADnoa8Iv/tDwnU31DBFQ6rVrSIieA9RDHMTKT/4dZVS0er5uEIUAFZIZKFSdfz4yhrkNA0gIgKLw//X3ljn1rtSCjo3ZcUoAKwQ7yGODZf8sIKreqyuvIhIaOxjwyU/mqdSUcXUlaRLvUJSB30lwy+vrXHzpjpWVQFFRIgiSGYd37qsQr6oYmkrSQFgBeUimCo7Lv5uBQq60UWkt6UOTJ/hp7+q8tub6vQX1TFaSQoAK8g5KBQsF393jlpZuwFEpMdlh/98/r/nqNa0+n+lKQCsIOehVIBrN9W56toapqTdACLSm7yHKAcz21K+/8sqpZJW/680BYAVFlmYn/dc8sN57QZoM86jB1AXS53e33biPFAy/OSKKn+4PaGk1f8rTgFghaUOSn2WL/3PHDPbUmJVvFp1zkOagi1ANLDar0ZawXuI+sMP73TKXDtojPZ/5pJZPQNXiQLACvMeSnn4w+0JP/lNFUqqeb1a/NKGfwSuv9Fz3odTanXwOouka3gHpgCf+pLjuz92mAGwpfDe63tvdXgPNg93b0740W+q9Ok5uCri1X4Bvcp7uODrszzhT0sY3fgryvvQA4yKEBXghhs8n/ya4+s/dmzeCiccZXnKEw3JFDqStMM5B6YIt2yGt30qxTk47UTH35wdcfyDDFQhrYCxaAHaCkodxH2WL393hru2pYyNWpJ0tV9V71EAWAXOwUCf4Ts/r3LzjXUOOzTGVfUAarWFhj8H0TDcfJPno192XPJDx9QMjAzC+lH48BdT/vQRMaVc1nvU+9KxPOGUuQ9+PiVJYc0Q/O8vPZdfk/Dnp1te/BTLkUcaqIUgYK3e75UQRZDMOC761hz5gnr/q0VTAKvAA7kYxidTvvidCqj4RculKZg4DPVvL8MHP+V46hsTLviGwwOjw2E4uJiHazZ53n9hih3QorFOlqYQDcG3v+v50ncdw/1Qq8PwQGjkL/yG46zXJ7z5PSk33uqJhsM9kqZal9NKC3v/f13l19fV6C8ZPf9WiRlee6hu9VVgDcxV4ehDY372ufUUsm6HOh/Nlaaht0E/7NgK/3Gp43PfSrntbhjqh3yOPxp6tBZmK/CFd8Y88mGGtIxqNnQY58DkYXwSnvjaOtsnoZDbec4/isL9MT0DQwPw8qdFvODJlrH1QAXSmt73VkhTiIYtL33LDj75tRnWDGv4f7UoAKyiKIKJKccX372WZz61n2TKac65SbzPhnL7oV6Bi77l+PDnU+7YBv2l0NNP3T339KyBah3WjcC3PpxjdBh8DZ3f0CE8jTlm+Kv/k/Dfl3tGB/846DXEEdSzIHDQBnjuGRFnP9EytgGYCWFC731zOB8W3d58S8KJz91C6tXpWU26rVeTB2sN/3HpLF5nYDeN92BykBi4+FLHk1+b8NaPpEzOwNhwmH5J7mOY13koFuCObfCKdyUhSEQaFu4UaQLxKJz/8ZRLf37fjT+EP7OEe2N8Gt796ZTHv7rOv1zoSG3YMeA1RN0UzgEFyxe/U2FiypFTh2dVaQSgDTgHv/yP9Rx1ZB5X0UmBy+F8GPrdfCe86B0J127y5HKh1+/upcd/b+IIdkzDS55keecbItI5sF6LxNpZkobG/+KvOd7woZT+0t6958ZkxbpqUJmHBxxqeOcrIx7xEIOvaCRgORpvQx14+HO2cN0tCX06FG1V6XZeZXEEM3OeD31+BmL1MpfLAD6BkZFw+FI+D4N9+7awK0lhbAg+/l+Ov/tAStQHzug9alcLjf9/OV73wZS+4t5/DO/Dx8nnwrqAzVt8WDSo93zZXApmwHDxt+a46oZaCOW6rqtKAWCVpQ76+wxf/V6Frbcn2IIamOUwJgSAoRH4p1dGodjPMoZvkzRsDfz413YOAVq13F52avzfnzJQyu6FffxesgYmynDu8yKOfbBZ2CIo+84YIIFP/dcsUaRKW+1At/Qq8z6sTt4ynvLpS+YwfdoSuFxRBOk0POQhhuf8mWV8imXNNe4UAt4fQoCNQ49GVlcj4MVr4Etfc7zuAykDfaEB39fGP7JQrsDxRxhe+FSLmwSrueplSR3YAcOPfzbPT6+qMtivg9DagQJAG0gd9PVZPnrxDNtuT7A6FGPZjAVXgTc+P+KQ/cKWy+X04JIU1o3Cp77peMFbEsrzYAcgSZr3mmXvLNR26Id/+nDKGz8Uev7WLG9o2fuw6O8fXxKRK2bFoJr3snuSIQTm91xYpp7qerYLBYA20Dgf4NY7Er74rTlMv47FXC5rwta9tRvgna+IqdWX/9BJUxgdhG//wvMXb0m49iZPPKrCMashScLBTVMVePU7Uz78Rbcw7L+cxj8Xh6H/c55meeTJhnQmjAjIvksdmH7DlVdV+c7P5hkaUO+/XejWbhPOQaFk+I9L56hOO2ykKbLliiJIpuFxf2p4+VMsWyfCA345khTWDsNvN3me8caEL33d7VRBTlrLufB9Ea+B31zjeerrEr78fcfakdDwLyeIxRFMTMPJxxrOfXFEOqN5/6bwYGLDp/5rjnqikuftRLd3m3Ae+kuGy6+p8tVvz2EHreaYmyCykJbhDS+MOOXBhsmZ5Vd3S1IYLIXiMa9/X8pr35mybSqUnXU6arYlFk5u7AMXwYc+6fiLtyRsusszNnzf+/z3hDVh69/YMPzza6NwJoDOgVg258CWDDdeW+Ozl84yOGAUlNuIAkAb8R4KBcP7P1emWnYYjQIsmzFgUujvg4+8OWbdcKgHv9yeXepCkBgegC/9j+NJr63zje86bD/YoqYFmmlhrn8Yrvq95+l/k/CuT6dYC33F5Tf+hnCfVOvw3tfGHPUAg5tT778ZvAdTMHzgc2WmZkLhH31btA/d4m3EORgoGX51bU2jAE1kLaRzcOBB8K9vjqnMZz2TZfbuGivQ1wzDtkl4+btSXvT3SThYZkgHyyxXo6cYDcGOGXjbR1Ke/jcJv/69Z+1ItrCsCaMtcQx374C3nh3xuMca6hMQ6ZzUZVva+//8t+cYGlTN/3ajANBmnEYBWqKxNfARDzV88A0RM3NZXfImDPEmadjKOTQA3/m554zXJLztX1J2zLDT+gAVPdm9xlA/hIa/buGCrzoe98o6H/uKI4pCYackbc73RRzBlnF41dMt5zzXkk4tf52IBEt7/5Nllf1tRyoF3IbiCHZMOj7/rjH+8pkDpBNOp5I1SZpCtLRgTN/yt40tFdkwKjA9CweuDwfLPO+JlrX7AfOQVkPPVcPLO3PZ1rsoD5SgPgNf+6Hjk19zXH2jp1QMBzg1swcZR7B1Al7+VMs7XxfhKqHin+b9l6/R+//DpjonPmcL3mjrXztSAGhD1kCl5jny4Bw/umA9g0WDSfVgapY/qhrX5BAAYcShWoOZOTh4P3juEyPOOtVw+OEGUvCVxVPmevV99T47u4FwQhxF2H43/M8vHBd+w3Hl9Z58ft/OcdidnRr/1+uch2ZLHUQDhr86dwcXfnOOkSEt/mtHCgBtKhfD9u2O8187wlteO0wyoaOCm2klQsDSg2VmKzAyAE893fKsP7M85AEGCsA8uFpo3HohDDQafTxEOaAUfr3pZs8lP/J87lspm7eE3n5fdgpfs6dO1Pi3VqPq308um+f0l21jaNBoZ0ybUgBoU8ZAPYG1w5Yrv7SB4UELiR5SzbRrCOgvhZ57sx9WjSBQT6A8Fxq3k44xPO7hliefYthvowmrcaqLYcBkYaAb3m7vF69plAOKgIGZCfifyx2XXua57CrH+GTYrVHMZ9spm/xkMiaErG1q/FsqdRANGs562TYuvWyeYRX+aVsKAG0srAXwvOn5g7zn/4yQTnmtBWiypSHg3I+ErWWFfGuK+jTm/p0PIwL1BPYbg4cda/mzkw2nPDgLAxFQCz8ar6NTAoHP/rPQy7dAjjDaAcyMw89/5/jOLzyXXem5+c7w+BkohdX4zR7qb7DZ2TNTZXjpUy1vf00UDvhR499UaQrRkOFr35zjmefuYHBAvf92pgDQ5jzgU7jiCxs4/PAcvuK1gKzJkhTiIbjias+L3pawbSoM19dbWOff2tAo1eowNx8azPVr4OTjLA8/LoSBww8wRP3ZP6iHHy7bTWDMYiBYrQas0VA3KvDZrIdNLvthgXm4Y6vnZ9d4Lr/Gc9lVnlvv8qQOSoXQ24fFCn+tEEXhOs9X4f++JuLZT7Wk5fDy1Pg3T5b5cBYe/uwtXLOpTn9JAaCdKQC0uVCe1PP8M/v49P8dIy171SZvgTQNteVvvcPz2n9O+enVnrWjreuRNhiTbUU0UM/CQOJCADl0f8ODjzQ89BjD8UcYDlxnKA0CMeFJWwfS8GPpkHmjUdt1xGBPG7tdv96FoXgfPq1thI+I0Irms58dpLNw97jnmk2ey6/1XHG956bNnm0T4UOUCmGExZjWX1sI3z+TM7BhBD785phHP8zgyovXXJonTSEasXziwjIv+6cJ1gwb7ftvcwoAHcBamC57vvOv6/iT04qkMwoBrZCmEPXB7Dy842MpF3wzHDCTi1mROcxGGDAmjEpUa6E6HYQaA/uNGe53IBx3qOWYw+CIQwxjw4aRAcIQe0Ro1JIlPzd+DbiEPepm2zj7N57QsOeyP1j68VMoT8PMrOemzXDNLaHRv2mz585tnvHpcD3zcWjwc9nHXIlGHxbrO4xPw6nHG977xohDDjak08svBS1/zHkghm3jjpOevYWJsiMXqwhWu1MA6ADWwty857j75fj55zZgs+NJ1YFpPueys9/74EvfdLzt4ynTczDUH0LASj7QrAlz/xAa01o9/EhcmFsfGYBSCQ7ZYBgZggceZikW4EH3C13//dbAujGDT8I9NDhCaNA993zzZL8/Px12LtgIZuc8N98ZKuP9fpNnYg7+sNmzfdJz812euXkYnwrnIkQG8jnI5QhFX0x2tO4yD+nZW3EElWo4MfDlT7O85cVRqM9QUePfKmkK0RrLq966g3+9eIaxEVX96wQKAB0ijmDHlOff/88oL3n+IOmkigO1SqPBsoNwy62eN30g5Qe/9owMZaMBq/RgWzpC4H0YJXAOakl4TUk2SpGPQ49sqB8G+sMakjiC+x9oiKJsl8E9fHxPCBy33gnTc544q2WwYyr8fj0Jny+OQqAoxOHnOM4W2S1p7FfjoWKzcDM+DYdthPe+LubRjzD4mbCdUGtnWsM5sH2Gq35b49QXb10IrdL+FAA6RGNb4OiA5Tdf3MDaNRZf19GarZSmEJUgrcNHv+r4t6+kbM8WCHpW/9Q/k/1n18WAjTn7NM3OYie83mptzxrmfC6MMDQW9sXZmgNjs4+VNfCNXv1qD/M2tlmW58IoxLP+zPI3Z0es2xBOgowsGi5rodRB1G944ku28Z1fzDOibX8dQwGgg8QRjE95XvjkPj71njHSaW0LbLVGtT6G4JabPG/795T/+UW47gOllZ8W2Btm4T/Z/+/hNsJd99+369cH4XuiUWjpwUcY/u7FEac80sAcpDUN+bfa0oV/L33nuIb+O4wCQIexFqbKnu9+dB2nn1ZUCFghaQpREYjhG993fPgLjt/e5Okrha1s7RwEulEUhfdkagYOXAcvfErEK55miYuQzvRGVcXV5jyYHGwfd5zwF1uYnNHCv06jANBhrIVK1XPkQTl+8tn19OVMWBSoh13LLawNGICkAh/7iuMzX0+5fWuoV68g0HqNhn96JuyMeOpjLG94bsSGA4DykhEbabk0hWjY8KI37eAzX5/Ttr8OpADQgeIIdkw43vSCId7z96M6LXCFpWk2tDwAO7bAf1zq+Ny3Um67GwZaWMq2VzXm+JOs4R8egKecZnnxUy1HHmmgouH+ldZo/P/rm3P8+Ru3MzpkNe/fgRQAOpUJi9Mu+8x6HvTAPOmsagOstDTNjq/tC6fYffZbjs9dGoJAqQh9RcCvTA2BbtSoLFitwUx2mNJODX8tbO3TcP/K8h58BHM1zyOeu4WbNieUiqr414kUADpUWPXsOfm4PN/79Hpsqrrmq6Fx0M2uQeAbP3JcuymUbe4vhVEbTQ/sXuPAHu9grhrK9x6yER77MMtfPXnnht9Y7YJZDeH8DMub3j7Oey8sMzaqhX+dSgGggzWmAs7/ax0ZvNp2CgIlqE3DN3/q+Or/On5+tac8F0YEinlWtCJeJ9i1HPJMJdRbeOARhqecannaYyxrN6KGvw00Dvv5wY/medyrtjHQp55/J1MA6HDGwFzF852PruO0RxXDWQEKAatmIQjEQB+QwO9v8nz1B45Lf+K5ZclBOCtZE7/d3NMZCI0DkR77UMufn2555IOyw5CyLX1q+FdXo9zvjknHw5+7hS3jjkJOa106mQJAh4sszM6HXQE/u2g9pZzBpJoKWG2ecHKftWAKQAFmtu98FO7SU/GWFt9pnK7XTRqnF1oTvr56PZTrdR42rFk8EvnRDzZs3D87u7cSepya428PSQrxiOVFb9zOp78+qz3/XUABoAvEEeyY9LzqWf38y9vXkEx7TQW0EefDnHaUA4qAgZnxLAz83POz33ru2OqZzYa+C/lQztd2cCBYOK44K0NYT8LBRtV6+No2jMFDjrQ87hGh0d9vownnFFSz3j7aztdOQsEfw0VfmuXsfxhnZFDV/rqBAkCXiCIYn3B87f1recpZ/aTjLgxDS9toNOb4ncNAZRKuu9nz4ys9v7nece3Nni3jobGMbRgdaIwQNM4BaJTiXe1gsLQMceO1OZc1+Ek4kCeyMDYM9z/YcPyRhkc+yHDSAywjawhHG8+Dq2U1FtTbbzvOgS0abrk94aS/3EI1CR2M1b73ZPkUALpE4wjZwT7DTy/cwCEHxvh5r15Um1oIA2T71wuEY3drMDkO193i+eW1nitudGy6A+7e4SnPLtYgiKPQk46jxRr9jQa4YV9L+t5XCeGdzhvw4RTAetbQJ9lwfV8R1o3C4fsbjjnM8NBjDcfdz3DAehNCjwOq4Opq9Nud9+AMEMPjX7KNH15RZWjArNqBWNJcCgBdJIpCmeDHPKTAf39iHSTaGtgJPGGKwGWNoY2BPBABCVRm4I6tnptu9Vx/B9y02XP7Fs/mrZ7JaZivLx78E0eLC+UK+cWDgBYO9dkDjY8F4d9X64thIknCb+biMDoxOgj7rTXsvx6OPshy6P5w5GGGwzYYBoezr8MBNaCefdwlpxpKe0sSiNdY/vZdE5z/qWlt+esyCgBdJo5hx7jjrS8a4l1/O0oy7vb4wS/tYem8vzVgI8LoQEwIBSkwH+rg33aXpzwPN97qmZyFm27zTMx4DHDjZk+ShhGCWg12TC/Oyd8TY0IDPdQfKhqSDecftr+hrxQa/Afez1IswAMPNxQKcPhGw+gQ2L7stXkgAephEaRXg9+x0gSiUcsll87xtDduZ2hAW/66jQJAF7IWpsuer75/LWed0RfqAygEdKyl8/0LocASGtwcoZseZT8n2T9wUJ4MDbiJYHbOc/Od2U6De/k8hjCMv98YrBsz+DR8rOFGTz7bBrbweQDqQBoae+d3Xg+gBr9zOQemaLj19oRHnr2F6TlPPtaWv26jANCFrIFaAkN9hp99NqwHcHM+9CSlayyEAgC/ONQPhF730tBnCGFhdxqNezbUD+AbPXkWG4Cli//Yw2OGpTM05v1NDv7sxdv44W+qjAzqoJ9upADQpaIIpmc8jzguz7c/sZ5ihOoD9JhdF/3tae/N7NKg657pLYmDeNjw+vMm+OBFZe3372JaI96l0hRGBg0//k2VN54/gS0a9D3cW5YOxTdO1NuTH9ZoGL9XpSnEw5YLLprhgxeVWTOsxr+bKQB0sXoCa8csH/vSDB+9oEw8ZMMqbhGRXaQpRAOGX14+zyvfPcnwoNWcf5fTFECXM4RV4OVZz3c/to7TTi1pUaCI7KRR7Gf7eMpD/3ILWycdhTxa9d/lNALQ5RoLxIp5w7PfsoNrf1cjHlQhDxEJvAdyMFf1PP3127lje0qxoMa/FygA9ADnQ1GYrROOv/q7HUxMOYzSvUjP80DqwRYMbzx/gh/9SpX+eokCQI9IUhgZMlx+bZ1nvmY7JjKget4iPS1NIR6z/O17JvnYl2ZYO6Z1Qr1EAaCHJAmsHTF875fzvPad2c4Af++FYUSkeyUJxCOGCz87w//9jzKjayx1Nf49RQGgx9QTGBuxfORzZf72vZPESvwiPadeh3it5euXVnjhP47TXzIaDexBCgA9KE1hdMzy3gvLXPDZMrkx7fUV6RVpCrlRyxW/rvKyd4TG31pNB/YiBYAe1Kgt31cyvPi8CS78/AzxsNFIgEiXa+z1v+KqKme8chuTM458TguCe5UCQI9qHCozOGB44T+M8/VvVYjXWur11X5lItIKaQpRv+HWzQlnZo1/X8ksHP0svUcBoIc5H0q99pcML3vHOFf8ukpuVGsCRLqNSyEqGianHc978w62TTn6S9ru1+sUAHqcc5DPweSM44xXbuOKq6rEIwoBIt3CpaHK39Ss46xXbuMnV1UZHtDpfqIAIEDqwnqAyVmFAJFusrTxf/Irt/Hjq6qs1el+klEAECDMD/YVFQJEusW9Nf7a6y8NCgCyQCFApDuo8Zc9oQAgO1EIEOlsqRp/2UMKAPJH/igEXFlVxUCRDtDY56/GX/aEAoDco4UQMON40qu38f0fVIhHtG1IpF01Gv9NtyU8SY2/7AEFALlXjRAwNet53Mu2ccGXZol0YIhI26nXIRq2XHFNjUc/bws/v6bG2LC+V+W+xav9AqS9pVmdgDgyvPgfx8HDC84eIN3usCYUEhKR1ZMkkFtnueJXVc44J1T40z5/2RMaAZDdci6UDR7oDxUDz3//FFGfwRvVEBdZTUkK8ajla1+f5cxzFsv7qvGXPaEAIHtkoWxwn+Fv3z/Ja94xge032FzYciQiK8f7MDoXr7Vc8IUZnv76HUxXHH1FrdORPWeG1x6qQyBljxkgimDHlOesU4pceP4Yw6OWtOyJNKEk0nLOgc0BBcNb3jPJ+/+jTF92pK9G5GRvaARA9oonDDuuHTFc8oMKT37VNjbdlhANqech0mqNPf4zdXjF343zz5+YZqDfYDQdJ/tAIwCyz3IxTJY960ctX/3gWh7+0CLplBYHirRCY5vflm0pz3r9Dn70q3nWjmmlv+w7jQDIPqsnMJwVHfmTF2/jUxeViYYtqDci0jSN+f5oxPKL31R5xLO38NOrq2r8ZdkUAGRZkhTyOUMuBy8+b5zXnjeOyxlsQVMCIsvlHGDCHv9PXVTmT16yjbvHU4YGjBp/WTZNAUhTGBO2Co5POR77sCKfe88YG/aLSaYcsRYHiuy1JIG4z5B6eMO7J/jwRWWGB60W+0nTaARAmqIxTDk2YvnBr6s84rlb+N6PK8RjFuf1wBLZU95njf+oZdPtCY978VY+fFGZNcNWi/2kqRQApKmSFEYGDXfvSDnjnG2860NT2JKmBET2RGPIP15j+c9LZznl7C388DdVxkYsqQvhQKRZNAUgLWFteFhNTjrOOr3Ev523hg37x2GXgNUuAZFdpSlEfYY09fyfD07xvgvLFApQzKuyn7SGRgCkJVzWWxkbs1zyowqPeN4WvvfDCtGIdgmILOV91viPWP5wW8LjXrKNf/7kNIMDhnysxl9aRwFAWipJYGzYcvd4yhPP2cZbzp/AxWD7NCUgkqZgcoZoxPKZL81w8nO28KMrqoytsTgXSnCLtIqmAGRFLEwJTDtOOaHA+98yykknFHDTDnz4c5FesVDLf9iy5a6Ec983yee+OUepZMjnUDiWFaEAICsqjmBq1lOMDe9+3TCvOnsQUkjmvLYLSk9IU4hywIDle/9b4WVvG2fTHQlrRuzC1JnISlAAkBUX2dD7mSo7zjqtxPvOHeH+R+VhyoWDTjQaIF3IZ9thoxFLeSLlvH+Z4v99YQYbEY7wVWEfWWEKALIqjAlBYHzasX4k4vUvGOSNzx8kLhjSGa+dAtJV0hSigoGi4cvfmOXtH53itzfWGR0JaVeLYmU1KADIqoojqNWhXHacclKB9587ykknFmDGkdbD0cMinaqxr98OWe66I+EtH5jks1+fJZc3DJS0wl9WlwKArDpjQkM/XfYU84aXPqOffzxnmKE1EW4qdI00LSCdZGG4vz8MY33s8zP8079PcfvWlDVDFo96/bL6FACkbSysDZh2PPCIHH//ymGeeWYfpJDOalpA2p8HXGO4v9/wq19W+ft/meTbl83T32dU1EfaigKAtJ04hpk5T5rA4x5Z5LxzhnnoSQWY9aQ1j41AOUDaTZpmU1ZDlrtuS3jbx6b4wrfmKM85RodUylfajwKAtCUbCgYyWXb0Fy0vfcYAb3nJIOv2i8P6gAQFAWkLqQv3oR201CuOT3xllvP/fYrNd6cMD1miSPv6pT0pAEhbazw8p8qOgzfGnPMXA7zh+YPkBiyU3WKvS2SFNebw7YAFPBd/c453f3KaK35fo6+k4X5pfwoA0vYMoZGfr3lmZz0nHZvnr587yHOe2EfcZ3FlhyesIRBptUaxnqjfgIXvXTbPBy4s89+XzWMjGOwzGu6XjqAAIB2jUTtgpuKpVjynPrTIP5wzxGNPLoI1uBkFAWmdhYa/z0DecO11Nd7zyWk++805wDM8oNX90lkUAKTjWAvWwPSsBx8WCr7++YM89pFFMFkQ8FojIM3xRw3/tTU+8rkyX/j2HFMzjpEhiyGsBRDpJAoA0rEiG7ZdTc04ImMWg8AjihAbmNViQdl3qQvHpZp+A/HODf9k2TE0aIm1wE86mAKAdLxdg8ATHl3kZc8Y4HEPL5IfsTAdFguqjoDsTmMfvzVgBi0knp9fWeXCS2b5/LcWG/5c1vDr4SmdTAFAukYjCEzPeJzznHh0ntc8d5BnPb6PwrBdqCNgjCoLys6cB+8gioF+C3XP938+z/svLPM/P5+nVvcM9VtysRp+6R4KANJ1IguYUEyoXvc86Mg8z3hcHy97ej/rD4ih7vFzfuHkQY0K9KaFBXseolI4qKc25fjCt+f4zCWz/PTKKvXEMzxoMSaMDOhhKd1EAUC6VqNxn6t45uc9hx4Qc+ZjSjzvjD5OPr4A+bBOIKmHIV+NCvQG78P8fhwBfQas4YYbalz8nQoXf2eOq2+oEUWGwX6jxX3S1RQApOs1Gvf5GszOOQp5w5+dXOQ5Z/bzpFOKDK6LoOrx8xoV6FaNw3mMAZs30GdIZxw/+FWViy6d42vfn2N80lEoGvpLBrwaful+CgDSMxp1BJwLWwid8xxxSI6n/2mJ5zyhj+MekA+jAhWPq/mwlVBhoGPtNMSfA0oWvOeOzQkXf7fCF749xxXX1cL8/kCY33curAcQ6QUKANKTGusE5queuTnP8JDlIcfked4ZfTz+USUOOCAKQwdzjrQe/q41CgPtzvvFH1FjiD8ylLel/OiKKhdcMsuPr6hy99aUfCH09q3Rwj7pTQoA0tMaowJJCrMVT5J4Nq6LeNTxBZ722BJPOrXE4NoIHDDvcPXQQ2wUI5LV1xjeh6ynXzCQMyRlxw9/XeWL/z3HD385zx9uT3He01+yFHLhfVTVPullCgAimcaoQK0e1goAHHFwzGMeVuQpjylx8nF51qyLQpGheY+v+VAsJhsZ0OjAyvCELXvOZ+s7ckAxHB85N55y9U11LvlRhe/8dJ5rbqxTrXr6+sLhPJjFyn4ivU4BQGQXS+sEzFc9cxVPHBv2Xxfx8OPyPPn0Eo85scBBG2MoGah5qHnSemicrAFjVX2wmRr79D3Z6v1CKMtL4hnflvLza2r81/9W+NGvq9x6V0Kl4ikUDH1Fg7XocB6Re6AAIHIfFhYO+jAyMDcfzhlYtybigffPcdZpJR51QoFjDonpG8tqDtc8VP1CiVijEYK94snm8RsNviU09oVw+l4y7bjxtoRfXVvjGz+o8PNraty5LSVJPKWioZA3C++ZhvhF7p0CgMgeWjoyUK9DpepJ6mF4+eD9Yk47scAjTyjw0GPyHHFwTDyY/eWah7onTULDtjQQKBNkc/jZwj1DVo0vXmzwmfNsvivhN7+vcdnVNb5/+Tw33ZowVXYYC31FSz4XRl7U0xfZcwoAIvvALNkVkDqo1jyV+fCtNDJoud/BMScek+dRxxd46LF5Dtkvom8kgghIWQwFbrHh6/aRgoUV+ix+zdaCyRnIExp9H3r4d25PueL3NS67qsYvflvl9zcnbJ9IcSkUCoZiwYRV/kvCg4jsHQUAkSZYOjqQpmHtQLWWBYIhy4a1ESceneeEo3Icf0SOow7Jsf/6iGjAQkwIBUkIBaTsFAwwiwGBNh81WNrAk/3aENZE2AjIhZP1yBpv5hzbdziu35xw1Y11rrqxxq+vqbH57pTtk6HBz+VCg5+LwzXQ0L5IcygAiLTA0gJCSQL1xDNf9eHAmZxhbMhy4H4Rx9wvxwMOzXHsoTGHHBBz6MaI0WEbVrU3goH3kBACglusSd/o9ZqF/ywJCkvtY2jYtVfdaNzD/yz+ujGVYSyYiDA0ksv+oPE11DzTU467tqXcdlfCVZvqbNqccs2NNW6+I2HrhKOWBaZC3pDP7dzge/XyRZpOAUBkBTRGCAyhIasnUKt7anWPT8HEYS57zbDl0I0Rhx4Qc+TBMYdvjNl/Y8TG0Yj1ay1DJUs0kDXnueznlNBKGkK9gprf+ROnHreXZ9YbAybHztVx4qz33ljIEGe/n2Sfv+aZmHLMznluuiOhXHZcfXPCnVsSbrw1YdOdCeOTjqlZj0vC683lDIWssW+MoKjBF1kZCgAiq2DXhYCNYjb1NASDJFkMBtYYhgcMfSXL/mstY2si1gxYHnhkjnrVc9gBMQcfGJNUPcMDhsMPiiGre+8cDA9Y7IAJ4WB3QwGesPCu6pmYdNisvScybNmWcue2lDgPk1OOq26oExcMt92ecMvdKfPznhtvT0jqnm2TYQl/WvcQQWQNhTzEkSGOFkcp1NiLrB4FAJE2ck/BAEKlwtRBknjqiQ9TAEn2byKIY4NzUCwY1o7YhU56mnr2XxexYV0UAsVuPr8nDOXPzHpu3JwQ2azDb2F6xjE144myffWunr24CKwNJXUL+fBzLl78enz2gd2SdQEisvoUAEQ6wMJiQMNOCwNh51X1zoctiktb+noSRhT2eHtBVuq4kF/y970nynrvCwv7zOLnbzTsjcCiHr1I+4t3/1dEZLUtNLJ70LDmcjv/fz5nMHu5DHBpYx7oiFyRbqMAINJl7mn1vojIruxqvwARERFZeQoAIiIiPUgBQEREpAcpAIiIiPQgBQAREZEepAAgIiLSgxQAREREepACgIiISA9SABAREelBCgAiIiI9SAFARESkBykAiIiI9CAFABERkR6kACAiItKDFABERER6kAKAiIhID1IAEBER6UEKACIiIj1IAUBERKQHKQCIiIj0IAUAERGRHqQAICIi0oMUAERERHqQAoCIiEgPUgAQERHpQQoAIiIiPUgBQEREpAcpAIiIiPQgBQAREZEepAAgIiLSgxQAREREepACgIiISA9SABAREelBCgAiIiI9SAFARESkBykAiIiI9CAFABERkR6kACAiItKDFABERER6kAKAiIhID1IAEBER6UEKACIiIj1IAUBERKQHKQCIiIj0IAUAERGRHqQAICIi0oMUAERERHqQAoCIiEgPUgAQERHpQQoAIiIiPUgBQEREpAcpAIiIiPQgBQAREZEepAAgIiLSgxQAREREepACgIiISA9SABAREelBCgAiIiI9SAFARESkBykAiIiI9CAFABERkR6kACAiItKDFABERER6kAKAiIhID1IAEBER6UEKACIiIj1IAUBERKQHKQCIiIj0IAUAERGRHqQAICIi0oMUAERERHqQAoCIiEgPUgAQERHpQQoAIiIiPUgBQEREpAcpAIiIiPQgBQAREZEepAAgIiLSgxQAREREepACgIiISA9SABAREelBCgAiIiI9SAFARESkBykAiIiI9CAFABERkR6kACAiItKD/j/+zUcDUxX8hwAAAABJRU5ErkJggg==";

const MANIFEST = `{\n  "name": "${ROOM_NAME}",\n  "short_name": "Чат",\n  "start_url": "${BASE}/",\n  "display": "standalone",\n  "background_color": "#0f1420",\n  "theme_color": "#0f1420",\n  "icons": [\n    { "src": "${BASE}/icon-192.png", "sizes": "192x192", "type": "image/png", "purpose": "any maskable" },\n    { "src": "${BASE}/icon-512.png", "sizes": "512x512", "type": "image/png", "purpose": "any maskable" }\n  ]\n}`;

const ENC_HELPERS = `const ENC_PREFIX = 'enc1:';
const ENC_SALT = 'dchat-e2e-v1';
function b64uEnc(u8) { let s = ''; for (let i = 0; i < u8.length; i++) s += String.fromCharCode(u8[i]); return btoa(s).replace(/\\+/g, '-').replace(/\\//g, '_').replace(/=+$/, ''); }
function b64uDec(s) { s = s.replace(/-/g, '+').replace(/_/g, '/'); while (s.length % 4) s += '='; const raw = atob(s); const u8 = new Uint8Array(raw.length); for (let i = 0; i < raw.length; i++) u8[i] = raw.charCodeAt(i); return u8; }
function isEnc(t) { return typeof t === 'string' && t.startsWith(ENC_PREFIX); }
async function deriveEncKey(pass) {
  if (!pass || !crypto.subtle) throw new Error('нет secure context или кода');
  const km = await crypto.subtle.importKey('raw', new TextEncoder().encode(pass), 'PBKDF2', false, ['deriveKey']);
  return await crypto.subtle.deriveKey({ name: 'PBKDF2', salt: new TextEncoder().encode(ENC_SALT), iterations: 120000, hash: 'SHA-256' }, km, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}
async function encryptText(t, pass) {
  const key = await deriveEncKey(pass);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(t));
  return ENC_PREFIX + b64uEnc(iv) + ':' + b64uEnc(new Uint8Array(ct));
}
async function decryptText(s, pass) {
  if (!isEnc(s)) return s;
  const parts = s.slice(ENC_PREFIX.length).split(':');
  const key = await deriveEncKey(pass);
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b64uDec(parts[0]) }, key, b64uDec(parts[1]));
  return new TextDecoder().decode(plain);
}`;

const SW_JS = `const B = location.pathname.slice(0, -'/sw.js'.length);
const CACHE = 'chat-v4';
const ASSETS = [B + '/', B + '/qrcode.js', B + '/manifest.webmanifest', B + '/icon-192.png', B + '/icon-512.png'];
${ENC_HELPERS}
// --- ключ шифрования: код-приглашение передаёт страница после входа; живёт в IndexedDB ---
let swPass = null;
function idbOpen() { return new Promise((res, rej) => { const r = indexedDB.open('chat-e2e', 1); r.onupgradeneeded = () => { try { r.result.createObjectStore('kv'); } catch (x) { } }; r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); }); }
async function idbSet(k, v) { const db = await idbOpen(); return new Promise((res, rej) => { const tx = db.transaction('kv', 'readwrite'); tx.objectStore('kv').put(v, k); tx.oncomplete = () => res(); tx.onerror = () => rej(tx.error); }); }
async function idbGet(k) { const db = await idbOpen(); return new Promise((res, rej) => { const tx = db.transaction('kv', 'readonly'); const rq = tx.objectStore('kv').get(k); rq.onsuccess = () => res(rq.result); rq.onerror = () => rej(rq.error); }); }
self.addEventListener('message', e => {
  if (e.data && e.data.type === 'enc-key' && e.data.pass) { swPass = String(e.data.pass); idbSet('pass', swPass).catch(() => { }); }
});
self.addEventListener('install', e => { e.waitUntil(caches.open(CACHE).then(c => c.addAll(ASSETS)).then(() => self.skipWaiting())); });
self.addEventListener('activate', e => { e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim())); });
async function pushLog(ev, info) {
  try {
    const pass = swPass || (await idbGet('pass'));
    if (!pass) return;
    await fetch(B + '/push/log?pw=' + encodeURIComponent(pass), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pw: pass, event: ev, info: info || '' }) });
  } catch (x) { }
}
self.addEventListener('push', e => {
  let d = {};
  try { d = e.data.json(); } catch (x) { }
  e.waitUntil((async () => {
    let body = d.body || '';
    if (d.enc) {
      body = 'Новое сообщение';
      try {
        const pass = swPass || (await idbGet('pass'));
        if (pass) body = String(await decryptText(d.enc, pass)).slice(0, 160);
      } catch (x) { }
    }
    let ep = '';
    try { const s = await self.registration.pushManager.getSubscription(); if (s) ep = '…' + s.endpoint.slice(-6); } catch (x) { }
    pushLog('received', (d.enc ? 'enc ' : 'plain ') + ep + ' «' + (d.title || 'Чат') + '» «' + body.slice(0, 30) + '»');
    // показываем уведомление всем, кроме той вкладки, на которой пользователь прямо сейчас смотрит чат
    const wins = await self.clients.matchAll({ type: 'window', visible: true });
    const focused = wins.some(c => c.focused);
    if (focused) { pushLog('suppressed', 'чат в фокусе «' + body.slice(0, 30) + '»'); return; }
    await self.registration.showNotification(d.title || 'Чат', {
      body: body, tag: d.tag || 'chat-msg',
      icon: B + '/icon-192.png', badge: B + '/icon-192.png',
      vibrate: [150], data: { url: B + '/' }
    });
    pushLog('shown', 'уведомление показано ' + ep + ' «' + body.slice(0, 30) + '»');
  })());
});
self.addEventListener('pushsubscriptionchange', e => {
  e.waitUntil((async () => {
    try {
      const pass = swPass || (await idbGet('pass'));
      if (!pass) return;
      const reg = self.registration;
      let s = e.newSubscription || (await reg.pushManager.getSubscription());
      if (!s) s = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64uDec('${VAPID.raw}') });
      if (!s) return;
      await fetch(B + '/push/subscribe?pw=' + encodeURIComponent(pass), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pw: pass, name: '', sub: s.toJSON() }) });
    } catch (x) { }
  })());
});
self.addEventListener('notificationclick', e => {
  e.notification.close();
  const url = (e.notification.data && e.notification.data.url) || '/';
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(list => {
    for (const c of list) { if (c.url && c.url.includes(url.replace(/\\/$/, '')) && 'focus' in c) return c.focus(); }
    return self.clients.openWindow(url);
  }));
});
async function nf(req) {
  try { const r = await fetch(req); if (r.ok) { const c = await caches.open(CACHE); c.put(req, r.clone()); } return r; }
  catch (e) { const hit = await caches.match(req); return hit || Response.error(); }
}
async function cf(req) {
  const hit = await caches.match(req);
  if (hit) return hit;
  const r = await fetch(req);
  if (r.ok) { const c = await caches.open(CACHE); c.put(req, r.clone()); }
  return r;
}
self.addEventListener('fetch', e => {
  if (e.request.method !== 'GET') return;
  const u = new URL(e.request.url);
  if (u.pathname === B + '/events' || u.pathname.startsWith(B + '/admin')) return;
  const inside = B ? (u.pathname === B || u.pathname.startsWith(B + '/')) : true;
  if (!inside) return;
  const t = u.pathname.slice(B.length);
  if (t === '/' || t === '/history' || t === '/qr') e.respondWith(nf(e.request));
  else e.respondWith(cf(e.request));
});`;

const ADMIN_PAGE = `<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Админка — ${ROOM_NAME}</title>
<style>
  :root { --bg:#0f1420; --panel:#1a2130; --line:#2a3547; --text:#e8ecf3; --muted:#8b98ad; --accent:#4f8cff; --err:#ff7676; --ok:#7ddc8a; --field:#0c1018; }
  body.light { --bg:#f2f4f8; --panel:#ffffff; --line:#dce2ec; --text:#1c2430; --muted:#66738a; --accent:#2f6bec; --err:#d43c3c; --ok:#1d8a34; --field:#eef1f6; }
  * { box-sizing:border-box; margin:0; }
  body { font-family:-apple-system,'Segoe UI',Roboto,sans-serif; background:var(--bg); color:var(--text); min-height:100vh; padding:0 0 40px; }
  header { display:flex; align-items:center; justify-content:space-between; padding:12px 16px; background:var(--panel); border-bottom:1px solid var(--line); position:sticky; top:0; z-index:2; }
  header h1 { font-size:17px; font-weight:600; }
  main { max-width:720px; margin:16px auto; padding:0 12px; }
  section { background:var(--panel); border:1px solid var(--line); border-radius:14px; padding:14px; margin-bottom:14px; }
  h2 { font-size:15px; margin-bottom:10px; color:var(--muted); text-transform:uppercase; letter-spacing:.04em; }
  input, select, button { font-size:14px; }
  input, select { background:var(--field); border:1px solid var(--line); border-radius:10px; padding:9px 12px; color:var(--text); outline:none; }
  input:focus, select:focus { border-color:var(--accent); }
  button { background:var(--accent); color:#fff; border:none; border-radius:10px; padding:9px 14px; cursor:pointer; }
  button.ghost { background:none; border:1px solid var(--line); color:var(--muted); }
  button.danger { background:#c0392b; }
  button.mini { padding:5px 10px; font-size:13px; border-radius:8px; }
  .row { display:flex; gap:8px; flex-wrap:wrap; align-items:center; margin-top:8px; }
  .urow, .rrow { display:flex; gap:8px; align-items:center; padding:8px 10px; border:1px solid var(--line); border-radius:10px; margin-bottom:6px; }
  .urow .nm { flex:1; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .cnt { color:var(--muted); font-size:13px; }
  .on { color:var(--ok); font-size:12px; }
  .err { color:var(--err); font-size:13px; margin-top:6px; min-height:16px; }
  .tok { color:var(--muted); font-size:12px; word-break:break-all; }
  .hint { color:var(--muted); font-size:12px; margin-top:6px; }
  #login { max-width:340px; margin:18vh auto; text-align:center; }
  #login h1 { margin-bottom:14px; font-size:20px; }
  #pw { width:100%; margin-bottom:10px; text-align:center; }
  #out { font-size:13px; padding:7px 12px; }
  .empty { color:var(--muted); font-size:13px; padding:6px 2px; }
</style>
</head>
<body>
<div id="login">
  <h1>Админка</h1>
  <input id="pw" type="password" placeholder="Пароль админки" autocomplete="off">
  <button id="loginBtn">Войти</button> <button id="loginTheme" class="ghost" title="Сменить тему">☀️</button>
  <div class="err" id="lgErr"></div>
</div>
<div id="panel" style="display:none">
  <header><h1>Админка — ${ROOM_NAME}</h1><button id="themeBtn" class="ghost" title="Сменить тему">☀️</button><button id="out" class="ghost">Выйти</button></header>
  <main>
  <section>
    <h2>Пользователи</h2>
    <div id="usersList"><div class="empty">Загрузка…</div></div>
    <div class="row">
      <input id="nuName" placeholder="Новый ник" maxlength="32" style="flex:1;min-width:140px">
      <button id="nuBtn">Создать</button>
    </div>
    <div class="tok" id="nuToken"></div>
    <div class="hint">Создание резервирует ник. Объединение переносит все сообщения одного пользователя другому, после чего первый ник освобождается.</div>
    <div class="row">
      <span>Объединить:</span>
      <select id="mgFrom"></select>
      <span>→</span>
      <select id="mgInto"></select>
      <button id="mgBtn">Перенести</button>
    </div>
    <div class="err" id="uErr"></div>
  </section>
  <section>
    <h2>Комнаты</h2>
    <div id="roomsList"><div class="empty">Загрузка…</div></div>
    <div class="row">
      <input id="nrTitle" placeholder="Название новой комнаты" maxlength="60" style="flex:1;min-width:160px">
      <button id="nrBtn">Создать</button>
    </div>
    <div class="err" id="rErr"></div>
  </section>
  <section>
    <h2>Пароль админки</h2>
    <div class="row">
      <input id="pwOld" type="password" placeholder="Текущий пароль" style="flex:1;min-width:140px">
      <input id="pwNew" type="password" placeholder="Новый (от 6 символов)" style="flex:1;min-width:140px">
      <input id="pwRep" type="password" placeholder="Повтор нового" style="flex:1;min-width:140px">
      <button id="pwBtn">Сменить</button>
    </div>
    <div class="err" id="pwErr"></div>
  </section>
  </main>
</div>
<script>
const B = '${BASE}';
let T = localStorage.getItem('dchat_admin') || '';
const $ = (id) => document.getElementById(id);
async function api(path, body) {
  const r = await fetch(B + path, {
    method: body ? 'POST' : 'GET',
    headers: body ? { 'Content-Type': 'application/json', 'X-Admin-Token': T } : { 'X-Admin-Token': T },
    body: body ? JSON.stringify(body) : undefined
  });
  let j = null;
  try { j = await r.json(); } catch (e) { }
  if (r.status === 401) { localStorage.removeItem('dchat_admin'); T = ''; showLogin('Сессия истекла — войдите снова'); throw new Error('unauth'); }
  if (!r.ok) throw new Error((j && j.error) || 'Ошибка ' + r.status);
  return j;
}
function showLogin(msg) {
  $('panel').style.display = 'none';
  $('login').style.display = '';
  $('lgErr').textContent = msg || '';
}
function showPanel() {
  $('login').style.display = 'none';
  $('panel').style.display = '';
  refresh();
}
async function refresh() {
  try {
    const u = await api('/admin/users');
    const r = await api('/admin/rooms');
    renderUsers(u);
    renderRooms(r);
  } catch (e) { if (e.message !== 'unauth') $('uErr').textContent = e.message; }
}
function renderUsers(u) {
  const box = $('usersList');
  box.innerHTML = '';
  if (!u.users.length) box.innerHTML = '<div class="empty">Никто не зарегистрирован</div>';
  const f1 = $('mgFrom'), f2 = $('mgInto');
  const selFrom = f1.value, selInto = f2.value;
  f1.innerHTML = ''; f2.innerHTML = '';
  for (const x of u.users) {
    const row = document.createElement('div');
    row.className = 'urow';
    const nm = document.createElement('span');
    nm.className = 'nm';
    nm.textContent = x.name;
    const cnt = document.createElement('span');
    cnt.className = 'cnt';
    cnt.textContent = x.count ? x.count + ' сообщ.' : '';
    const on = document.createElement('span');
    on.className = 'on';
    on.textContent = x.online ? 'в сети' : '';
    const del = document.createElement('button');
    del.className = 'mini danger';
    del.textContent = 'Удалить';
    del.onclick = () => deleteUser(x.name);
    row.appendChild(nm); row.appendChild(cnt); row.appendChild(on); row.appendChild(del);
    box.appendChild(row);
    const o1 = document.createElement('option'); o1.value = x.name; o1.textContent = x.name; f1.appendChild(o1);
    const o2 = document.createElement('option'); o2.value = x.name; o2.textContent = x.name; f2.appendChild(o2);
  }
  if (selFrom) f1.value = selFrom;
  if (selInto) f2.value = selInto;
}
function renderRooms(r) {
  const box = $('roomsList');
  box.innerHTML = '';
  if (!r.rooms.length) box.innerHTML = '<div class="empty">Комнат нет</div>';
  for (const x of r.rooms) {
    const row = document.createElement('div');
    row.className = 'rrow';
    const nm = document.createElement('span');
    nm.className = 'nm';
    nm.textContent = x.title + ' (' + x.slug + ')';
    const cnt = document.createElement('span');
    cnt.className = 'cnt';
    cnt.textContent = x.count ? x.count + ' сообщ.' : '';
    row.appendChild(nm); row.appendChild(cnt);
    if (x.slug !== 'general' && x.slug !== 'broadcast') {
      const del = document.createElement('button');
      del.className = 'mini danger';
      del.textContent = 'Удалить';
      del.onclick = () => deleteRoom(x.slug, x.title);
      row.appendChild(del);
    }
    box.appendChild(row);
  }
}
async function deleteUser(name) {
  if (!confirm('Удалить пользователя «' + name + '» и ВСЮ его историю во всех комнатах? Действие необратимо.')) return;
  try { await api('/admin/users/delete', { name: name }); await refresh(); }
  catch (e) { $('uErr').textContent = e.message; }
}
async function deleteRoom(slug, title) {
  if (!confirm('Удалить комнату «' + title + '» и всю её историю? Действие необратимо.')) return;
  try { await api('/admin/rooms/delete', { slug: slug }); await refresh(); }
  catch (e) { $('rErr').textContent = e.message; }
}
$('loginBtn').onclick = async () => {
  $('lgErr').textContent = '';
  const pw = $('pw').value;
  if (!pw) return;
  try {
    const r = await fetch(B + '/admin/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pw: pw }) });
    if (r.status !== 200) { $('lgErr').textContent = 'Неверный пароль'; return; }
    const j = await r.json();
    T = j.token;
    localStorage.setItem('dchat_admin', T);
    showPanel();
  } catch (e) { $('lgErr').textContent = 'Сервер недоступен'; }
};
$('pw').onkeydown = (e) => { if (e.key === 'Enter') $('loginBtn').click(); };
$('out').onclick = () => { localStorage.removeItem('dchat_admin'); T = ''; showLogin(''); };
$('nuBtn').onclick = async () => {
  const nm = $('nuName').value.trim();
  $('nuToken').textContent = '';
  if (!nm) return;
  try {
    const j = await api('/admin/users/create', { name: nm });
    $('nuName').value = '';
    $('nuToken').textContent = 'Ник создан. Токен владельца (для входа под этим ником): ' + j.token;
    await refresh();
  } catch (e) { $('uErr').textContent = e.message; }
};
$('mgBtn').onclick = async () => {
  const from = $('mgFrom').value, into = $('mgInto').value;
  if (!from || !into) return;
  if (from === into) { $('uErr').textContent = 'Выбери разных пользователей'; return; }
  if (!confirm('Все сообщения «' + from + '» перейдут к «' + into + '», ник «' + from + '» освободится. Продолжить?')) return;
  try { await api('/admin/users/merge', { from: from, into: into }); await refresh(); }
  catch (e) { $('uErr').textContent = e.message; }
};
$('nrBtn').onclick = async () => {
  const t = $('nrTitle').value.trim();
  if (!t) return;
  try { await api('/admin/rooms/create', { title: t }); $('nrTitle').value = ''; await refresh(); }
  catch (e) { $('rErr').textContent = e.message; }
};
$('pwBtn').onclick = async () => {
  const old = $('pwOld').value, nw = $('pwNew').value, rp = $('pwRep').value;
  if (nw.length < 6) { $('pwErr').textContent = 'Минимум 6 символов'; return; }
  if (nw !== rp) { $('pwErr').textContent = 'Пароли не совпадают'; return; }
  try {
    const j = await api('/admin/password', { old: old, new: nw });
    T = j.token;
    localStorage.setItem('dchat_admin', T);
    $('pwOld').value = $('pwNew').value = $('pwRep').value = '';
    $('pwErr').textContent = 'Пароль изменён';
  } catch (e) { $('pwErr').textContent = e.message; }
};
const TH_KEY = 'dchat_admin_theme';
function currentTheme() {
  let t = localStorage.getItem(TH_KEY);
  if (!t) t = (window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches) ? 'light' : 'dark';
  return t;
}
function applyTheme(t) {
  document.body.classList.toggle('light', t === 'light');
  const icon = t === 'light' ? '🌙' : '☀️';
  $('themeBtn').textContent = icon;
  $('loginTheme').textContent = icon;
}
$('themeBtn').onclick = $('loginTheme').onclick = () => {
  const t = currentTheme() === 'light' ? 'dark' : 'light';
  localStorage.setItem(TH_KEY, t);
  applyTheme(t);
};
applyTheme(currentTheme());
if (T) showPanel(); else showLogin('');
</script>
</body>
</html>`;

const HTML = `<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="manifest" href="${BASE}/manifest.webmanifest">
<meta name="theme-color" content="#0f1420" media="(prefers-color-scheme: dark)">
<meta name="theme-color" content="#f2f4f8" media="(prefers-color-scheme: light)">
<link rel="apple-touch-icon" href="${BASE}/icon-192.png">
<link rel="icon" type="image/png" href="data:image/png;base64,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">
<meta name="mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">
<title>${ROOM_NAME}</title>
<style>
  :root { --bg:#0f1420; --panel:#1a2130; --line:#2a3547; --text:#e8ecf3; --muted:#8b98ad; --accent:#4f8cff; --mine:#2b4a7a; --field:#0c1018; --mine-author:#9ec1ff; --err:#ff7676; }
  body.light { --bg:#f2f4f8; --panel:#ffffff; --line:#dce2ec; --text:#1c2430; --muted:#66738a; --accent:#2f6bec; --mine:#d6e6ff; --field:#eef1f6; --mine-author:#1d4fb8; --err:#d43c3c; }
  * { box-sizing:border-box; margin:0; }
  html, body { height:100%; }
  body { font-family:-apple-system,'Segoe UI',Roboto,sans-serif; background:var(--bg); color:var(--text); display:flex; flex-direction:column; }
  header { display:flex; align-items:center; justify-content:space-between; padding:12px 16px; background:var(--panel); border-bottom:1px solid var(--line); }
  header h1 { font-size:16px; font-weight:600; }
  #online { font-size:12px; color:var(--muted); }
  #rename, #bell, #theme, #exit, #rooms { background:none; border:none; color:var(--muted); cursor:pointer; font-size:14px; padding:2px 6px; }
  #rename:hover, #bell:hover, #theme:hover, #exit:hover, #rooms:hover { color:var(--accent); }
  .roommenu { position:fixed; top:50px; right:10px; background:var(--panel); border:1px solid var(--line); border-radius:12px; padding:6px; display:none; flex-direction:column; gap:2px; z-index:60; min-width:200px; max-width:90vw; box-shadow:0 8px 24px rgba(0,0,0,.35); }
  .roommenu .row { display:flex; align-items:stretch; }
  .roommenu .rname { flex:1; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .roommenu .rdel { width:30px; background:none; border:none; color:var(--muted); cursor:pointer; font-size:12px; }
  .roommenu .rdel:hover { color:var(--err); }
  .roommenu .rclr { border-top:1px solid var(--line); margin-top:4px; padding-top:10px; color:var(--muted); text-align:left; }
  .roommenu .rclr:hover { color:var(--err); }
  .roommenu .radd { border-top:1px solid var(--line); margin-top:4px; padding-top:10px; color:var(--muted); }
  .roommenu .radd:hover { color:var(--accent); }
  .roommenu button { background:none; border:none; color:var(--text); text-align:left; padding:10px 12px; border-radius:8px; cursor:pointer; font-size:14px; }
  .roommenu button:hover { background:var(--field); }
  .roommenu button.sel { color:var(--accent); font-weight:600; }
  .roommenu button.sel:hover { background:none; }
  .hdr-right { display:flex; align-items:center; gap:8px; max-width:60%; }
  #chat { flex:1; overflow-y:auto; padding:16px; display:flex; flex-direction:column; gap:10px; }
  .msg { max-width:78%; padding:9px 13px; border-radius:14px; background:var(--panel); line-height:1.4; word-wrap:break-word; white-space:pre-wrap; }
  .msg .author { font-size:12px; color:var(--accent); font-weight:600; margin-bottom:3px; }
  .msg .time { font-size:10px; color:var(--muted); text-align:right; margin-top:3px; }
  .msg.mine { align-self:flex-end; background:var(--mine); }
  .msg.mine .author { color:var(--mine-author); }
  .msg .author, .msg .time { display:block; }
  .tools { display:inline-flex; gap:8px; margin-left:8px; }
  .tbtn { background:none; border:none; color:var(--muted); cursor:pointer; font-size:11px; padding:0; }
  .tbtn:hover { color:var(--accent); }
  .edited { font-size:10px; color:var(--muted); margin-right:6px; }
  .smile { height: 1.3em; vertical-align: -0.25em; }
.mention { color:var(--accent); font-weight:600; cursor:pointer; }
  .suggest { position:fixed; bottom:64px; left:16px; right:16px; max-height:36vh; overflow-y:auto; background:var(--panel); border:1px solid var(--line); border-radius:12px; box-shadow:0 8px 24px rgba(0,0,0,.35); display:none; flex-direction:column; z-index:5; }
  .suggest button { background:none; border:none; color:var(--text); font-size:14px; padding:10px 14px; cursor:pointer; text-align:left; }
  .suggest button:hover, .suggest button.sel { background:var(--field); }
  #status { font-size:12px; color:var(--muted); padding:4px 16px; }
  #smiley { background:none; border:none; font-size:20px; cursor:pointer; padding:2px 8px; border-radius:12px; }
  #smiley:hover { background:var(--field); }
  .smilepanel { display:none; position:fixed; left:16px; right:16px; bottom:64px; max-height:40vh; overflow-y:auto; background:var(--panel); border:1px solid var(--line); border-radius:12px; padding:8px; grid-template-columns:repeat(auto-fill,minmax(44px,1fr)); gap:2px; z-index:5; box-shadow:0 8px 24px rgba(0,0,0,.35); }
  .smilepanel button { background:none; border:none; padding:4px; cursor:pointer; border-radius:8px; }
  .smilepanel button:hover { background:var(--field); }
  .smilepanel img { width:28px; height:28px; display:block; }
  footer { display:flex; gap:8px; padding:12px 16px; background:var(--panel); border-top:1px solid var(--line); }
  #input { flex:1; background:var(--field); border:1px solid var(--line); border-radius:20px; padding:11px 16px; color:var(--text); font-size:15px; outline:none; }
  #input:focus { border-color:var(--accent); }
  #send { background:var(--accent); color:#fff; border:none; border-radius:20px; padding:11px 20px; font-size:15px; cursor:pointer; }
  #send:disabled { opacity:.5; }
  /* вход */
  #gate { position:fixed; inset:0; background:var(--bg); display:flex; align-items:center; justify-content:center; z-index:10; }
  #gate .card { background:var(--panel); border:1px solid var(--line); border-radius:14px; padding:28px; width:min(360px,90vw); display:flex; flex-direction:column; gap:12px; }
  #gate h2 { font-size:18px; }
  #gate input { background:var(--field); border:1px solid var(--line); border-radius:10px; padding:11px 14px; color:var(--text); font-size:15px; outline:none; }
  #gate button { background:var(--accent); color:#fff; border:none; border-radius:10px; padding:12px; font-size:15px; cursor:pointer; }
  #gate .err { color:var(--err); font-size:13px; min-height:1em; }
</style>
</head>
<body>
<div id="gate">
  <div class="card">
    <h2>${ROOM_NAME}</h2>
    <input id="name" placeholder="Как тебя зовут?" maxlength="24" autocomplete="nickname">
    <input id="pass" type="password" placeholder="Код-приглашение" autocomplete="off" autocapitalize="off">
    <div class="err" id="err"></div>
    <button id="join">Войти</button>
  </div>
</div>
<header><h1 id="title">${ROOM_NAME}</h1><div class="hdr-right"><div id="online"></div><button id="rooms" title="Комнаты">#</button><button id="theme" title="Переключить тему">☀️</button><button id="bell" title="Уведомления">🔔</button><button id="rename" title="Сменить имя">✎</button><button id="npw" title="Пароль ника (для входа с других устройств)">🔒</button><button id="exit" title="Выйти из чата">⎋</button></div></header>
<div id="roommenu" class="roommenu"></div>
<div id="chat"></div>
<div id="status"></div>
<div id="suggest" class="suggest"></div>
<div id="smilepanel" class="smilepanel"></div>
<footer>
  <input id="input" placeholder="Сообщение…" maxlength="2000" autocomplete="off">
  <button id="smiley" title="Смайлы" type="button">😀</button>
  <button id="send">➤</button>
</footer>
<script>
const name = localStorage.getItem('chat_name') || '';
let pass = localStorage.getItem('chat_pass') || '';
let room = (new URLSearchParams(location.search).get('room') || localStorage.getItem('chat_room') || 'general').replace(/[^a-z0-9_-]/g, '').slice(0, 32) || 'general';
if (new URLSearchParams(location.search).get('room')) localStorage.setItem('chat_room', room);
const B = '${BASE}';
const chat = document.getElementById('chat');
const statusEl = document.getElementById('status');
const onlineEl = document.getElementById('online');
const input = document.getElementById('input');
const sendBtn = document.getElementById('send');
let es = null;
let my = {};

function roomTitle(slug) { return (roomList.find(r => r.slug === slug) || {}).title || slug; }
let roomList = [{ slug: 'general', title: 'Общий' }];
function applyRoomTitle() {
  const t = document.getElementById('title');
  if (t) t.textContent = '${ROOM_NAME}' + (roomList.length > 1 ? ' — ' + roomTitle(room) : '');
}
async function switchRoom(slug) {
  if (!slug || slug === room) { hideRoomMenu(); return; }
  room = slug;
  localStorage.setItem('chat_room', slug);
  try { history.replaceState(null, '', B + '/?room=' + encodeURIComponent(slug)); } catch (e) { }
  chat.innerHTML = '';
  my = {}; saveMy();
  if (es) { es.close(); es = null; }
  statusEl.textContent = '';
  applyRoomTitle();
  paintRoomMenu();
  const ok = await loadHistory();
  if (ok !== true && ok !== 'taken') statusEl.textContent = 'не удалось загрузить историю';
  connect();
  syncKeyToSW();
  hideRoomMenu();
}
function paintRoomMenu() {
  const menu = document.getElementById('roommenu');
  if (!menu) return;
  menu.innerHTML = roomList.map(r => '<div class="row"><button class="rname' + (r.slug === room ? ' sel' : '') + '" data-room="' + esc(r.slug) + '">' + esc(r.title) + '</button>' + (r.slug !== 'general' ? '<button class="rdel" data-room="' + esc(r.slug) + '" title="Удалить комнату">✕</button>' : '') + '</div>').join('') + '<button class="rclr" data-room="' + esc(room) + '">🧹 Очистить историю комнаты</button><button class="radd">+ Новая комната</button>';
}
function hideRoomMenu() { const menu = document.getElementById('roommenu'); if (menu) menu.style.display = 'none'; }
async function loadRooms() {
  try {
    const r = await fetch(B + '/rooms?pw=' + encodeURIComponent(pass));
    if (r.status === 200) {
      const j = await r.json();
      if (Array.isArray(j) && j.length) { roomList = j; applyRoomTitle(); paintRoomMenu(); }
    }
  } catch (e) { }
}
document.getElementById('rooms').onclick = (e) => {
  e.stopPropagation();
  const menu = document.getElementById('roommenu');
  if (!menu) return;
  if (menu.style.display === 'flex') { hideRoomMenu(); return; }
  paintRoomMenu();
  menu.style.display = 'flex';
};
document.addEventListener('click', (e) => {
  const menu = document.getElementById('roommenu');
  if (menu && menu.style.display === 'flex' && !menu.contains(e.target)) hideRoomMenu();
});
document.getElementById('roommenu').addEventListener('click', async (e) => {
  const del = e.target.closest('.rdel');
  if (del) {
    const slug = del.dataset.room;
    const r = roomList.find(x => x.slug === slug);
    if (!r) return;
    if (!confirm('Удалить комнату «' + r.title + '» и всю её историю?\\nДействие необратимо.')) return;
    const dp = prompt('Админ-пароль для удаления комнат:');
    if (!dp) return;
    try {
      const resp = await fetch(B + '/rooms/delete', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pw: pass, slug, dp }) });
      if (resp.status === 403) { alert('Неверный админ-пароль'); return; }
      if (resp.status === 401) { logout(); return; }
      if (resp.status === 200) { hideRoomMenu(); loadRooms(); if (room === slug) switchRoom('general'); }
    } catch (err) { }
    return;
  }
  const clr = e.target.closest('.rclr');
  if (clr) {
    const slug = clr.dataset.room;
    const r = roomList.find(x => x.slug === slug);
    if (!r) return;
    if (!confirm('Удалить ВСЮ историю комнаты «' + r.title + '»?\\nУ всех участников лента очистится. Действие необратимо.')) return;
    const dp = prompt('Пароль для удаления истории:');
    if (!dp) return;
    try {
      const resp = await fetch(B + '/rooms/clear', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pw: dp, room: slug }) });
      if (resp.status === 401) { alert('Неверный пароль удаления'); return; }
      if (resp.status === 200) { chat.querySelectorAll('.msg').forEach(x => x.remove()); }
    } catch (err) { }
    return;
  }
  const add = e.target.closest('.radd');
  if (add) {
    const t = prompt('Название новой комнаты:');
    if (!t || !t.trim()) return;
    try {
      const resp = await fetch(B + '/rooms', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pw: pass, title: t.trim() }) });
      if (resp.status === 401) { logout(); return; }
      if (resp.status === 200) {
        const j = await resp.json();
        if (j && j.slug) { await loadRooms(); switchRoom(j.slug); }
      }
    } catch (err) { }
    return;
  }
  const b = e.target.closest('.rname');
  if (b && b.dataset.room) switchRoom(b.dataset.room);
});
applyRoomTitle();
try { my = JSON.parse(localStorage.getItem('chat_my') || '{}'); } catch (e) { my = {}; }
function saveMy() {
  const keys = Object.keys(my);
  if (keys.length > 300) keys.slice(0, keys.length - 300).forEach(k => delete my[k]);
  localStorage.setItem('chat_my', JSON.stringify(my));
}
${ENC_HELPERS}
let encKeyCache = null;
function encKeyFor(p) {
  if (!encKeyCache || encKeyCache.pass !== p) encKeyCache = { pass: p, key: deriveEncKey(p).catch(e => { console.warn('Шифрование недоступно (нужен https или localhost):', e); return null; }) };
  return encKeyCache.key;
}
async function encryptMsg(t) {
  try { const key = await encKeyFor(pass); if (!key) return t; const iv = crypto.getRandomValues(new Uint8Array(12)); const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(t)); return ENC_PREFIX + b64uEnc(iv) + ':' + b64uEnc(new Uint8Array(ct)); }
  catch (e) { return t; }
}
async function decryptMsg(s) {
  if (!isEnc(s)) return s;
  try { return await decryptText(s, pass); } catch (e) { return '🔒 зашифровано (не удалось расшифровать)'; }
}
async function syncKeyToSW() {
  try {
    const reg = await navigator.serviceWorker.getRegistration(B + '/');
    if (reg && reg.active && pass) reg.active.postMessage({ type: 'enc-key', pass });
  } catch (e) { }
}

function updateBell() {
  const b = document.getElementById('bell');
  if (!('Notification' in window)) { b.textContent = '🔕'; return; }
  b.textContent = Notification.permission === 'denied' ? '🔕' : '🔔';
  b.title = Notification.permission === 'granted' ? 'Push-уведомления включены' : 'Включить push-уведомления';
}
function notify(name, text) {
  if (!('Notification' in window) || Notification.permission !== 'granted') return;
  try {
    const n = new Notification(name, { body: text.length > 160 ? text.slice(0, 160) + '…' : text, tag: 'chat-msg' });
    n.onclick = () => { window.focus(); n.close(); };
  } catch (e) { /* старые браузеры */ }
  if (navigator.vibrate) { try { navigator.vibrate(150); } catch (e) { } }
}

function esc(t) { const d = document.createElement('div'); d.textContent = t; return d.innerHTML; }
const known = new Set();
function addKnown(n) { if (n) known.add(String(n)); }
const TOKEN_RE = /@([A-Za-z0-9_А-Яа-яЁё.\-]{1,32})/g;
function nickOf(token) {
  const t = token.toLowerCase();
  for (const n of known) { const ln = String(n).toLowerCase(); if (ln === t || (t.length >= 3 && ln.startsWith(t))) return n; }
  return null;
}
// смайлы QIP (колобки, набор «QIP Russian Edition»), вшиты как data URI
const SMILE_LIST = [
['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',[":)",":-)","=)"]],
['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',[":(",":-("]],
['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',[";)",";-)"]],
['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',[":P",":-P",":p",":-p"]],
['R0lGODlhFAAUAPc3AEA0EP/mINLu/////+7y8vraHP/iIHllPKGZfaGVeWlVIG1VCOa+FPreHJGFZebm4tahDN7e2tLOxs6ZCJ11CNbSyurCFI1pCGVQHKWBDO7OGNrW0tKyFPbWHLaNDF1IFMalFHlpPG1QCKWZgdquEK6NEMKRCGFMGNbWzurGFKWJEPLOGHVlOHFdMO7SHOK2EK59BJl9EL6RCJltBLqJCGlICHVhNAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACH/C05FVFNDQVBFMi4wAwEAAAAh+QQJCgA3ACwAAAAAFAAUAAAI+QBvCBxIsKBBggRQjAhx4kSIERUIHBT4AMECFRw0aACRYQGCBwc3sIjhokCDBgU6aGBwgcWGghEUgChgwECAmwZSWvCgIMJAAg5K0LxJNEDOFQwyOJB4Q8KCDgYASC0qFUAKEgskCEwgFABRrwG85gTwgkICgQc4NCjKNkADpCYOCFSQoqrdu1InKBCIwQKAAQME/A0smDCACRjQchhc2LBhGXJvJFDBmHFhAYJnnG26gMHfxpg/Hxah9QbQDH5BFwYAgcLSgTE9eLYsFQIMDD4JbrBxgQTeCRdaoDj4IIEICiYgQKBBocbHiaYrIDjw4cMBBBGhazcYEAAh+QQFCgA3ACwAAAAAFAAUAAAI9wBvCBxIsKDBgwgTEkAxIsSJEyFGVCCQ8AGCBSo4aNAAIsMCBA8ObmARw0WBBg0KdNDA4AKLDQUjKABRwICBADgNqLTgQUGEgQQclKiJs2gAnSsYZHBA8YaEBR0MAJhqdCqAFCQWSBCYYCiAol8DfNUJ4AWFBAIPcGhgtG2ABklNHBCoIIXVu3inTlAgEIMFAAMGCAAseHBhABMwpOVA2PDhwzLm3kigonFjwwIGz0DrdAEDwI4zg0YsYuuNoBn+hjYMAAIFpgNlevh8eSoEGBh+Etxg4wKJvBMutEBx8EECERRMQIBAg0INkAorIDjw4cMBBBMLBgQAOw==',[":D",":-D",":))",":-))"]],
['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',[":O",":o","=-O",":-O"]],
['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',["8)","8-)","B)","B-)"]],
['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',[":'(",":(("]],
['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',[":-["]],
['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',["O:)","O:-)","0=)"]],
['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',[":X",":-X"]],
['R0lGODlhJAAbAIQIAAAAAP7jIEE0EPjYHO7KFvf5++S6EdjXz2lQEdSoDq6JDKGXe3ZjN9uyEWRMEZl1Cc6aCJJrBZGFZWtXJXlpQNLOxubm4l1IFKl7Br6RCKWdhZ2VefreIOLi3gAAAAAAACH/C05FVFNDQVBFMi4wAwEAAAAh/j9CdWlsdCB3aXRoIEdJRiBNb3ZpZSBHZWFyIDQuMApEZXNpZ24gYnkgQWl3YW4gKGFpd2FuQHlhbmRleC5ydSkAIfkECdAAAAAsAAAAACQAGwAACP8AAQgcSLCgwYMIEypcyLChw4cQIxIscEADBQcOKGg4UEDiQQsLEChoQIBAAgUIFljwSPAAgwcDBnCIOYCAgQcMDrAEcGBCggEBggqNSUDBBJ0SC0hQAFSo05oGMEjoGLECgqYCsgbIKiBAzQQIKkhcwHRrgbMCzhYQAPXBAokMGgBNyzXrWqgZKEhEQGDu2rp3bUJAsLdvUK4DuHoVTDgig59OIy9uoIDBWAWGJS82kODBBokHEBiI6ZRryQSDxUZUirlvYrZQGySIMNVjaAUGSuq2KRuDA6S2GURIYKC4AdkQIhzdKRCkgwcZUCuI4GBBB+YDKS5gcOECgwUcsYsJH0++vPnzCwMCACH5BAnQAAAALAAAAAAkABsAhQAAAP7jIGFMGPfXGO7IDkE0EPj6/NGnD6R7CIh7Vdm3FuO5Eerq56+nkbyWDmxYJ5Z4FbCFENvb1X1pMMiZC45pE4NrL5SHZ7aynZF2JV1IFGVQHOquAKGFIKqRIL6hHLqyocKNCAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAj/AAEIHEiwoMGDCBMqXMiwocOHECMONCABQ4IHAh4kaCDBgESDDEBYgOBAAQEFDiBYwMDg40AGFzIcIDCg5oCTFDJcaPmRQQIPCgYEGDq0JoEDERLwhGigQYegAQpIjSr15gEIDTxClGABagEDYL+GJbDAwQQJERtAIDD0q9S3BgpYxRoxwQehUeO+dXtTQVKGAgILfAC1bdW3Rss+EBhYgEEBHAgQcLyhMNHLRclS2ABAgGQOjgd6niyYMF7MRI0iXdxYcmgACATgHSAggQOaqBGTPYAggeyiAhCIZtsYgdoFNYlODZCYQoUGsQMHmDwwtlACDgRImDDTJnPmiZGebBVwe3rw4bQDI2gKYSZNmzd3h3huILps6gKt43bsM8KBBZIFuIACSEGgFAAauDeZcNU19hpMGThwgAILLHDAARREYMFOohXnEAMYTFBBBA5Q4AACFUzAkksEUdTARRpoxJFWLNZo44045uhQQAAh+QQJ0AAAACwAAAAAJAAbAIUAAAD+4yBhTBjvyA731xdBNBD5+/3Qpg+jewjZthWIe1XkuRC9lg3q6uhsWCeWeBWxhQ+wqJLc3NaCajDImQt9aS+NahKTh2e2sp2RdiVlUBzqrgBdSBShhSCqkSC+oRy6sqHCjQgAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAI/wABCBxIsKDBgwgTKlzIsKHDhxAjDjQgAYMCBwIcKIggwYBEgw1ATHjAIMGABAweTMDQ4OPABhcyHBhAoCaBkxQyXGj5sYECDwkIBBg6tOaAAxAU8IRoIEKHoESjGj3wIIJHiBImQI0qdcACBhUkRIzwYEDUAmgDoC1wk2qEiAo+CB1awIDdundPJo3oYKtaA2vRAvbKwEFEDX7rBlaMUwNfv2rRElg7QK/hhgIyK2BAkytRowsOIFCQWYBCARsqCyhb03MA0BQsCKi8wfTB2QNKT5hp8/Pa0BAqlFZ9EIGAuQRWz6RZE63X0CFkm30tAMFts6VHQziwoHLlBQsSIF19oMB45gC5i89Gz0AAzAwMDiQAf+AABQgTdgrgTN26wdnJZWZdAxhUYAEEDFDAAAIWVMASAObhZltBxjEXgG0URXARBxpxdJUAvOXmn0ERTuhQadW5pOKKLLY4UEAAIfkECdAAAAAsAAAAACQAGwCFAAAA/uQgYUwY99cY78gNQTQQo3sI2bYV9/n80aYO47kQvZYNbFgmiXtWsKiS6+volXcUsYUOxpcL3NzWg2svtrKdfWk0kXYlZVAci2kQlYlp6q4AXUgUkYFdoYUgqpEgvqEcurKhwo0I+t4gAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACP8AAQgcSLCgwYMIEypcyLChw4cQIw5EMKFCAwYCGDRwMAGBRIMPQlCAsOAAgQMLIFCo8ODjwAcaLiQgMKDmgJMSLmho+fFBgw8HBgQYOrQmgQQRGvCEiMCBh6BEoxpNAMGBR4gTKECNKpWAggUWJkR0AIEAV64jblJ1ELEBCKFnAxQoEODmgaQRGWzlWgABggI3vzKIiGHvXLp959qVgCHv1r5+ISs+GWHwQwGYaQ49LHeyggQGMAtoKGADAQICasY1qkCCgNMbRit8jTqzTamBkYo+LRthaLioT9skcPjzgtRFBRiYbVa0gQQKTs9VoOBAAhEQQmMOgFphaLMEjl9JWJDgAPUECSREoNBBwAKzA5Qzj4/ZQAULGSIskCDBQAYLLGlHW28H/aaZABQ5cFFGG3UEgAAz3SSfd6IRqBAHzrmk4YYcdkhQQAAh+QQJ0AAAACwAAAAAJAAbAIUAAAD+4yBhTBjuyA731xhBNBDSpw/5+/2jewjjuRDYtxa9lw1sWCeJe1axhQ+xqZPr6+mVdxTHmAvc3NaDay+Th2d9ajSRdiW2sp1dSBRlUByLZxLqrgChhSCqkSC+oRy6sqHCjQj63iAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAI/wABCBxIsKDBgwgTKlzIsKHDhxAjDjwwAUMDBgIYNHgw4YBEgxBAUIiwQMEABQsiUMAA4eNACBUuGBhAoCaBkxIuVGj5EUIDDwoIBBg6tOYAAw4a8IR44EGHoESjGjUQ4YFHiBMoQI0qdUCCBRYmRHwQYQDRAmgDoC0g4ibVBxEbfBCq9oDdAnYPFLipIGlEBlvxrkWr9+ZXBhE1BNY7uLBXCRr+BqW7lkBltw4QOxTAeQFNrl0TGEDAWQBDARwGDBCQwCZXm48FqOZgOqHs1Zxnuh661ivS0qprHyRNl4CAmTQtF1DtO4SA4gIQ2DbLOQMCBwYSMFedQAHSCKQ5B1VYnZC02QELBMRcYCC7aAMSHFCoIMBzAOPSEco2zhkBhAcWbOCABBIsgMAGFrAU3m3CGUTcZ6ZR9MBFGWjEkUfH0bRafggt2OBCpUXn0ogklmgiQQEBACH5BAnQAAAALAAAAAAkABsAhQAAAGZVJP7jIPfWGO7HD0I0ENOoD+a6ELyVEff5/Ih6VbCEDtq2FOrq58WXDJR2FaR7CLCnkdva1X1oL45rFINrL5SHZ7aynZF2JfreIGlSHIFXDMKNCF1IFGk8EGFMGH1hHKGFIKqRILqyod7CGOquAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAj/AAEIHEiwoMGDCBMqXMiwocOHECMOTCDhgoIAHwIoiCAhgUSDDUZUeICAAQEGCB5UuNDg48AGFjAYIDCg5oCTDjBYaPmxgQIRDAYIGDq0JgEDCxTwXBgAQICmT0M8JUrVqIEHETwqDEAggIABXrvSfOq1KoEDCCZIYPpVAM2vDL4GQGCg7NAMN69GYDrAgIADXgHLRSDAbtGTSZmSCDBAsOCuCMAWEFCg8k20TbfWPcsY8M0AHjZUHp2gwFkHGhgGWPBUwwYKEEA8LVB6NO0CB5CSZYrAgQMEwBEEyEC7dnHcSBUQKJE5IdnnQilbHo2TwlMCXRtKmDBzAF6bX7HnYV4wYWhXCA0TRHgwk6bN0bk5WJ+avaHPBQYOYK+MnQHSBwpEd95DMGFAFwMH5GaAAwtUYAEEZH0GUQMXTPDAAr5xAAEFKzn11WfoQURRBBd1oBFHWj0XoksstujiizA2FBAAIfkECdAAAAAsAAAAACQAGwCEAAAA/uQg99gbQTQQ7ckW9/n7sIkM2NfP5LoRaVEQ1KgOoZd7dWM2Y0wS27IRmXUJeWlAkmsFkYVlzpoI5ubia1cl0s7GXUgUqXsGpZ2FnZV5vpEI+t4gAAAAAAAAAAAACP8AAQgcSLCgwYMIEypcyLChw4cQIxIscCADhAYNIGQ4UEDiQQoLEhhwQICAAgMJFlDwSPAAgwcCBHCIKYAAggcMDrAEcKCCAgEBggqNScBABZ0SC0gwAFSo05oIMEjoGNFCgqZOn5pMYEHiAqZBB4gNIHZAAKgPFkhk4ADogAJw38aFugGCxAQE3BYoK3Yv1AkJJDbIS3YvX782AUuE8DOsWAFliTowwMCrAcJZg0JV8ECDxAMJEMTMLBlw14hKL+elSROBAwURpnoEbQBBSQMDLrtWgKEB0tkMIihAUFaBggkRju4UCLLBA9wGDERooHL5QIoLGFy4wGABR+vgw4sGH0++/MKAADs=',[">:o",">:-o"]],
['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',[":-/",":\\\\",":-\\\\"]],
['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',[":-|"]],
['R0lGODlhFAAYAOYBAEA0EP/////mIPraHO7y8vLOGOa6FKGZfXllPP/iIGVQHPbWHNbSyubm4tahDN7e2uK2EO7OGOrGGNLOxvreHJGFYaGVec6ZCN6yEJlxBOrCFGlVIF1IFPLSGG1QCNra0t6uEJ11CNbWztqlDGlMCG1VCHVhNL6NCO7KGI1tCNKyFObGGK59BOa+FKWdhc6dCLKREIllBLaNDJGFZXFdMMKRCPLWHNquEK6NEKWBDHVlOL6RCKqFDM6qFLqJCNq2FAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACH/C05FVFNDQVBFMi4wAwEAAAAh/iREZXNpZ24gYnkgQWl3YW4gKHd3dy5rb2xvYm9rLndyZy5ydSkAIfkEAQoAQAAsAAAAABQAGAAAB/6AQIKDhIWGh4QAiIaKgo2LhYqSj5COAJSLBAwul50MBIsNB50RKD2dDYcfOgABrgADra8fhQ8bsq4BuK8PgwQzMLiXusIVoEATJTbCncIeE4IHOAMCwtW5ABAhFoIIPxQC1Zfh4gAFBjUIggoS4OTv4RTnLwrrK9Tw7wMREBf1QAhULEhAbly4BAskYDihDogFHgUGEAQQjmICcwZGZOCGrESLDhLfXeqgAcSFZ4IIVMihocCCATAXLCigAYODDMYG2ZJhQEKEAgUiSDAAwgELBb0IiTCR4gYEAwYgYBhxIQYNEYdEkQixw4EDHxlIHEiFSNMBBBw4IDjwqZJbQQKBAAAh+QQBCgBAACwIAAcABQAFAAAHEYAAAAMAAYKFAYmKiYeGAoKBACH5BAEKAEAALAYABwAJAAUAAAcTgAAAAUCFhoIBhIaLjI2Jgo6CgQAh+QQBCgBAACwFAAcACwAFAAAHF4AAAYMAA4KEAIcBioiDjo2PiomSApKBACH5BAEKAEAALAUACAALAAMAAAcRgAEBQISFQAAAhoqEiItAgoEAIfkEAQoAQAAsBQAHAAsABQAABxeAQIKDggAAhIiHAYuIgosBQIeNhZKNgQAh+QQFCgBAACwGAAcACQAFAAAHFYBAgoMAAQGDggCFh4iIhoqNj41AgQA7',["%)"]],
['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',["]:->","]:>",">:)",">:-)"]],
['R0lGODlhHgAaAIR8AAAAAEM0EP7kIffZHe3JGPn6+uS6E9fX0GhRFXZlOdSnDq+JDaGXe9mxEmdNDc2ZCpp1C5NrB5KFY+Tl42xYJdDOxF9JFKd8CbeRDqacgntqQJ+VeAAAAAAAAAAAAAAAACH/C05FVFNDQVBFMi4wAwEAAAAh/iREZXNpZ24gYnkgQWl3YW4gKHd3dy5rb2xvYm9rLndyZy5ydSkAIfkECXAAAAAsAAAAAB4AGgAACP8AAQgcSLCgwYMIEypcSDAAw4cBHEp8CDEiRYUFDmTQ4MBBggwHClwkOIEBggUNCBBQsAABgwkjARxIAGGAzZsEDEBIcODiAQoKBgiIODSATQILKPRkWEACBqEBChSIOnVAzgsSRC48gADq1IgRq650UIEhgwVewYY1mhMCA4YJGniVSlWsgQcJGCIgILSo2gACrN5FoJevgMOIEwt+QHhh3L6JFRNosCDvwrOGIx8WrADCBoYVEBiwCTgx2wYPyDKVsEDlgL8qGyiIkPUh1wUGVILNqUDBBQRLbSeIoMCAcQOyH0RQGrOkAwgYFDxYEMHBy5gCMzJIYMFCAgYhsYsGH0++fMGAACH5BAlwAAAALAAAAAAeABoAhQAAAEM0EP7kIffZHe3KGPr7++S6E9fWz3ADAmhRFXZlOYoBAdSnDk0GBK+JDaGXe9mxEmdNDc2ZCuHFtpp1C5NrB2xYJZKFY6wAAKuaiOTl419JFKZHR6d8CbeRDtHPxXtqQJNERJRvbr1tbAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAj/AAEIHEiwoMGDCBMqXEgwAMOHARxKfAgxIkWFBQ5kABEhgoIMBwpcJKjhQQIHEAgQYOAgwQMNIwEcUEBhgM2bBAxQUHDg4gELDAYIiDg0gE0CDiz0ZFjgggehAQoUiDp1QM4OF0QuPJAAqtSpX42ujPCB4QMHXqVSrZqTwgOGCiBAjTiVrlgDEhQwTEBAaNGIgAVYxZtgb18BiBMrHiwhwYgJCuP6VbyYAAQHChZwgIzw7GHKiAczoIAAQYMGCT8kMGAzAGWxECREWNCgdMKmDlQOABxRJQQGFWjXRp2QqwMDKpPnZMCgQ4IFCBZgWLBVQQUGBrIb+C2hggUM0xGELeCssGQECh4YSHBQYfYC6KU5UMz4QMGGDQoehMxwuoEI8jEVNAGAARZo4EIBAQAh+QQJcAAAACwAAAAAHgAaAIUAAAD+5CFDNBD32BvYAABWBgTuyhSMAQGQXltvAwIAXgAtBQTX1s/hxbbluhGuAAB2ZTmtiQ6il3xpUhLTpw/k5ePu8fNhLinYsRNlTBDsqwAAoQBsWCWQagiYdwyShWNfSRR3KxqPFxK3kQ6mnILRnAp7akCeIBuifAvRz8UAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAI/wABCBxIsKDBgwgTKlxIUADDhwIcSnwIMSJFhRYYkDCRIQMEEgwsXCRYQcKECBgMGKAQYYKECiMBMIDgYYDNmwYceIDA4CIDDhQGBIg4VIBNAxE49GRo4cMIoQICDJVqNCeKDw0QaEXQ4CCDCVClGogaYOyAlQgKEFhL4ADXghIihA2ggWzdAWkPPHhwoC+BAm8HQsAQ1kDdsnXTtk3AdkGBBQkQEJxgQGjRiJgDLOD7N0GBzwcW/J1cWarp0whEPFCbIMGBtgtEF+gqcLDl06YRnEgAmS1vxwQW0AYQtzRuqQge/N38wHMBxqGHp5jgwCZZ00YPiCDQ/PXavpEJNnaNoHIA5ogqEfR9zfdz6wvDBX6N4ECl/ZwYKOQF37rABckGzdQBBQ4U6EB+JXTAQVYXfObffwmVlIEHI1BQQgQdZPDSQA00EMJDGUkAAQggQCBBSAQpoOKHC8RkkAIbxKgAZjC5CICKOBo1gAMCqGgjSRFZp2JAACH5BAlwAAAALAAAAAAeABoAhQAAAEM0EPjZGf3kIdgAAFYGBIwBAZBeW28DAgBeAO3KGPn6+i0FBOHFtq4AANfWzuTl43ZlOaKXfGlSE62JDmEuKQChAGVMENKmD9ayFOe7D3crGpBqCF9JFG1aKI8XEpx6DZKFZLeRDqacgtGcCntqQJ4gG5+VeNHPxQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAj/AAEIHEiwoMGDCA0GSMiw4EKBDxtKBLCwYsSJCQNoFNjggMcDDTACWPBgRIkLFyKMOFCAgEsCBkBKhCBhAoUMChSwNODAgYGfBArITPggAggBSAWwhIngJYMCDBAcIOoBg4ABWAcw8BkUQYGvBhgERbgghIirWQ98cNASAQIDMBmILRDS4IMJaDUOOGACQdSXfp8SYFC3oAQKVwMsWBDggIOgWx14LdA0bGGCETIIUKxRo4EPBCTDdflTKsIJCjYz7nzgJ1yfX91WuEwQterFihfsLO22QIWpCDMn7ty5Y4Wvvn8zPJw6q/MBAhQ0aLDhhEQUEzQgfQ49eoLvGwAwamBYlkLOpElzJrDAPkFnCERtagiQM2cADd/zB0A6/zvCohxgQFwGGJDAgQcPAACBRkgF4N9BNF0AgggFUsDBBRLARxF6AViQQEIkSRBBBx1EIMEDCwy04H6biZQRhy4itKJGGsaIUHgHBQQAIfkECXAAAAAsAAAAAB4AGgCGAAAAQzQQ2AAAVgYEjAEB/eQh+tkUkF5bbwMCAF4ALQUE4cW2rgAA19bO/rlU5OXjdmU5opd8aVIT96Av/sdKYS4p/XZW88sK7vHzAKEAZUwQ/qhmdysa/mlS8IMn/IlS/JhQ/pdrX0kUbVoojxcSkoVkqEYdqowRppyC03kP8nQx/ohp7ZMW7KsA/KdN/cE4e2pAniAbmn4Qn5V4rlwSsGERsJMSyz8tz0YtwqQV0rEW0c/F4k0u9mw/6Y4P7bkA/L47/9BFAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACP8AAQgcSLCgwYMIDQZIyLDgQoEPG0oEsLBixIkJA2gUuOCAxwMLMALA0AAFDA0aIKA4MECASwEEQEp8EEHCCR0XLrAkwIABgZ8CBshM2ACCDANIDbCEieClggEKEBwgOiKHgQJYCyjwGRTBgK8EFARFiKGEjatZD5Bg0BIBAgIwFYgdENJgAwkOsGoscCAGgqgv/z4VoKBuwQgnHAQJoPcAg6BbGXgd0DSsYYIQNrxgXOACYwIkBEiG6/KnVIQSJjjg3ILxgZ9wfX51W+EyQQkfQDC+0LrzTtNuB1SYihBCjw8hNCrX2LHCV+HDGUbAYWFFiA0OKGh3sCGEhQULOMyMkLhDQofq2LVTcODiQ4cE8DkAUMCw7I3zIFS/AOIChIoEGQSYgHIPECUBDxYEMMGCEwTgAXwQBoDUDwHAh1BRJniwHAseqGDCCA0A8IBGSFWYAEI0aVBDCiz4kAINGkRQIEVJGRBABieS1UAEEIggAgQRNIDBQCNKaKNIGdV4EZIEFanRjEwiJN9BAQEAIfkECXAAAAAsAAAAAB4AGgCFAAAAQzQQ/uQh99kd2AAA+vv8VgYEjAEB7coYkF5bbwMCLQUE5LoT4cW219fQdmU5rgAArYkOoZd7aVISYS4p0agRZk0QmncM1rIUkoVj5OXjX0kUaVUgjxcSlG4It5EOppyCypgL0c/Fdysae2pAniAbonwLAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACP8AAQgcSLCgwYMIEypcSDAAw4cBHEp8CDEiRYUFHIAgYcHCAxAOClwkqEHChAgYECCoEGGCBA0jATh4cGGAzZsIGFx44OCiAw4VBgiIODSATQQROPRkWCDDB6EBChSIOnVAThMZRC50MAGq1Klfja60IIKhhAhepVKtmvOCBIYPMECNOJWuWAYhHjCcgEBo0YiABVhl0CCB4QQNEPL1K6Cx48ZWExggQJnAAcQG4zJ+7FjyAQgQDogmYAAzwbN9OXeefEBB5QUGFihIUFDEBAY2A3AOsCA0aQUGgh9YQLpg0wgqBwCOmKADhMkKFBywvIC4gcQEuUZgoLI7ggQlFMhfriweNoEF2LM/8FCBgXsGGBJAIN0bAnADroenJynBwoUPFYQQgQcHdECAfdNRJtpsCWUkwQMbbPCABAmINl1owUVHwX4UebZgdAZQQFtMAhVGQXAhikiiQQ00MEJCAQEAIfkECXAAAAAsAAAAAB4AGgCFAAAAQzQQ/uQh99kd7coY+vv75LoT19bPcAMCaFEVdmU5igEB1KcOTQYEr4kNoZd72bESZ00NzZkK4cW2mnULk2sHbFglkoVjrAAAq5qI5OXjX0kUpkdHp3wJt5EO0c/Fe2pAk0RElG9uvW1sAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACP8AAQgcSLCgwYMIEypcSDAAw4cBHEp8CDEiRYUFDmQAESGCggwHClwkqOFBAgcQCBBg4CDBAw0jARxQQGGAzZsEDFBQcODiAQsMBgiIODSATQIOLPRkWOCCB6EBChSIOnVAzg4XRC48kACq1Klfja6M8IHhAwdepVKtmpPCA4YKIECNOJWuWAMSFDBMQEBo0YiABVjFm2BvXwGIEyseLCHBiAkK4/pVvJgABAcKFnCAjPDsYcqIBzOggABBgwYJPyQwYDMAZbEQJERY0KB0wqYOVA4AHFElBAYVaNdGnZCrAwMqk+dkwKBDggUIFmBYsFVBBQYGshv4LaGCBQzTEYQt4KywZAQKHhhIcFBh9gLopTlQzPhAwYYNCh6EzHC6gQjyMRU0AYABFmjgQgEBADs=',["@}->--","@>->--"]],
['R0lGODlhHAAYAOYGAAAAAAwMDHFVKAgICEBAQBgYGO7y8jAwMExMTCAgIBAQEP/mwv8AAIWFhWFhYTg4OG1tbaGZfSwsLHlpQCQkJNbSyoGBgY2NjURERCQcEJWVldLOxmFMGP+FAFVVVWVQHKGVeebm4pGFYTQ0NFBQUHlpPLKysp2dncLCwl1dXXV1dTw8PN7e2igoKH19faqqqomJiVlZWXFxcaGhoRQUFJGRkWVlZdbWzmlVIHl5edLS0nllPK6urqWlpV1IFGlMCMbGxgQEBEAwEHFdMNra0qWZgba2tkxAJN7e3khISObm5tra2v+ZMHVlOL6+vmlpadbW1srKynVhNKWdhbq6uu7u7v/OMAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACH/C05FVFNDQVBFMi4wAwEAAAAh/iREZXNpZ24gYnkgQWl3YW4gKHd3dy5rb2xvYm9rLndyZy5ydSkAIfkEBQoAVwAsAAAAABwAGAAAB/6AV4KDhIWGh4iJiouMixUCkI2LAoMCGRkTkoaUVxMZAgAkExVTExwcE0UVBoqcGQAABAQOMQ42Dh4YBwERIYmcHA8EKxcNORYNFjIpSRIKTUSInFccBMUNDTM9JxcqKQQJAzgshgsJC4IGDw4NNTwoQFQ9MBAIEgEAIqyEDEwMghsepLBwwskSJTpMaFBB4oACWBsKLWCA7kqEWRZmoEBSBYqRhR5G0IAFQlGJBzFyaDARRQeKFxfqOYRVQtGHAwggNDjBw8QLDS4cYKAwANYHmwlWeIBg4UINGC6eIBhRABYAISYVtCDgwQYEGRAcIHgQzuoRRSAAKKDwAAMCEl8ICBxIgC/IgAElE23AF6AABQkHJCQocFcBjQIFIiYyIMLqgACQCxdI8FffIhY4rFrtmwDwgw/kGN2QorkvhQMrMAy5oSlEhB8A+rYYQQBBL03pKkTY4cPHjgircAsPBAAh+QQFCgBXACwDAAkABQAEAAAHE4BXDB0MVwsdVh0LBoMMBleGkIEAOw==',["@="]],
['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',["*JOKINGLY*"]],
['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',["*KISSED*"]],
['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',[":*",":-*"]],
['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',["*KISSING*",":**:"]],
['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',["*TIRED*"]],
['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',["*DONT_KNOW*","*UNKNOWN*"]],
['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',["*YAHOO*","*YAHOO!*"]],
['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',["*CRAZY*"]],
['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',["*ROFL*","*LOL*"]],
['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',["*WASSUP*","*SUP*"]],
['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',["*HELP*"]],
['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',["*SORRY*"]],
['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',["*BRAVO*"]],
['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',["*PARDON*"]],
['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',["*OK*"]],
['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',["*NO*"]],
['R0lGODlhMwAcAIUCAAAAAEA0EP7lIPbYHPz9/e3JFqyGFXp6evrILOW6EdCoJdOoD+np59m3FtnY0paVkWpWJJd3EbSskseXC//YMGlQEK6KILaTIHZjN4l6VomJicadJIJsMZGIbKGYfKadgmNMFLqWEtiyLPbop1pFEHlpQItrDJN5JqV9Cr6hMLa2ttLOxv/yro2BXZ2VebaynQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACH/C05FVFNDQVBFMi4wAwEAAAAh/iREZXNpZ24gYnkgQWl3YW4gKHd3dy5rb2xvYm9rLndyZy5ydSkAIfkECW8AAAAsAAAAADMAHAAACP8AAQgcSLCgwYMIEypcWDAAw4cQDToUOJFhxYgQHWq8ODDARI4YH3oE2RDAxpAKCTh4kQECCAgZJDgggHAkRZQHGUjgECFEgwINQkTgIIHBQJUfSoAAUeLDTJwFGXQ4saDAgKsDgE440cEoAw8VDPwssMBABQ9GoQJgkOFCgwEC4sa9StZABgcYImDFWiBBBAwOoBL4YOGtgJGHPWZdEAHCArgeE9M1ACEwSgccDAcgwHlz5wEJDISA3PlzXxQdaIaUEKFA3M0jPRIIkDUB6diwF1dYgTLD49ezY8+ufVs47b4RPKCEYPgw59nPj1t1Xtp0ggkYUFZonhi3gKzTu8f//t53QoXl3OWqJx9+vdza5lGqeED/gQYNB9bX/u3+PVAD2YV0wHPPaaAeXaG1F9cB99X3gAouMMTASAdUaOGFcx2XwAIV2DZAAHJpQCBnB/C2EIivAXDACBKw8MEID3QwUgF9lUWCATR+6NGFPB4wUloNJSaQAQiIQIECFKSAI40JNFBWBA5AYEACNNLYwQMjfMCCBDCaJBdJKB4GAJFGIqnAlBsuMIEBHLTAAF4mLJDAnAakcCQFIiBgAEUgginkmAgoECgCGxgwwaEomEBUWl+B0FNZZuKpp5cpSvTlAUQKKmihEJAAk0yqCaSSBxjcuMGggu5pUp852QSopoSqJAqRAafCaoCPX0J0gQW77hoSrahOumoAQKoFEa/IXmDssiEFBAAh+QQJbwAAACwAAAAAMwAcAIUAAABANBD+5SD22Bz8/f3tyRWrhRZ6enr6yCzQqCXRqBDmuxDZ2NLp6efZuBaWdhCWlZFqUA+zrJH/2DBrVySuiiC2kyCJelaJiYnKmQrGnSSRiGy6lxSmnYJ3ZDiBbTShmHzYsiz26KdhTBh5aUCTeSa+oTC2trbSzsb/8q5VQAiNbRSNgV2dlXmhfQi2sp0AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAI/wABCBxIsKDBgwgTKlxYMADDhxANOhQ4kWHFiBAdarw4MMBEjhgfegTZEMDGkAoJMHhxgcIIChckMCCAcCRFlAcbSPjwgIODAg44PPggocFAlR1IjBhBosNMnAUbbCihoMCAqwOAZiixwWgDEBEM/CygwEAEEEahAmhwwYKDAQLixr1K1sAFBh4eYMVaYMEDDwygEuhQ4a2AkYc9ZlXwgIICuB4T0zVAITBKBh8MByDAeXPnAQsMcIDc+XNfFxtohpTwoEDczSM9EgiQdQHp2LAXR0CB8sLj17Njz659Wzjtvg9AoKRg+DDn2c+PW3Ve2vSCDB5QRmieGLeArNO7x//+3jdDhOXc5aonH3693Nrme3No7772b/fvgRrIvvrBW7gCnADBgBBggMEBoRVwgIEEQnACeQsw1sJlH1R1lQAHPPccBgpEsAAGGnJ2AF0KmMdbSAQ0MNIBLLboogEqGODijAeM1IBqIQUgVwAKiiBBCh2IAMEGDzBAwQYQiNBBChIIuYCOr0Glo0cclIVACBMkMIEJBrDQAAMGmJDlBCEgYECJkZEk0o4rGHDlmAkYkJYBWmpZpgEPQHmYlIkxIIGbCSAQqAYGDGSABoImagAIDKTJ52sHAJoooYYiGmigMuqpJkMqeiSQpIMW+qmlilLkUVpqEWRBBauuWhCrsFoGkOqsswYEACH5BAlvAAAALAAAAAAzABwAhQAAAEA0EP7lIPbYHPz9/e3JFXp6equGF/vJLNq3Fea6EOnp5pZ3EZaVkc+nEM+nJdnY0vjrqGhQEol6VWtXJa6KILaTIP/XMKadg7Ssk8iYC8adJHZkOJGGZomJiYFtNLqZFmFMGKGXe9eyLXlpQJN5Jr6hMLa2ttLOxv/yrl1IFJ2VeaF9CLaynQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAj/AAEIHEiwoMGDCBMqXFgwAMOHEA06FDiRYcWIEB1qvDgwwESOGB96BNkQwMaQCglAaDGBQggKEzJAIIBwJEWUBxdk+MAARIICCUAw+JBhwUCVGEiECEECw0ycBRd0KOGgwICrA4BqKNHB6AIREg78LODggAQRRqECWDDBQoIBAuLGvUr2wAQIHBhgxVpAAQMOEKASwFDhrYCRhz1mdcCAggO4HhPTPUAhMEoIHwwHIMB5c+cBCg6AgBw3QOmsClh0oBkyA4MCpQmM9CgbNenScgMsloAC5YTHsWdv1t0XsvCRqBmIQEnB8GHOsqETt/q8s3TUGjiglOA8sXABWal7/58Nvq8GCcy7y11fXjx7udjRh5wAwv171MDfwwd6QHtrBm/BJdcJDRTYgAceGICggQ2csJ8CjK1w2QdVYRWXAdBB50GGnBlwGF0JnNdbSIMxsMBIBqSo4oopRsCiASMtwMBqOLFlWmkFGBBBBClgEEEDHTQQAQYpZPBjATceJoFlNZrmUQKhITDCBQ9EYMIBJlxAwAUjIHCAAglEFgCTUCUZgAYHSKkllQc8QKWWXjpgplodJdZSmg8gQAACGxCwAQJ5cnaAChyISSdFuRmQ5p4R+HnAn4FGcACMuR26lk0A4Akon49umucBFHmUlqUFWVCBqaYCcOqqFpDqKk4BAQAh+QQJbwAAACwAAAAAMwAcAIUAAABANBD+5SD21xztyBb6/PyrhRV6enr6yCzTpw7luhDQqCXp6ebZ2NGWlZGXdhC0rZLatRP/2DCJelW2kyBqViR0YjSRh2qJiYmwiyChmX3GlwzGnSRkTBGCbDO6lRGlnYJbRhFrUAyLagzYsiz26KeRdiV5aUCsfQi+oTC2trb/8q6NgV22sp0AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAI/wABCBxIsKDBgwgTKlzIsKHDhwIDQJzIUGJEhxYpVgQgMUBGgh4valRYoEGLCRU6VJgAoUGBgx05fhwpkAEEDw8+RCAQ4cMDDxAYDCwJ4kSHDidAuKQ5kMEFEwkIDJg6gOcGExeEMtAgwsBOAgkMiNAglCaDCRQiDPAYQABbsAYmNLDwYKrHtQEUPLDQYKQKB4AdYMBwoECAAogDgH1QIcEAtwIgCzgwOLADFRALI96Mge3hAAMUGPjwuG1k0xg2bz6gkAHbA7Bjy/ZsuKqCx249e5TN+wDbshEjuwVwoASEFSBKOLhgeDNoArdPO0d8wUEJECsgKOco/GPbkAAMIP8gIWGBhBQGdAuoKrW7bgMpyksggcBAxO8gu4cfL3+BAeHCsYcbgMIZYJ559Nln2nADfWeReAsgECEH/xEoIIEAGsCBhBzaJxODwZ12AIQcUmghdI5hWOCGEUZogG/6NcWWQCROWKFbU0FnQHsLQqYhhy7eFwBwBzVAQQZHHulZjgokIMJtpbG13gBIVknBRAWA8EBUUlHFXpMGhLBjl14SwFMCDzCn0VkGJKCAmXAqEEFYDzRQgQFvwmlmkwmgIEJfIzllwgcJRKAAnxsY4AELDMw1gpuHypnABiPwxRQANnkwggEbdIrCCECVtVUHOSVAZwdkXSpQSRCgFMJKLb0XNFQDGlgQQggWaLCUqrz26uuvwAbra0AAIfkECW8AAAAsAAAAADMAHACFAAAAQDQQ/uUg9tcc/P397cgWrIUVenp61KcO+sgs5boQ0Kgl6enn27UU2djSl3YQlpWRs6ySyJgL/9gwalYkiXpVaVARdWM2iYmJsIsgupYSuJMgxp0kZEwRgmwxkYhsoZl9pZ2CW0YRi2oM2LIs9uineWlAj3MkrH0IvqEwtra2//KujYFdnZV5trKd0s7GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACP8AAQgcSLCgwYMIEypcyLChw4cCA0CcyFBiRIcWKQ5UAaEjBAwYDgCQSDIjwQAWTWoEcICAy5cYXFSg0IFChQgOCBwkOfIASI8QVCBkgDLAgaNIkz7Q0KBAAw0PPERgMJCAgxAmOnQwEQLDy5cidwoYK/FAiQgrQpSA8KHAgLcDnEo48YEqAxAWDDQtgMBA0r8HilIdKQClQAMJSExYMCGFgaKFUfI1UMHBhQcDUGYOUOADhBIhVkRYS5hsxLGFASBWzHiBgZcBYPN9QAFBZpexCQQwkGLxBBIJDEQMkJqwYdUJFiRPwOF1UZS6BygwoOH289gGWv8OXro4cbIHECv/V95c9/PoBRQMKGy+KAEDHJYrFz6SuEWix8UvL48bdlz17PXnEnzyBRcYaioRtEEGCy4Y2XUCxOUWWdftFt943NUXwGAIWdDAeqiFiJqEIIqIGoMobjARBR+aKCKJLo6YngQWUFSBBhPG+J9tMY4VVwMGXEBRBA98WGKIb6VnwITfkRVhegg80AJFDniAgFtvPZekAghYoN56z0UYFwI0vkARASE8cCWWcBUApQEiLMlmm05F+YFOFDFQgQEIKODmnwo00NcDDlBggJ9/usklAihY4MBKADDwwQkaINCAAotKYIAHLDBg2Qh9YhoomSNc8CikkUbgwQgGSOAqCiNILjXYXR0shcCgHYDAIapWRTCTCDbhhKdAVoFwgQgiXABCTqg26+yz0EYr7bQNBQQAIfkECW8AAAAsAAAAADMAHACFAAAAQDQQ/uUg9tcc7ckW+/z8q4UVenp6+sgs06cO5boQ0Kgl6enm2djRlpWRl3YQtK2S2rUT/9gwiXpVtpMgalYkdGI0kYdqiYmJsIsgoZl9xpcMxp0kZEwRgmwzupURpZ2CW0YRa1AMi2oM2LIs9uinkXYleWlArH0IvqEwtra2//KujYFdtrKdAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACP8AAQgcSLCgwYMIEypcyLChw4cCAzSUCNEhRQAXDQagmLEiQ4kgOxIEiVGkx4EFGrSYUKFDhQkQGhRAuJHjSYMMIHh48CECgQgfHniAwABlAxAnOnQ4AULmTYIMLphIQGCA1QE/N5i4UJSBBhEGfBJIYECEhqJPGUygEGFATQE1xxqY0MDCg6tXCSh4YKHBTRUOAjvAgOFAgQAFEgcY+6BCggFwA0QecICwYAcqIBpOzBlDTcQBBigw8AGyZLgC4GLgzPmAQgY1D8ieTfvzYawKTKdGnZq27wM10UbcLfFACQgrQJRwcOEw59B6TX+uecFBCRArICzHSHxkZIEGEJD/kLBAQgoD0wVgrQr3OWcDKchLIIHAQETJGU/DBRB+fPkFBuy223qQRTadAf/NVx93qeX3HX8ILBAhAhwEKKB6BLB34W4GcDChhPaVtN9A+gVwQHgSSljhhbg9tiGHHqZYH3DdDQTbRuB9SKGFqVmllwEabtihjiEGp1ADFGSQZJKf+ahAAiLk5paAoQ2g5JUUVFQACA9QVRVeGT5pQAhAVtVkhhEk8EBzJ6llQAIKZCinAmka8EADFRgQp5xhJpAACiL4dVNUJnyQQAQKPJnABgZ4wAIDdY0AZ6J0LjpCX08JlJMHIxiwwacojDAUWl51wJOfdnZwVqZGQcBSCC/FGTSTURpYEEIIFmjgFKu89urrr8AGKyxBAQEAIfkECW8AAAAsAAAAADMAHACFAAAAQDQQ/uUg/P399tcc7ckWrIYVenp6+sgs5boQ0Kgl06cP6enn2djR2bcWlpWRl3cQalYktKyS/9gwroogtpMgiXpWiYmJoZh8xp0kZEwRa1ALdWI1gmwxkYhspp2CxZcMW0YRupYS2LIs9uineWlAi2sMk3kmpX0KvqEwtra2//KujYFdtrKd0s7GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACP8AAQgcSLCgwYMIEypcWDAAw4cQDToUOJFhxYgQHWq8ODDARI4YH3oE2RDAxpAKBzRoYSGChggWJDQYgHAkRZQHGUjoAEGEgwIOREDoIIHBQJUfSmjQUOLDTJwFGXg4saAAgasEgII44cEoAwwbDPwssMDABgxGoQJgYKGCAwIC4sa9StaAhQYcIGDFWiABBA4NoA74QOGtgJGHPWZdACHCArgeE9M1ECEwygYdDAcYwHlzZwIJDIiA3PlzXxQeaIaUAKFA3M0jPQ4IkDUB6diwF29wgdLC49ezY8+ufVs47b4QMKCMYPgw59nPj1t1XprzgQsXHmh/oALjhuaJcQv/yDo9fOwLz58fwMgcrtz3csm7hx/3gP37+EemRahi+wPsB8BX22/0xeXBAyR8sIIEJDxgklwkDXRAepxd8B5doZVHnwEpTKDABCMgYABFARxGEAMj4adigOMdl8ACG9hGQIkQEmDAhx+GOCKNJnYEIQAHkCDBCh806MFIBfRVVggGJDnjSFkZkAECClApIok9UpSYQAYgMIKHE6TQZJIJOFAWBA1EYEACSbbZl5RWVmnAATxeVCcAXX6J45ovLgCCAR2wwABeJiyQwKFlljVllXKSGMB+D3rEZZwIZGAACJiiYAJRaX2lQU8LnKkBBRWQSupCdR7QJaOVUhYCTDKpJCaQShhwEEIIHGDwVEQoSoonpZaqJSwApRZLwbDIJqvssgwFBAA7',["*DRINK*"]],
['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',["*DANCE*"]],
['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',["\\\\m/"]],
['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',["*хакер*"]],
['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',["*да*"]],
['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',["*мда*"]],
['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',["*думаю*"]],
['R0lGODlhFAAUAOZLAEJVHUNeFUVfE0RcFEZZIklcJkRhFVZ4F1h+GkxgKVlqOlxtPmJNGWVQHV5vQWBwQmNyRmRzR1mBHVuIIWGHGWGIGWKLHGOPHm2YHGKRIWKUJGWTIGWVImWZJWecJm2fI3SlH26hI3SnIXWpIXCsKn60Ini2K3m6LX+MaX3AL4C3I4K7JIK9JYGNa4+afZKcf4LBKYTEKoXJLYbKMIXNMIbQMYfTNIbUNojVNInZOIrcOYvgO4ziPPrSB//mIpGcgJSegpaghZiiiMrOxc3RydDUzdPW0NTX0dnc2OPk4+7u8v///wAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACH/C05FVFNDQVBFMi4wAwEAAAAh/h1CdWlsdCB3aXRoIEdJRiBNb3ZpZSBHZWFyIDQuMAAh+QQJHgBMACwAAAAAFAAUAAAH/oBMgoOEhYaESkVCEQQEEEFESoeCST8BGic2NSYZAT9Jh0cLEzc6pjo5ODMSC0eFSAkkOjs8tTw7Ojg0HwlIg0otHjo8DAy2tbkyFyiSTEQGOTsMPj3FDA3YDTUwBkOCPx060z3VPubnDTIWL4IPKQw9PvDW2Q04MiMPggU08PL/8pDdK1FgX7941azZSkaw3Ql48aaZM7YjR40YIPQxecEB4sRiAmWwqOBC0BADB8vJw6UrhgoB3pgoQbGhnzUGOVLRiLGiArNBSAqEkFEDh1EcNWTAWIGhgC9CRxQggCGjqowYLEocUGDkUKUBFkSwWAGCwoBPk2QSAeIAAAAHB0AipZ1rKBAAIfkECR4ATAAsAAAAABQAFAAAB/6ATIKDhIWGhEpFQhEEBBBBREqHgkk/ARonNjUmGQE/SYdHCxM3OqY6OTgzEgtHhUgJJDo7PLU8Ozo4NB8JSINKLR46tQwMtjy5MhcokkxEBjm0DD49xQwN2A0wBkOCPx3D0z3VPuXmDRYvgg8pOgw9Pu/W2Q0yIw+CBTTu8NPT8chwyChRIN++d9SsGQs4sCCTBydyvOtnjsGOHDVigMDH5AUHHBPLWWPIooILQUMM0AA57h+DXDRiqBDQjYkSFBtWKmSQKuaKCswGISkQQkYNHEhx1JABYwWGAr4IHVGAAIaMqzJisChxQIGRQ5UGWBDBYgUICgM+TbJJBIgDAAkAHACJtLauoUAAOw==',["*пока*"]],
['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',["*привет*"]],
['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',["*забей*"]],
];
const SMILE_MAP = {}, SMILE_BY_FIRST = {};
for (const [b64, codes] of SMILE_LIST) {
  const uri = 'data:image/gif;base64,' + b64;
  for (const c of codes) {
    SMILE_MAP[c] = uri;
    (SMILE_BY_FIRST[c[0]] = SMILE_BY_FIRST[c[0]] || []).push(c);
  }
}
for (const k in SMILE_BY_FIRST) SMILE_BY_FIRST[k].sort((a, b) => b.length - a.length);
// вставляет текст, заменяя коды смайлов на картинки; код не срабатывает после цифры (время «10:30» не портим)
function appendSmiles(parent, text) {
  if (!text) return;
  const frag = document.createDocumentFragment();
  let last = 0, i = 0;
  while (i < text.length) {
    const list = SMILE_BY_FIRST[text[i]];
    let matched = false;
    if (list) {
      for (const c of list) {
        if (text.startsWith(c, i) && (i === 0 || !/[0-9]/.test(text[i - 1]))) {
          if (i > last) frag.appendChild(document.createTextNode(text.slice(last, i)));
          const img = document.createElement('img');
          img.className = 'smile';
          img.src = SMILE_MAP[c];
          img.alt = c;
          img.title = c;
          img.draggable = false;
          frag.appendChild(img);
          i += c.length;
          last = i;
          matched = true;
          break;
        }
      }
    }
    if (!matched) i++;
  }
  if (last < text.length) frag.appendChild(document.createTextNode(text.slice(last)));
  parent.appendChild(frag);
}

// пикер смайлов: кнопка 😀 открывает панель, клик вставляет код в позицию курсора
const smilePanel = document.getElementById('smilepanel');
const smileBtn = document.getElementById('smiley');
if (smilePanel && smileBtn) {
  let spOpen = false;
  smileBtn.addEventListener('click', () => {
    spOpen = !spOpen;
    smilePanel.style.display = spOpen ? 'grid' : 'none';
    if (spOpen) input.focus();
  });
  document.addEventListener('click', (e) => {
    if (!spOpen || smilePanel.contains(e.target) || e.target === smileBtn) return;
    spOpen = false;
    smilePanel.style.display = 'none';
  });
  for (const [b64, codes] of SMILE_LIST) {
    const b = document.createElement('button');
    b.type = 'button';
    b.title = codes[0];
    const img = document.createElement('img');
    img.src = 'data:image/gif;base64,' + b64;
    img.alt = codes[0];
    img.draggable = false;
    b.appendChild(img);
    b.addEventListener('click', () => {
      const p = input.selectionStart == null ? input.value.length : input.selectionStart;
      const code = codes[0] + ' ';
      input.value = input.value.slice(0, p) + code + input.value.slice(p);
      input.selectionStart = input.selectionEnd = p + code.length;
      input.focus();
      spOpen = false;
      smilePanel.style.display = 'none';
    });
    smilePanel.appendChild(b);
  }
}

function renderBody(el, text) {
  el.innerHTML = '';
  let last = 0, m, hit = false;
  TOKEN_RE.lastIndex = 0;
  while ((m = TOKEN_RE.exec(text || ''))) {
    hit = true;
    if (m.index > last) appendSmiles(el, text.slice(last, m.index));
    const nick = nickOf(m[1]);
    if (nick) {
      const s = document.createElement('span');
      s.className = 'mention';
      s.textContent = '@' + nick;
      s.dataset.nick = nick;
      el.appendChild(s);
    } else appendSmiles(el, m[0]);
    last = m.index + m[0].length;
  }
  if (!hit) { appendSmiles(el, text || ''); return; }
  if (last < text.length) appendSmiles(el, text.slice(last));
}
function fmt(ts) {
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2,'0'), mm = String(d.getMinutes()).padStart(2,'0');
  return (d.toLocaleDateString('ru-RU') !== new Date().toLocaleDateString('ru-RU')
    ? d.toLocaleDateString('ru-RU') + ' ' : '') + hh + ':' + mm;
}
function addButtons(parent) {
  const tools = document.createElement('span');
  tools.className = 'tools';
  tools.innerHTML = '<button class="tbtn" data-act="edit" title="Изменить">✎</button><button class="tbtn" data-act="del" title="Удалить">✕</button>';
  parent.appendChild(tools);
}
function addMsg(m, mine) {
  addKnown(m.name);
  const el = document.createElement('div');
  el.className = 'msg' + (mine ? ' mine' : '');
  if (m.id) el.dataset.id = m.id;
  el.dataset.text = m.text;
  el.innerHTML = (mine ? '' : '<span class="author">' + esc(m.name) + '</span>');
  const body = document.createElement('span');
  body.className = 'body';
  const paint = (t) => { renderBody(body, t); el.dataset.text = t; };
  paint(m.text);
  if (isEnc(m.text)) decryptMsg(m.text).then(t => { if (chat.contains(el)) paint(t); });
  el.appendChild(body);
  const time = document.createElement('span');
  time.className = 'time';
  time.textContent = fmt(m.ts);
  el.appendChild(time);
  if (mine && m.id && my[m.id]) addButtons(time);
  chat.appendChild(el);
  chat.scrollTop = chat.scrollHeight;
}
chat.addEventListener('click', (e) => {
  const men = e.target.closest('.mention');
  if (men && men.dataset.nick) { mentionInput(men.dataset.nick); return; }
  const au = e.target.closest('.author');
  if (au && au.closest('.msg')) { mentionInput(au.textContent); return; }
  const btn = e.target.closest('.tbtn');
  if (!btn) return;
  const el = btn.closest('.msg');
  const id = el.dataset.id, token = my[id];
  if (!token) return;
  if (btn.dataset.act === 'del') {
    if (!confirm('Удалить сообщение?')) return;
    fetch(B + '/delete', { method:'POST', headers:{'Content-Type':'application/json'},
      body: JSON.stringify({ pw: pass, id, token }) });
  } else {
    const t = prompt('Изменить сообщение:', el.dataset.text || '');
    if (t === null) return;
    const nt = t.trim();
    if (!nt || nt === el.dataset.text) return;
    encryptMsg(nt).then(payload => {
      fetch(B + '/edit', { method:'POST', headers:{'Content-Type':'application/json'},
        body: JSON.stringify({ pw: pass, id, token, text: payload }) });
    });
  }
});
function savedNp(n) { try { return (JSON.parse(localStorage.getItem('chat_np') || '{}'))[n] || ''; } catch (e) { return ''; } }
function saveNp(n, pw) { try { const o = JSON.parse(localStorage.getItem('chat_np') || '{}'); if (pw) o[n] = pw; else delete o[n]; localStorage.setItem('chat_np', JSON.stringify(o)); } catch (e) { } }
async function loadHistory() {
  try {
    const n = localStorage.getItem('chat_name') || '';
    let tok = '';
    try { tok = JSON.parse(localStorage.getItem('chat_names') || '{}')[n] || ''; } catch (e) { }
    const errEl = document.getElementById('err');
    // регистрация ника — отдельный POST (серверный GET /history только читает)
    if (n) {
      const nr = await fetch(B + '/names', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pw: pass, name: n, ntoken: tok, namepw: savedNp(n) || undefined }) });
      if (nr.status === 403) {
        localStorage.removeItem('chat_pass');
        let pj = null;
        try { pj = await nr.json(); } catch (e) { }
        if (pj && pj.pwRequired) {
          const np = prompt('Ник «' + n + '» закреплён паролем.\\nВведите пароль ника (пусто — отмена):');
          if (np !== null && np.trim()) {
            try {
              const nr2 = await fetch(B + '/names', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pw: pass, name: n, namepw: np.trim() }) });
              if (nr2.status === 200) {
                saveNp(n, np.trim());
                const nj2 = await nr2.json();
                if (nj2 && nj2.nameToken) { try { const nm2 = JSON.parse(localStorage.getItem('chat_names') || '{}'); nm2[n] = nj2.nameToken; localStorage.setItem('chat_names', JSON.stringify(nm2)); } catch (e) { } }
                return loadHistory();
              }
              if (errEl) errEl.textContent = 'Неверный пароль ника';
              return 'taken';
            } catch (e) { }
          }
          if (errEl) errEl.textContent = 'Ник «' + n + '» закреплён паролем — нужен пароль ника';
          return 'taken';
        }
        const wantTake = confirm('Ник «' + n + '» занят другим устройством.\\nЗанять его всё равно?\\n(Тому, кто под ним не в сети, придётся выбрать другой)');
        if (wantTake) {
          const np2 = prompt('Задай пароль для ника «' + n + '» (запомни: он понадобится на других устройствах; пусто — без пароля):');
          const npw2 = np2 === null ? undefined : np2.trim();
          if (npw2) saveNp(n, npw2);
          try {
            const tr = await fetch(B + '/takeover', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pw: pass, name: n, namepw: npw2 || undefined }) });
            if (tr.status === 200) {
              const tj = await tr.json();
              if (tj && tj.nameToken) { try { const nm2 = JSON.parse(localStorage.getItem('chat_names') || '{}'); nm2[n] = tj.nameToken; localStorage.setItem('chat_names', JSON.stringify(nm2)); } catch (e) { } }
              return loadHistory();
            }
            if (tr.status === 409 && errEl) errEl.textContent = 'Ник «' + n + '» сейчас в сети — выбери другой';
            else if (errEl) errEl.textContent = 'Ник «' + n + '» уже занят другим участником — выбери другой';
            return 'taken';
          } catch (e) { }
        }
        if (errEl) errEl.textContent = 'Ник «' + n + '» уже занят другим участником — выбери другой';
        return 'taken';
      }
      if (nr.status === 200) {
        const nj = await nr.json();
        if (nj && nj.nameToken) { try { const nm3 = JSON.parse(localStorage.getItem('chat_names') || '{}'); nm3[n] = nj.nameToken; localStorage.setItem('chat_names', JSON.stringify(nm3)); } catch (e) { } }
        if (nj && nj.created && !savedNp(n)) {
          const np3 = prompt('Ник «' + n + '» закреплён за тобой.\\nЗадай пароль ника (он понадобится для входа с других устройств; пусто — без пароля):');
          if (np3 !== null && np3.trim()) {
            saveNp(n, np3.trim());
            try {
              await fetch(B + '/names', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pw: pass, name: n, ntoken: nj.nameToken, namepw: np3.trim() }) });
            } catch (e) { }
          }
        }
      }
    }
    const r = await fetch(B + '/history?pw=' + encodeURIComponent(pass) + '&room=' + encodeURIComponent(room));
    if (r.status !== 200) return false;
    const j = await r.json();
    const list = (j && j.list) ? j.list : j;
    chat.innerHTML = '';
    list.forEach(m => addMsg(m, m.name === (localStorage.getItem('chat_name') || '')));
    return true;
  } catch (e) { return false; }
}
function connect() {
  es = new EventSource(B + '/events?pw=' + encodeURIComponent(pass) + '&name=' + encodeURIComponent(localStorage.getItem('chat_name') || '') + '&room=' + encodeURIComponent(room));
  let chatCid = '';
  es.addEventListener('hello', (e) => {
    try { chatCid = JSON.parse(e.data).cid || ''; } catch (err) { }
    if (!window.__pingTimer) window.__pingTimer = setInterval(() => {
      if (!pass || !chatCid) return;
      fetch(B + '/ping?pw=' + encodeURIComponent(pass) + '&cid=' + encodeURIComponent(chatCid)).catch(() => { });
    }, 60000);
    // первый пинг сразу — чтобы новый клиент сразу появился в «онлайн»
    if (chatCid) fetch(B + '/ping?pw=' + encodeURIComponent(pass) + '&cid=' + encodeURIComponent(chatCid)).catch(() => { });
  });
  es.addEventListener('message', (e) => {
    const m = JSON.parse(e.data);
    if (m.room && m.room !== room) return;
    const mine = m.name === localStorage.getItem('chat_name');
    addMsg(m, mine);
    statusEl.textContent = '';
    if (!mine && document.hidden) decryptMsg(m.text).then(t => {
      const cur = localStorage.getItem('chat_name') || '';
      const isMen = cur && t && t.toLowerCase().includes('@' + cur.toLowerCase());
      notify(isMen ? m.name + ' упомянул(а) вас' : m.name, t || '');
    });
  });
  es.addEventListener('online', (e) => { const names = JSON.parse(e.data); names.forEach(addKnown); onlineEl.textContent = 'онлайн: ' + names.length + ' — ' + names.join(', '); });
  es.addEventListener('edit', (e) => {
    const d = JSON.parse(e.data);
    if (d.room && d.room !== room) return;
    const el = chat.querySelector('[data-id="' + d.id + '"]');
    if (!el) return;
    el.dataset.text = d.text;
    const body = el.querySelector('.body');
    renderBody(body, d.text);
    if (isEnc(d.text)) decryptMsg(d.text).then(t => { if (el.dataset.text === d.text) { renderBody(body, t); el.dataset.text = t; } });
    if (!el.querySelector('.edited')) {
      const ed = document.createElement('span');
      ed.className = 'edited';
      ed.textContent = '· изменено';
      el.insertBefore(ed, el.querySelector('.time'));
    }
  });
  es.addEventListener('delete', (e) => {
    const d = JSON.parse(e.data);
    if (d.room && d.room !== room) return;
    const el = chat.querySelector('[data-id="' + d.id + '"]');
    if (el) el.remove();
    if (my[d.id]) { delete my[d.id]; saveMy(); }
  });
  es.addEventListener('rooms', () => { loadRooms(); });
  es.addEventListener('logout', () => {
    alert('Вас разлогинил администратор чата. Войдите заново.');
    logout();
  });
  es.addEventListener('cleared', (e) => {
    const d = JSON.parse(e.data);
    if (d.room && d.room === room) chat.querySelectorAll('.msg').forEach(x => x.remove());
  });
  es.addEventListener('roomDeleted', (e) => {
    const d = JSON.parse(e.data);
    roomList = roomList.filter(x => x.slug !== d.room);
    paintRoomMenu();
    if (d.room && d.room === room) switchRoom('general');
  });
  es.onerror = () => { statusEl.textContent = 'переподключаюсь…'; };
}
const sugEl = document.getElementById('suggest');
let sugItems = [], sugIdx = -1, sugStart = -1;
function hideSuggest() { sugEl.style.display = 'none'; sugItems = []; sugIdx = -1; sugStart = -1; }
function paintSuggest() {
  sugEl.querySelectorAll('button').forEach((b, i) => b.classList.toggle('sel', i === sugIdx));
  const cur = sugEl.querySelectorAll('button')[sugIdx];
  if (cur) cur.scrollIntoView({ block: 'nearest' });
}
function showSuggest(prefix) {
  const q = prefix.toLowerCase();
  sugItems = [...known].filter(n => String(n).toLowerCase().startsWith(q)).slice(0, 8);
  if (!sugItems.length) { hideSuggest(); return; }
  sugIdx = 0;
  sugEl.innerHTML = sugItems.map((n, i) => '<button data-i="' + i + '"' + (i === 0 ? ' class="sel"' : '') + '>@' + esc(n) + '</button>').join('');
  sugEl.style.display = 'flex';
}
function updateSuggest() {
  const p = input.selectionStart || 0;
  const m = /(?:^|\s)@([\wА-Яа-яЁё.\-]*)$/.exec(input.value.slice(0, p));
  if (!m) { hideSuggest(); return; }
  sugStart = p - m[1].length - 1;
  showSuggest(m[1]);
}
function mentionInput(nick) {
  const tag = '@' + nick + ' ';
  const p = input.selectionStart == null ? input.value.length : input.selectionStart;
  const start = sugStart >= 0 && sugStart <= p ? sugStart : p;
  input.value = input.value.slice(0, start) + tag + input.value.slice(p);
  input.focus();
  const np = start + tag.length;
  try { input.setSelectionRange(np, np); } catch (e) { }
  hideSuggest();
}
input.addEventListener('input', updateSuggest);
input.addEventListener('blur', () => { setTimeout(hideSuggest, 150); });
sugEl.addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (b && sugItems[+b.dataset.i] != null) mentionInput(sugItems[+b.dataset.i]);
});
async function sendMsg() {
  const text = input.value.trim();
  if (!text) return;
  input.value = '';
  const mentions = [];
  TOKEN_RE.lastIndex = 0; let mm;
  while ((mm = TOKEN_RE.exec(text))) { const n2 = nickOf(mm[1]); if (n2 && !mentions.includes(n2)) mentions.push(n2); }
  const payload = await encryptMsg(text);
  fetch(B + '/send', { method:'POST', headers:{'Content-Type':'application/json'},
    body: JSON.stringify({ pw: pass, name: localStorage.getItem('chat_name'), text: payload, mentions, room }) })
    .then(r => { if (r.status === 401) { logout(); return null; } return r.json(); })
    .then(d => {
      if (!d || !d.id) return;
      my[d.id] = d.token;
      saveMy();
      const el = chat.querySelector('[data-id="' + d.id + '"]');
      if (el && !el.querySelector('.tools')) addButtons(el.querySelector('.time') || el);
    });
}
sendBtn.onclick = sendMsg;
input.addEventListener('keydown', e => {
  if (sugItems.length) {
    if (e.key === 'ArrowDown') { e.preventDefault(); sugIdx = (sugIdx + 1) % sugItems.length; paintSuggest(); return; }
    if (e.key === 'ArrowUp') { e.preventDefault(); sugIdx = (sugIdx - 1 + sugItems.length) % sugItems.length; paintSuggest(); return; }
    if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); mentionInput(sugItems[sugIdx]); return; }
    if (e.key === 'Escape') { hideSuggest(); return; }
  }
  if (e.key === 'Enter') sendMsg();
});

document.getElementById('rename').onclick = async function () {
  const n = prompt('Новое имя (до 24 символов):', localStorage.getItem('chat_name') || '');
  if (n === null) return;
  const t = n.trim();
  if (!t || t.length > 24) { alert('Имя не может быть пустым или длиннее 24 символов'); return; }
  const oldName2 = localStorage.getItem('chat_name') || '';
  let tok = '';
  try { tok = JSON.parse(localStorage.getItem('chat_names') || '{}')[t] || ''; } catch (e) { }
  const npw0 = savedNp(t) || savedNp(oldName2);
  try {
    const r = await fetch(B + '/names', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pw: pass, name: t, ntoken: tok, namepw: npw0 || undefined }) });
    if (r.status === 403) {
      let pj = null; try { pj = await r.json(); } catch (e) { }
      if (pj && pj.pwRequired) {
        const np = prompt('Ник «' + t + '» закреплён паролем. Введите пароль ника:');
        if (np === null || !np.trim()) { alert('Смена имени отменена'); return; }
        const r2 = await fetch(B + '/names', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pw: pass, name: t, namepw: np.trim() }) });
        if (r2.status !== 200) { alert('Неверный пароль ника'); return; }
        const nj2 = await r2.json();
        if (nj2 && nj2.nameToken) { try { const nm = JSON.parse(localStorage.getItem('chat_names') || '{}'); nm[t] = nj2.nameToken; localStorage.setItem('chat_names', JSON.stringify(nm)); } catch (e) { } }
        saveNp(t, np.trim());
      } else { alert('Ник «' + t + '» уже занят другим участником'); return; }
    } else if (r.status === 200) {
      const j = await r.json();
      if (j && j.nameToken) { try { const nm = JSON.parse(localStorage.getItem('chat_names') || '{}'); nm[t] = j.nameToken; localStorage.setItem('chat_names', JSON.stringify(nm)); } catch (e) { } }
      if (npw0) saveNp(t, npw0);
    }
  } catch (e) { }
  localStorage.setItem('chat_name', t);
  if (es) es.close();
  connect();
  syncKeyToSW();
  ensurePush(true);
};

document.getElementById('npw').onclick = async function () {
  const n = localStorage.getItem('chat_name') || '';
  if (!n) return;
  const np = prompt('Пароль для ника «' + n + '» (запомни: он нужен для входа с других устройств; пусто — убрать пароль):', savedNp(n) || '');
  if (np === null) return;
  const v = np.trim();
  let tok = ''; try { tok = JSON.parse(localStorage.getItem('chat_names') || '{}')[n] || ''; } catch (e) { }
  try {
    const r = await fetch(B + '/names', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pw: pass, name: n, ntoken: tok, namepw: v }) });
    if (r.status === 200) { saveNp(n, v); alert(v ? 'Пароль ника установлен' : 'Пароль ника убран'); }
    else alert('Не удалось: токен владения этим ником не совпал');
  } catch (e) { alert('Ошибка сети'); }
};

function b64ToU8(b64) {
  const raw = atob(b64.replace(/-/g, '+').replace(/_/g, '/'));
  const u8 = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) u8[i] = raw.charCodeAt(i);
  return u8;
}
async function ensurePush(auto) {
  if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) return;
  if (!pass) return;
  if (Notification.permission === 'denied') { updateBell(); return; }
  if (Notification.permission !== 'granted' && auto) return;
  let reg = null;
  try {
    if (window.__swReady) reg = await Promise.race([window.__swReady, new Promise(r => setTimeout(() => r(null), 4000))]);
    if (!reg) { try { reg = await navigator.serviceWorker.register(B + '/sw.js'); } catch (e) { console.warn('SW register:', e); } }
    if (reg && !reg.active) { try { await navigator.serviceWorker.ready; } catch (e) { console.warn('SW ready:', e); } }
    if (!reg || !reg.active) reg = await navigator.serviceWorker.getRegistration();
  } catch (e) { console.warn('SW:', e); }
  if (!reg || !reg.active) { if (!auto) alert('Service worker ещё не активирован — подожди пару секунд и нажми ещё раз'); return; }
  let sub = null;
  try { sub = await reg.pushManager.getSubscription(); } catch (e) { }
  // если подписка сделана с другим ключом VAPID — пересоздаём её
  if (sub && sub.options && sub.options.applicationServerKey) {
    try {
      const cur = new Uint8Array(sub.options.applicationServerKey);
      const want = b64ToU8('${VAPID.raw}');
      if (cur.length !== want.length || cur.some((x, i) => x !== want[i])) { await sub.unsubscribe().catch(() => { }); sub = null; }
    } catch (e) { }
  }
  if (!sub) {
    if (Notification.permission !== 'granted') {
      const perm = await Notification.requestPermission();
      if (perm !== 'granted') { updateBell(); return; }
    }
    try {
      sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToU8('${VAPID.raw}') });
    } catch (e) { if (!auto) alert('Не удалось подписаться: ' + e.message); return; }
  }
  try {
    await fetch(B + '/push/subscribe?pw=' + encodeURIComponent(pass), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pw: pass, name: localStorage.getItem('chat_name') || '', sub: sub.toJSON() }) });
  } catch (e) { if (!auto) alert('Не удалось сохранить подписку: ' + e.message); return; }
  syncKeyToSW();
  updateBell();
}
document.getElementById('bell').onclick = () => ensurePush(false);
updateBell();

let theme = localStorage.getItem('chat_theme');
if (!theme) theme = (window.matchMedia && matchMedia('(prefers-color-scheme: light)').matches) ? 'light' : 'dark';
function applyTheme(t) {
  document.body.classList.toggle('light', t === 'light');
  document.getElementById('theme').textContent = t === 'light' ? '🌙' : '☀️';
}
applyTheme(theme);
document.getElementById('theme').onclick = () => {
  theme = theme === 'light' ? 'dark' : 'light';
  localStorage.setItem('chat_theme', theme);
  applyTheme(theme);
};
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && es && pass) loadHistory();
});

function logout() {
  localStorage.removeItem('chat_pass');
  document.getElementById('gate').style.display = 'flex';
  if (es) { es.close(); es = null; }
}
document.getElementById('exit').onclick = async function () {
  if (!confirm('Выйти из чата?')) return;
  const oldName = localStorage.getItem('chat_name') || '';
  let oldTok = '';
  try { oldTok = JSON.parse(localStorage.getItem('chat_names') || '{}')[oldName] || ''; } catch (e) { }
  if (oldName) {
    try {
      await fetch(B + '/release', { method: 'POST', headers: { 'Content-Type': 'application/json' }, keepalive: true, body: JSON.stringify({ pw: pass, name: oldName, ntoken: oldTok }) });
    } catch (e) { }
  }
  localStorage.removeItem('chat_pass');
  localStorage.removeItem('chat_name');
  pass = '';
  encKeyCache = null;
  if (es) { es.close(); es = null; }
  chat.innerHTML = '';
  statusEl.textContent = '';
  onlineEl.textContent = '';
  document.getElementById('gate').style.display = 'flex';
  document.getElementById('name').value = '';
  document.getElementById('pass').value = '';
  document.getElementById('name').focus();
};
function tryEnter(n, p) {
  const auto = localStorage.getItem('chat_name') === n && localStorage.getItem('chat_pass') === p;
  if (!auto) {
    localStorage.setItem('chat_name', n);
    localStorage.setItem('chat_pass', p);
  }
  pass = p;
  loadHistory().then(ok => {
    if (ok === true) {
      document.getElementById('gate').style.display = 'none';
      loadRooms();
      connect();
      syncKeyToSW();
      input.focus();
      return;
    }
    if (ok === 'taken') { localStorage.removeItem('chat_pass'); return; }
    localStorage.removeItem('chat_pass');
    document.getElementById('err').textContent = 'Не удалось войти: проверьте код-приглашение и что сервер запущен, затем нажмите «Войти» ещё раз';
  });
}
document.getElementById('join').onclick = () => {
  const n = document.getElementById('name').value.trim();
  const p = document.getElementById('pass').value.trim();
  if (!n) { document.getElementById('err').textContent = 'Введи имя'; return; }
  if (!p) { document.getElementById('err').textContent = 'Введи код-приглашение'; return; }
  tryEnter(n, p);
};
if (name && pass) tryEnter(name, pass);
if ('serviceWorker' in navigator) window.__swReady = navigator.serviceWorker.register(B + '/sw.js').then(() => navigator.serviceWorker.ready).catch(e => { console.warn('SW регистрация не удалась:', e && e.message || e); return null; });
</script>
</body>
</html>`;

// --- Web Push: шифрование aes128gcm (RFC 8291), подпись VAPID (RFC 8292) ---
function hkdf(ikm, salt, info, len) {
  const prk = crypto.createHmac('sha256', salt).update(ikm).digest();
  const parts = [];
  let t = Buffer.alloc(0);
  let total = 0, i = 1;
  while (total < len) {
    t = crypto.createHmac('sha256', prk).update(Buffer.concat([t, info, Buffer.from([i])])).digest();
    parts.push(t); total += t.length; i++;
  }
  return Buffer.concat(parts).slice(0, len);
}

function encryptWebPush(payloadStr, p256dh, auth) {
  const clientPub = Buffer.from(p256dh.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
  const authSecret = Buffer.from(auth.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.generateKeys();
  const ephPub = ecdh.getPublicKey();
  const ecdhSecret = ecdh.computeSecret(clientPub);
  const ikm = hkdf(ecdhSecret, authSecret, Buffer.concat([Buffer.from('WebPush: info\0'), clientPub, ephPub]), 32);
  const salt = crypto.randomBytes(16);
  const cekey = hkdf(ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16);
  const cenonce = hkdf(ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12);
  const plain = Buffer.concat([Buffer.from(payloadStr), Buffer.from([2])]);
  const cipher = crypto.createCipheriv('aes-128-gcm', cekey, cenonce);
  const ct = Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
  const header = Buffer.concat([salt, Buffer.from([0, 0, 0x10, 0]), Buffer.from([ephPub.length]), ephPub]);
  return Buffer.concat([header, ct]);
}

// ES256 JWS требует «сырую» подпись r||s по 32 байта, а Node отдаёт DER — конвертируем
function derToRaw(sig) {
  let p = 2; // p — позиция тега INTEGER
  const rlen = sig[p + 1];
  let r = sig.slice(p + 2, p + 2 + rlen);
  p += 2 + rlen;
  const slen = sig[p + 1];
  let s = sig.slice(p + 2, p + 2 + slen);
  if (r.length > 32) r = r.subarray(r.length - 32);
  if (s.length > 32) s = s.subarray(s.length - 32);
  const pad = x => Buffer.concat([Buffer.alloc(Math.max(0, 32 - x.length), 0), x]).slice(-32);
  return Buffer.concat([pad(r), pad(s)]);
}

function vapidAuth(endpoint) {
  const aud = new URL(endpoint).origin;
  const head = Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'ES256' })).toString('base64url');
  const body = Buffer.from(JSON.stringify({ aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: CONTACT })).toString('base64url');
  const unsigned = head + '.' + body;
  const priv = crypto.createPrivateKey({ key: Buffer.from(VAPID.private, 'base64url'), format: 'der', type: 'pkcs8' });
  const sig = crypto.sign('sha256', Buffer.from(unsigned), priv);
  return { Authorization: 'vapid t=' + unsigned + '.' + derToRaw(sig).toString('base64url') + ', k=' + (VAPID.raw || VAPID.public) };
}

function sendPushOne(sub, payloadStr) {
  return new Promise(resolve => {
    try {
      const body = encryptWebPush(payloadStr, sub.keys.p256dh, sub.keys.auth);
      const u = new URL(sub.endpoint);
      const headers = { 'Content-Type': 'application/octet-stream', 'Content-Encoding': 'aes128gcm', 'TTL': '3600', 'Content-Length': body.length, ...vapidAuth(sub.endpoint) };
      const req = https.request(u, { method: 'POST', headers, timeout: 10000 }, res => {
        res.resume();
        res.on('end', () => resolve(res.statusCode));
      });
      req.on('error', () => resolve(0));
      req.on('timeout', () => { req.destroy(); resolve(0); });
      req.end(body);
    } catch (e) { resolve(0); }
  });
}

// --- подписки push: кэш в памяти, персистентность — БД (dchat_subs) или файл ---
const SUBS_FILE = path.join(__dirname, 'subscriptions.json');
let subs = [];
try { subs = (JSON.parse(fs.readFileSync(SUBS_FILE, 'utf8')) || []).slice(0, 1000); } catch (e) { subs = []; }
function saveSubs() { try { fs.writeFileSync(SUBS_FILE, JSON.stringify(subs.slice(0, 1000))); } catch (e) { } }

// --- реестр ников: имя принадлежит первому, кто им вошёл; вернуть может только предъявив свой токен ---
const NAMES_FILE = path.join(__dirname, 'names.json');
let nameRegistry = {};
try { nameRegistry = JSON.parse(fs.readFileSync(NAMES_FILE, 'utf8')) || {}; } catch (e) { }
function saveNames() { try { fs.writeFileSync(NAMES_FILE, JSON.stringify(nameRegistry)); } catch (e) { } }
// пароли ников: хэш sha256(имя|пароль|соль) — один на ник, вход с любого устройства
const NAMESPW_FILE = path.join(__dirname, 'namepw.json');
let namePw = {};
try { namePw = JSON.parse(fs.readFileSync(NAMESPW_FILE, 'utf8')) || {}; } catch (e) { }
function saveNamesPw() { try { fs.writeFileSync(NAMESPW_FILE, JSON.stringify(namePw)); } catch (e) { } }
function namePwHash(key, pw) { return crypto.createHash('sha256').update(key + '|' + String(pw) + '|dchat-namepw-v1').digest('hex'); }
async function nameLogin(rawName, ntoken, namepw) {
  const key = norm(rawName);
  if (!key) return { code: 400, msg: 'Имя не указано' };
  const npw = (namepw === undefined || namepw === null) ? undefined : String(namepw).slice(0, 64);
  if (dbMode === 'db') {
    let known = null;
    try { known = await dbGetNameRow(key); }
    catch (e) { dbDown(e); known = nameRegistry[key] ? { token: nameRegistry[key], phash: namePw[key] || null } : null; }
    if (known) {
      if (ntoken && ntoken === known.token) {
        if (npw !== undefined) {
          const nh = npw ? namePwHash(key, npw) : null;
          if ((nh || null) !== (known.phash || null)) {
            try { await rfetch('PATCH', '/dchat_names?name_norm=eq.' + encodeURIComponent(key), { phash: nh }); mirName(key, known.token, nh); console.log('Ники: обновлён пароль ника — ' + key); }
            catch (e) { dbDown(e); }
          }
        }
        return { code: 200, token: known.token };
      }
      if (npw && known.phash && secEq(namePwHash(key, npw), known.phash)) {
        const tok = crypto.randomBytes(16).toString('base64url');
        try { await dbSetName(key, tok, known.phash); mirName(key, tok, known.phash); }
        catch (e) { dbDown(e); return { code: 503, msg: 'БД недоступна' }; }
        console.log('Ники: вход по паролю ника — ' + key);
        return { code: 200, token: tok };
      }
      return { code: 403, msg: 'Ник занят', pwRequired: !!known.phash };
    }
    let cnt = 0;
    try { cnt = await dbCountNames(); } catch (e) { cnt = Object.keys(nameRegistry).length; }
    if (cnt > 500) return { code: 403, msg: 'Реестр имён переполнен' };
    const tok = crypto.randomBytes(16).toString('base64url');
    const ph = npw ? namePwHash(key, npw) : null;
    try { await dbSetName(key, tok, ph); } catch (e2) { dbDown(e2); return { code: 503, msg: 'БД недоступна' }; }
    mirName(key, tok, ph);
    return { code: 200, token: tok, created: true };
  }
  if (nameRegistry[key]) {
    if (ntoken && ntoken === nameRegistry[key]) {
      if (npw !== undefined) {
        const nh = npw ? namePwHash(key, npw) : null;
        if ((nh || null) !== (namePw[key] || null)) {
          if (nh) namePw[key] = nh; else delete namePw[key];
          saveNamesPw();
          mirName(key, nameRegistry[key], nh);
          console.log('Ники: обновлён пароль ника — ' + key);
        }
      }
      return { code: 200, token: nameRegistry[key] };
    }
    if (npw && namePw[key] && secEq(namePwHash(key, npw), namePw[key])) {
      const tok = crypto.randomBytes(16).toString('base64url');
      nameRegistry[key] = tok;
      saveNames();
      mirName(key, tok, namePw[key]);
      console.log('Ники: вход по паролю ника — ' + key);
      return { code: 200, token: tok };
    }
    return { code: 403, msg: 'Ник занят', pwRequired: !!namePw[key] };
  }
  if (Object.keys(nameRegistry).length > 500) return { code: 403, msg: 'Реестр имён переполнен' };
  const tok = crypto.randomBytes(16).toString('base64url');
  const ph = npw ? namePwHash(key, npw) : null;
  nameRegistry[key] = tok;
  if (ph) namePw[key] = ph; else delete namePw[key];
  saveNames(); saveNamesPw();
  mirName(key, tok, ph);
  return { code: 200, token: tok, created: true };
}
async function pushToAll(msg, mentions) {
  if (!subs.length) { console.log('Пуш: подписок нет, некому отправлять'); return; }
  const menc = (mentions || []).map(norm);
  const isEncMsg = isEncPush(msg.text);
  // Web Push payload ограничен ~4096 байт: шифротекст в пуше — только если он короткий
  let encOut = null;
  if (isEncMsg && msg.text.length <= 3800) encOut = msg.text;
  let sent = 0, failed = 0;
  for (const s of subs.slice()) {
    const isM = menc.length && s.name && menc.includes(norm(s.name));
    const title = isM ? msg.name + ' упомянул(а) вас' : msg.name;
    const payloadStr = isEncMsg
      ? JSON.stringify({ title, body: encOut ? '' : 'Новое сообщение', ...(encOut ? { enc: encOut } : {}), tag: 'chat-msg' })
      : JSON.stringify({ title, body: (msg.text || '').slice(0, 160), tag: 'chat-msg' });
    const code = await sendPushOne(s, payloadStr);
    if (code === 201) sent++;
    else if (code === 410 || code === 404 || code === 403) { failed++; subs = subs.filter(x => x.endpoint !== s.endpoint); if (dbMode === 'db') dbDelSub(s.endpoint).catch(() => { }); saveSubs(); console.log('Пуш: подписка недействительна (' + code + ') — удалена: ' + (s.name || '')); }
    else { failed++; console.log('Пуш: не доставлен (код ' + code + ') для ' + (s.name || 'без имени')); }
  }
  console.log('Пуш: от «' + msg.name + '» подписок ' + subs.length + ', отправлено ' + sent + ', ошибок ' + failed);
}

const ENC_PREFIX_S = 'enc1:';
const ENC_SALT_S = 'dchat-e2e-v1';
function isEncPush(t) { return typeof t === 'string' && t.startsWith(ENC_PREFIX_S); }
// серверное шифрование открытых текстов (совместимо с клиентским enc1: AES-GCM-256, PBKDF2 120k, salt dchat-e2e-v1)
function serverEncKey() { return crypto.pbkdf2Sync(PASSWORD, ENC_SALT_S, 120000, 32, 'sha256'); }
function serverEncrypt(t) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', serverEncKey(), iv);
  const ct = Buffer.concat([c.update(String(t), 'utf8'), c.final(), c.getAuthTag()]);
  return ENC_PREFIX_S + iv.toString('base64url') + ':' + ct.toString('base64url');
}
function encIfPlain(t) { return isEncPush(t) ? t : serverEncrypt(t); }

function norm(n) { return (n || '').trim().toLowerCase(); }
function knownNames() {
  const set = new Set();
  for (const k of Object.keys(nameRegistry)) set.add(k);
  for (const s of subs) if (s.name) set.add(norm(s.name));
  for (const c of clients.values()) if (c.name && c.name !== 'гость') set.add(norm(c.name));
  return set;
}
const MENTION_RE = /@([\wА-Яа-яЁё.\-]{1,32})/g;
function findMentions(text) {
  const out = [];
  for (const n of knownNames()) {
    const nn = norm(n);
    if (!nn) continue;
    MENTION_RE.lastIndex = 0;
    let m;
    while ((m = MENTION_RE.exec(text))) {
      const t = m[1].toLowerCase();
      if (t === nn || (t.length >= 3 && nn.startsWith(t))) { out.push(n); break; }
    }
  }
  return out;
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const pw = url.searchParams.get('pw') || '';
  let p = url.pathname;
  if (BASE) {
    if (p === BASE) p = '/';
    else if (p.startsWith(BASE + '/')) p = p.slice(BASE.length);
    else if (p === '/') { res.writeHead(302, { Location: BASE }); return res.end(); }
  }

  if (p === '/' && req.method === 'GET') {
    return send(res, 200, HTML, 'text/html; charset=utf-8');
  }

  if (p === '/qr' && req.method === 'GET') {
    return send(res, 200, QR_HTML.split('__BASE__').join(BASE), 'text/html; charset=utf-8');
  }

  if (p === '/qrcode.js' && req.method === 'GET') {
    return send(res, 200, Buffer.from(QR_B64, 'base64'), 'application/javascript; charset=utf-8');
  }

  if (p === '/manifest.webmanifest' && req.method === 'GET') {
    return send(res, 200, MANIFEST, 'application/manifest+json; charset=utf-8');
  }

  if (p === '/sw.js' && req.method === 'GET') {
    return send(res, 200, SW_JS, 'application/javascript; charset=utf-8');
  }

  if (p === '/icon-192.png' && req.method === 'GET') {
    return send(res, 200, Buffer.from(ICON192_B64, 'base64'), 'image/png');
  }

  if (p === '/icon-512.png' && req.method === 'GET') {
    return send(res, 200, Buffer.from(ICON512_B64, 'base64'), 'image/png');
  }

  // ===== АДМИНКА =====
  if (p === '/admin' && req.method === 'GET') {
    return send(res, 200, ADMIN_PAGE, 'text/html; charset=utf-8');
  }

  if (p === '/admin/login' && req.method === 'POST') {
    let body = '';
    req.on('data', c => { body += c; if (body.length > 2000) req.destroy(); });
    req.on('end', async () => {
      try {
        const j = JSON.parse(body || '{}');
        if (Date.now() - adminLastFail < 1500) await new Promise(r => setTimeout(r, 1500));
        if (!adminPwOk(j.pw)) { adminLastFail = Date.now(); return send(res, 401, 'Неверный пароль'); }
        adminLastFail = 0;
        const tok = crypto.randomBytes(32).toString('hex');
        adminSessions.set(tok, Date.now());
        return send(res, 200, JSON.stringify({ token: tok }), 'application/json; charset=utf-8');
      } catch (e) { return send(res, 400, 'Плохой JSON'); }
    });
    return;
  }

  if (p === '/admin/users' && req.method === 'GET') {
    if (!adminAuth(req)) return send(res, 401, 'Нужен вход в админку');
    (async () => {
      try {
        const online = new Set(onlineList().map(norm));
        let names = [];
        let counts = {};
        if (dbMode === 'db') {
          try {
            const nRows = await rfetch('GET', '/dchat_names?select=name_norm&order=name_norm.asc');
            names = (nRows || []).map(r => r.name_norm).filter(Boolean);
            const mRows = await rfetch('GET', '/dchat_messages?select=name&limit=100000');
            for (const r of (mRows || [])) { const k = norm(r.name || ''); if (k) counts[k] = (counts[k] || 0) + 1; }
          } catch (e) { dbDown(e); }
        }
        if (!names.length) {
          names = Object.keys(nameRegistry);
          for (const m of messages) { const k = norm(m.name || ''); if (k) counts[k] = (counts[k] || 0) + 1; }
        }
        names.sort();
        return send(res, 200, JSON.stringify({ users: names.map(n => ({ name: n, count: counts[n] || 0, online: online.has(n) })) }), 'application/json; charset=utf-8');
      } catch (e) { return send(res, 500, 'Ошибка списка пользователей'); }
    })();
    return;
  }

  if (p === '/admin/rooms' && req.method === 'GET') {
    if (!adminAuth(req)) return send(res, 401, 'Нужен вход в админку');
    (async () => {
      try {
        let counts = {};
        if (dbMode === 'db') {
          try {
            const mRows = await rfetch('GET', '/dchat_messages?select=room&limit=100000');
            for (const r of (mRows || [])) { const k = r.room || 'general'; counts[k] = (counts[k] || 0) + 1; }
          } catch (e) { dbDown(e); }
        } else {
          for (const m of messages) { const k = m.room || 'general'; counts[k] = (counts[k] || 0) + 1; }
        }
        const list = [...rooms.entries()].map(([slug, title]) => ({ slug, title, count: counts[slug] || 0 }));
        return send(res, 200, JSON.stringify({ rooms: list }), 'application/json; charset=utf-8');
      } catch (e) { return send(res, 500, 'Ошибка списка комнат'); }
    })();
    return;
  }

  if (p.startsWith('/admin/') && req.method === 'POST') {
    let body = '';
    req.on('data', c => { body += c; if (body.length > 200000) req.destroy(); });
    req.on('end', async () => {
      try {
        if (!adminAuth(req)) return send(res, 401, 'Нужен вход в админку');
        const j = JSON.parse(body || '{}');
        const act = p.slice('/admin/'.length);
        if (act === 'users/create') {
          const raw = safeText(j.name, 32);
          if (!raw) return send(res, 400, 'Имя не указано');
          const r = await nameLogin(raw, null);
          if (r.code !== 200) return send(res, r.code, r.msg || 'Не удалось создать');
          return send(res, 200, JSON.stringify({ ok: true, token: r.token }), 'application/json; charset=utf-8');
        }
        if (act === 'users/delete') {
          const key = norm(j.name || '');
          if (!key) return send(res, 400, 'Имя не указано');
          const mnames = await adminNamesFor(key);
          await adminDeleteUserMsgs(key);
          mirUserDel(mnames, key);
          if (dbMode === 'db') { try { await dbDelName(key); } catch (e) { dbDown(e); } }
          if (nameRegistry[key]) { delete nameRegistry[key]; saveNames(); }
          if (namePw[key]) { delete namePw[key]; saveNamesPw(); }
          return send(res, 200, 'ok');
        }
        if (act === 'users/merge') {
          const from = norm(j.from || '');
          const intoRaw = safeText(j.into, 32);
          const into = norm(intoRaw || '');
          if (!from || !into) return send(res, 400, 'Не указаны имена');
          if (from === into) return send(res, 400, 'Имена совпадают');
          const mnamesM = await adminNamesFor(from);
          await adminRenameUserMsgs(from, intoRaw);
          mirUserMerge(mnamesM, intoRaw, from);
          if (dbMode === 'db') { try { await dbDelName(from); } catch (e) { dbDown(e); } }
          if (nameRegistry[from]) { delete nameRegistry[from]; saveNames(); }
          if (namePw[from]) { delete namePw[from]; saveNamesPw(); }
          return send(res, 200, 'ok');
        }
        if (act === 'rooms/create') {
          const title = safeText(j.title, 60);
          if (!title) return send(res, 400, 'Пустое название');
          const slug = slugFromTitle(title);
          rooms.set(slug, title);
          roomAlive(slug);
          if (dbMode === 'db') { try { await rfetch('POST', '/dchat_rooms', [{ slug: slug, title: title }], { Prefer: 'resolution=merge-duplicates' }); } catch (e) { dbDown(e); } }
          saveRoomsFile();
          mirRoom(slug, title);
          broadcast('rooms', {});
          return send(res, 200, JSON.stringify({ slug: slug, title: title }), 'application/json; charset=utf-8');
        }
        if (act === 'rooms/delete') {
          const slug = String(j.slug || '');
          if (!slugOk(slug)) return send(res, 400, 'Плохой slug');
          if (!rooms.has(slug)) return send(res, 404, 'Нет такой комнаты');
          if (slug === 'general') return send(res, 400, 'Комнату «Общий» удалить нельзя');
          await adminDeleteRoom(slug);
          mirRoomDel(slug);
          broadcast('roomDeleted', { room: slug });
          return send(res, 200, 'ok');
        }
        if (act === 'password') {
          const old = j.old, nw = String(j.new || '');
          if (!adminPwOk(old)) return send(res, 401, 'Неверный текущий пароль');
          if (nw.length < 6) return send(res, 400, 'Новый пароль — минимум 6 символов');
          adminSetPw(nw);
          const tok = crypto.randomBytes(32).toString('hex');
          adminSessions.set(tok, Date.now());
          return send(res, 200, JSON.stringify({ ok: true, token: tok }), 'application/json; charset=utf-8');
        }
        return send(res, 404, 'Неизвестный админ-маршрут');
      } catch (e) { return send(res, 400, 'Ошибка операции'); }
    });
    return;
  }

  if (p === '/admin/users' || p === '/admin/rooms') return send(res, 405, 'Метод не поддерживается');

  if (p === '/push/log' && req.method === 'POST') {
    if (!pwOk(pw)) return send(res, 401, 'Неверный код');
    let body = '';
    req.on('data', c => { body += c; if (body.length > 10000) req.destroy(); });
    req.on('end', () => {
      try {
        const j = JSON.parse(body);
        console.log('Пуш-лог: ' + (j.event || '?') + ' ' + (j.info || '') + ' (написал ' + (j.name || '') + ')');
      } catch (e) { }
      return send(res, 200, 'ok');
    });
    return;
  }

  if (p === '/push/subscribe' && req.method === 'POST') {
    if (!pwOk(pw)) return send(res, 401, 'Неверный код');
    let body = '';
    req.on('data', c => { body += c; if (body.length > 100000) req.destroy(); });
    req.on('end', async () => {
      try {
        const j = JSON.parse(body);
        const sub = j.sub || j;
        if (!sub.endpoint || !sub.keys || !sub.keys.p256dh || !sub.keys.auth) return send(res, 400, 'Плохая подписка');
        if (!/^https:/.test(sub.endpoint)) return send(res, 400, 'Только https-эндпойнты');
        subs = subs.filter(s => s.endpoint !== sub.endpoint);
        subs.push({ endpoint: sub.endpoint, keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth }, name: (j.name || '').slice(0, 24) });
        if (subs.length > 1000) subs = subs.slice(-1000);
        let ok = true;
        if (dbMode === 'db') { try { await dbUpsertSub(subs[subs.length - 1]); } catch (e) { dbDown(e); ok = false; } }
        if (!ok || dbMode === 'file') saveSubs();
        console.log('Подписка сохранена: ' + (j.name || '(без имени)') + ' …' + sub.endpoint.slice(-6));
        return send(res, 200, 'ok');
      } catch (e) { return send(res, 400, 'Плохой JSON'); }
    });
    return;
  }

  if (p === '/push/unsubscribe' && req.method === 'POST') {
    if (!pwOk(pw)) return send(res, 401, 'Неверный код');
    let body = '';
    req.on('data', c => { body += c; if (body.length > 100000) req.destroy(); });
    req.on('end', async () => {
      try {
        const j = JSON.parse(body);
        const ep = j.endpoint || (j.sub && j.sub.endpoint);
        if (ep) {
          subs = subs.filter(s => s.endpoint !== ep);
          let ok = true;
          if (dbMode === 'db') { try { await dbDelSub(ep); } catch (e) { dbDown(e); ok = false; } }
          if (!ok || dbMode === 'file') saveSubs();
        }
        return send(res, 200, 'ok');
      } catch (e) { return send(res, 400, 'Плохой JSON'); }
    });
    return;
  }

  // список комнат
  if (p === '/rooms' && req.method === 'GET') {
    if (!pwOk(pw)) return send(res, 401, 'Неверный код');
    return send(res, 200, JSON.stringify([...rooms.entries()].map(([slug, title]) => ({ slug, title }))), 'application/json; charset=utf-8');
  }

  // создание комнаты
  if (p === '/rooms' && req.method === 'POST') {
    let body = '';
    req.on('data', c => { body += c; if (body.length > 2000) req.destroy(); });
    req.on('end', async () => {
      try {
        const j = JSON.parse(body);
        if (!pwOk(pw) && !pwOk(j.pw)) return send(res, 401, 'Неверный код');
        const title = safeText(j.title, 60);
        if (!title) return send(res, 400, 'Пустое название');
        const slug = slugFromTitle(title);
        rooms.set(slug, title);
        roomAlive(slug);
        if (dbMode === 'db') { try { await rfetch('POST', '/dchat_rooms', [{ slug, title }], { Prefer: 'resolution=merge-duplicates' }); } catch (e) { dbDown(e); } }
        saveRoomsFile();
        mirRoom(slug, title);
        broadcast('rooms', {});
        return send(res, 200, JSON.stringify({ slug, title }), 'application/json; charset=utf-8');
      } catch (e) { return send(res, 400, 'Плохой JSON'); }
    });
    return;
  }

  // удаление комнаты (вместе с её историей)
  // сброс всех сессий: разлогинить всех онлайн-клиентов (требует пароль удаления)
  if (p === '/kickall' && req.method === 'POST') {
    let body = '';
    req.on('data', c => { body += c; if (body.length > 2000) req.destroy(); });
    req.on('end', () => {
      try {
        let d = {};
        try { d = JSON.parse(body || '{}'); } catch (e) { }
        if (!dpOk(pw) && !dpOk(d.pw)) return send(res, 401, 'Неверный пароль удаления');
        broadcast('logout', { ts: Date.now() });
        console.log('Все сессии сброшены (kickall)');
        return send(res, 200, 'ok');
      } catch (e) { return send(res, 400, 'Плохой JSON'); }
    });
    return;
  }

  if (p === '/rooms/clear' && req.method === 'POST') {
    let body = '';
    req.on('data', c => { body += c; if (body.length > 20000) req.destroy(); });
    req.on('end', async () => {
      try {
        const d = JSON.parse(body);
        if (!dpOk(pw) && !dpOk(d.pw)) return send(res, 401, 'Неверный пароль удаления');
        const slug = roomOf(d.room || '');
        const r = rooms.get(slug);
        if (!r) return send(res, 404, 'Комната не найдена');
        let n = 0;
        if (dbMode === 'db') {
          try { const rows = await rfetch('GET', '/dchat_messages?select=id&room=eq.' + encodeURIComponent(slug)); n = (rows || []).length; await rfetch('DELETE', '/dchat_messages?room=eq.' + encodeURIComponent(slug)); }
          catch (e) { dbDown(e); return send(res, 500, 'БД недоступна'); }
        } else {
          n = messages.filter(m => m.room === slug).length;
          messages = messages.filter(m => m.room !== slug);
          saveHistory();
        }
        mirClearRoom(slug);
        broadcast('cleared', { room: slug });
        console.log('История очищена: комната «' + r + '», удалено ' + n + ' сообщений');
        return send(res, 200, JSON.stringify({ ok: true, deleted: n }), 'application/json; charset=utf-8');
      } catch (e) { return send(res, 400, 'Некорректный запрос'); }
    });
    return;
  }

  if (p === '/rooms/delete' && req.method === 'POST') {
    let body = '';
    req.on('data', c => { body += c; if (body.length > 2000) req.destroy(); });
    req.on('end', async () => {
      try {
        const j = JSON.parse(body);
        if (!pwOk(pw) && !pwOk(j.pw)) return send(res, 401, 'Неверный код');
        if (!dpOk(pw) && !dpOk(j.dp)) return send(res, 403, 'Удаление комнат доступно только админу (нужен пароль удаления)');
        const slug = String(j.slug || '');
        if (!slugOk(slug)) return send(res, 400, 'Плохой slug');
        if (slug === 'general') return send(res, 400, 'Комнату «Общий» удалить нельзя');
        if (!rooms.has(slug)) return send(res, 404, 'Нет такой комнаты');
        rooms.delete(slug);
        markRoomDeleted(slug);
        if (dbMode === 'db') {
          try { await rfetch('DELETE', '/dchat_messages?room=eq.' + encodeURIComponent(slug)); await rfetch('DELETE', '/dchat_rooms?slug=eq.' + encodeURIComponent(slug)); } catch (e) { dbDown(e); }
        } else {
          const before = messages.length;
          messages = messages.filter(m => (m.room || 'general') !== slug);
          if (before !== messages.length) saveHistory();
        }
        saveRoomsFile();
        mirRoomDel(slug);
        broadcast('roomDeleted', { room: slug });
        return send(res, 200, 'ok');
      } catch (e) { return send(res, 400, 'Плохой JSON'); }
    });
    return;
  }

  // выход: владелец освобождает свой ник
  if (p === '/release' && req.method === 'POST') {
    let body = '';
    req.on('data', c => { body += c; if (body.length > 2000) req.destroy(); });
    req.on('end', async () => {
      try {
        const j = JSON.parse(body);
        if (!pwOk(pw) && !pwOk(j.pw)) return send(res, 401, 'Неверный код');
        const key = norm(j.name || '');
        if (key && j.ntoken) {
          let known = nameRegistry[key] || null;
          if (dbMode === 'db') { try { known = (await dbGetName(key)) || known; } catch (e) { dbDown(e); } }
          if (known === j.ntoken) {
            let ok = true;
            if (dbMode === 'db') { try { await dbDelName(key); } catch (e) { dbDown(e); ok = false; } }
            delete nameRegistry[key];
            delete namePw[key];
            saveNamesPw();
            if (!ok || dbMode === 'file') saveNames();
            if (ok) mirNameDel(key);
          }
        }
        return send(res, 200, 'ok');
      } catch (e) { return send(res, 400, 'Плохой JSON'); }
    });
    return;
  }

  // занять «зависший» ник: нельзя — только если он сейчас не в сети
  if (p === '/takeover' && req.method === 'POST') {
    let body = '';
    req.on('data', c => { body += c; if (body.length > 2000) req.destroy(); });
    req.on('end', async () => {
      try {
        const j = JSON.parse(body);
        if (!pwOk(pw) && !pwOk(j.pw)) return send(res, 401, 'Неверный код');
        if (!validName(j.name)) return send(res, 400, 'Некорректное имя');
        const key = norm(j.name);
        const online = [...clients.values()].some(c => norm(c.name) === key);
        if (online) return send(res, 409, 'Ник сейчас в сети — выберите другой');
        const tok = crypto.randomBytes(16).toString('base64url');
        const ph = j.namepw ? namePwHash(key, String(j.namepw).slice(0, 64)) : null;
        let ok = true;
        if (dbMode === 'db') { try { await dbSetName(key, tok, ph); } catch (e) { dbDown(e); ok = false; } }
        if (!ok || dbMode === 'file') { nameRegistry[key] = tok; saveNames(); }
        if (ph) { namePw[key] = ph; saveNamesPw(); }
        if (ok) mirName(key, tok, ph);
        return send(res, 200, JSON.stringify({ nameToken: tok }), 'application/json; charset=utf-8');
      } catch (e) { return send(res, 400, 'Плохой JSON'); }
    });
    return;
  }

  // регистрация ника: отдельный POST (GET-запросы не меняют состояние)
  if (p === '/names' && req.method === 'POST') {
    let body = '';
    req.on('data', c => { body += c; if (body.length > 2000) req.destroy(); });
    req.on('end', async () => {
      try {
        const j = JSON.parse(body);
        if (!pwOk(pw) && !pwOk(j.pw)) return send(res, 401, 'Неверный код');
        const reg = await nameLogin(String(j.name || ''), j.ntoken || '', j.namepw);
        if (reg.code !== 200) return send(res, reg.code, JSON.stringify({ error: reg.msg || 'Недоступно', pwRequired: !!reg.pwRequired }), 'application/json; charset=utf-8');
        return send(res, 200, JSON.stringify({ nameToken: reg.token || null, created: !!reg.created }), 'application/json; charset=utf-8');
      } catch (e) { send(res, 400, 'Некорректный запрос'); }
    });
    return;
  }

  if (p === '/history' && req.method === 'GET') {
    if (!pwOk(pw)) return send(res, 401, 'Неверный код');
    (async () => {
      try {
        const nm = (url.searchParams.get('name') || '').slice(0, 24);
        const room = roomOf(url.searchParams.get('room') || '');
        let list = null;
        if (dbMode === 'db') {
          try { list = (await dbListMessages(room, MAX_MESSAGES)).map(m => ({ id: m.id, name: m.name, text: m.text, ts: Number(m.ts), edited: !!m.edited })); }
          catch (e) { dbDown(e); list = null; }
        }
        if (list === null) list = messages.filter(m => (m.room || 'general') === room).slice(-MAX_MESSAGES).map(m => ({ id: m.id, name: m.name, text: m.text, ts: m.ts, edited: !!m.edited }));
        return send(res, 200, JSON.stringify(list.slice(-100)), 'application/json; charset=utf-8');
      } catch (e) { send(res, 400, 'Некорректный запрос'); }
    })();
    return;
  }

  if (p === '/send' && req.method === 'POST') {
    let body = '';
    req.on('data', c => { body += c; if (body.length > 20000) req.destroy(); });
    req.on('end', async () => {
      try {
        const d = JSON.parse(body);
        if (!pwOk(d.pw)) return send(res, 401, 'Неверный код');
        if (!validName(d.name)) return send(res, 400, 'Некорректное имя');
        const room = roomOf(d.room || 'general');
        const raw = safeText(d.text, 12000);
        if (!raw) return send(res, 400, 'Пустое сообщение');
        const text = encIfPlain(raw);
        let mentions = [];
        if (Array.isArray(d.mentions)) mentions = d.mentions.filter(n => typeof n === 'string' && n && [...knownNames()].some(k => norm(k) === norm(n))).slice(0, 8);
        else mentions = findMentions(text);
        const msg = { id: nextId(), room, name: d.name.trim(), text, ts: Date.now(), token: crypto.randomBytes(16).toString('hex'), edited: false };
        if (dbMode === 'db') {
          try { await dbInsertMessage(msg); }
          catch (e) { dbDown(e); }
        }
        if (dbMode === 'file') {
          messages.push(msg);
          if (messages.length > MAX_MESSAGES * Math.max(1, rooms.size)) messages = messages.slice(-(MAX_MESSAGES * Math.max(1, rooms.size)));
          saveHistory();
        }
        broadcast('message', { id: msg.id, name: msg.name, text: msg.text, ts: msg.ts, edited: false, room });
        pushToAll(msg, mentions.filter(n => norm(n) !== norm(msg.name))).catch(() => { });
        mirMsg(msg);
        send(res, 200, JSON.stringify({ id: msg.id, token: msg.token }), 'application/json; charset=utf-8');
      } catch (e) { send(res, 400, 'Некорректный запрос'); }
    });
    return;
  }

  if (p === '/edit' && req.method === 'POST') {
    let body = '';
    req.on('data', c => { body += c; if (body.length > 20000) req.destroy(); });
    req.on('end', async () => {
      try {
        const d = JSON.parse(body);
        if (!pwOk(d.pw)) return send(res, 401, 'Неверный код');
        if (!d.token) return send(res, 404, 'Сообщение не найдено или не ваше');
        let row = null;
        let dbEdited = true;
        if (dbMode === 'db') {
          try { row = await dbGetMessage(d.id, d.token); } catch (e) { dbDown(e); row = null; }
        }
        if (row) {
          try { await dbEditMessage(d.id, d.token, encIfPlain(safeText(d.text, 12000))); }
          catch (e) { dbDown(e); dbEdited = false; }
        }
        const text = encIfPlain(safeText(d.text, 12000));
        if (!text) return send(res, 400, 'Пустое сообщение');
        if (!dbEdited) return send(res, 503, 'База недоступна — изменение не сохранено, попробуйте позже');
        if (!row) {
          const msg = messages.find(m => m.id === d.id);
          if (!msg || msg.token !== d.token) return send(res, 404, 'Сообщение не найдено или не ваше');
          msg.text = text;
          msg.edited = true;
          saveHistory();
          mirMsgEdit(d.id, text);
          broadcast('edit', { id: d.id, text, edited: true, room: msg.room || 'general' });
        } else {
          broadcast('edit', { id: d.id, text, edited: true, room: row.room || 'general' });
          mirMsgEdit(d.id, text);
        }
        send(res, 200, 'ok');
      } catch (e) { send(res, 400, 'Некорректный запрос'); }
    });
    return;
  }

  if (p === '/delete' && req.method === 'POST') {
    let body = '';
    req.on('data', c => { body += c; if (body.length > 10000) req.destroy(); });
    req.on('end', async () => {
      try {
        const d = JSON.parse(body);
        if (!pwOk(d.pw)) return send(res, 401, 'Неверный код');
        if (!d.token) return send(res, 404, 'Сообщение не найдено или не ваше');
        let row = null;
        if (dbMode === 'db') {
          try { row = await dbGetMessage(d.id, d.token); } catch (e) { dbDown(e); row = null; }
        }
        if (row) {
          try { await dbDeleteMessage(d.id, d.token); } catch (e) { dbDown(e); return send(res, 503, 'База недоступна — удаление не выполнено, попробуйте позже'); }
          mirMsgDel(d.id);
          broadcast('delete', { id: d.id, room: row.room || 'general' });
          return send(res, 200, 'ok');
        }
        if (!row) {
          const i = messages.findIndex(m => m.id === d.id);
          if (i < 0 || messages[i].token !== d.token) return send(res, 404, 'Сообщение не найдено или не ваше');
          const room = messages[i].room || 'general';
          messages.splice(i, 1);
          saveHistory();
          mirMsgDel(d.id);
          broadcast('delete', { id: d.id, room });
        }
        send(res, 200, 'ok');
      } catch (e) { send(res, 400, 'Некорректный запрос'); }
    });
    return;
  }

  if (p === '/events' && req.method === 'GET') {
    if (!pwOk(pw)) return send(res, 401, 'Неверный код');
    const name = (url.searchParams.get('name') || 'гость').slice(0, 24);
    const room = roomOf(url.searchParams.get('room') || '');
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-store',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write('retry: 3000\n\n');
    const cid = crypto.randomBytes(8).toString('hex');
    clients.set(res, { name, room, cid, lastPing: Date.now(), pinged: false });
    res.write('event: hello\ndata: ' + JSON.stringify({ cid }) + '\n\n');
    broadcast('online', onlineList());
    const ping = setInterval(() => {
      try { res.write(': ping\n\n'); } catch (e) { }
    }, 25000);
    req.on('close', () => {
      clearInterval(ping);
      clients.delete(res);
      broadcast('online', onlineList());
    });
    return;
  }

  // heartbeat: клиент подтверждает жизнь, чтобы мёртвые сессии не висели в онлайне
  if (p === '/ping' && req.method === 'GET') {
    if (!pwOk(pw)) return send(res, 401, 'Неверный код');
    const cid = (url.searchParams.get('cid') || '').slice(0, 32);
    let found = false;
    for (const [res2, meta] of clients) {
      if (meta && meta.cid === cid) {
        const was = meta.pinged;
        meta.lastPing = Date.now(); meta.pinged = true; found = true;
        if (!was) broadcast('online', onlineList());
        break;
      }
    }
    return send(res, found ? 200 : 404, found ? 'ok' : 'нет такой сессии');
  }

  send(res, 404, 'Не найдено');
});

function lanAddresses() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const ni of list || []) {
      if (ni.family === 'IPv4' && !ni.internal) out.push(ni.address);
    }
  }
  return out;
}
dbCheck().catch(() => { }).then(() => {
  if (MIRROR_URL) {
    mirLog('зеркало включено: ' + MIRROR_URL);
    mirrorRestore().catch(() => { }).then(() => mirrorSyncAll()).catch(() => { });
    if (MIRROR_SYNC_MS > 0) setInterval(() => { mirrorSyncAll().catch(() => { }); }, MIRROR_SYNC_MS);
  }
});

server.listen(PORT, () => {
  console.log('──────────────────────────────────────');
  console.log('  Мини-мессенджер запущен!');
  console.log('  Код входа: ' + PASSWORD + '  (смените его в начале файла)');
  console.log('  Комнаты: ' + [...rooms.entries()].map(([s, t]) => s + (t && t !== s ? ' (' + t + ')' : '')).join(', '));
  console.log('  Откройте сами:  http://localhost:' + PORT);
  const addrs = lanAddresses();
  if (addrs.length) {
    console.log('  Ссылка для друзей (в одной Wi-Fi-сети с вами):');
    for (const a of addrs) {
      console.log('    http://' + a + ':' + PORT + '/qr  ← QR-код для подключения со смартфона');
    }
  } else {
    console.log('  Локальный адрес определить не удалось —');
    console.log('  друзья могут открыть http://<ваш-IP>:' + PORT + '/qr вручную.');
  }
  console.log('──────────────────────────────────────');
});

if (typeof module !== 'undefined') module.exports = { encryptWebPush, vapidAuth, VAPID, _subs: () => subs, _addSub: s => { subs.push(s); saveSubs(); }, _clearSubs: () => { subs = []; saveSubs(); }, _findMentions: t => findMentions(t), _knownNames: () => [...knownNames()], _nameLogin: nameLogin, _encHelpers: ENC_HELPERS, _messages: () => messages, _nameRegistry: () => nameRegistry, _dbMode: () => dbMode, _rooms: () => [...rooms.entries()] };
