#!/usr/bin/env python3
# Патчер сборки (38): «воскрешение» удалённых комнат.
# Работает от install-vps.sh со сборкой (35), (36) или (37) — обязательные замены в нём только про комнаты,
# а смайлы/онлайн (36–37) применяются, если их ещё нет. Запуск: python3 fix38.py install-vps.sh
# Ожидаемый результат: messenger.js md5 = 8240b40903af2925d732d723b3321e7f (443820 байт)
#                      install-vps.sh md5 = 7ad4dc2bd30b879a5ae465e01c93e159
import base64, hashlib, sys

p = sys.argv[1] if len(sys.argv) > 1 else 'install-vps.sh'
src = open(p, encoding='utf-8').read()
BEG, END = '# BEGIN_MESSENGER\n', '# END_MESSENGER\n'
beg = src.find(BEG); end = src.find(END)
assert beg != -1 and end != -1 and beg < end, 'маркеры не найдены'
ms = base64.b64decode(''.join(src[beg + len(BEG):end].split()))
s = ms.decode('utf-8')

def rep(old, new, required=True):
    global s
    n = s.count(old)
    if n == 0:
        if required:
            print('ОШИБКА: не найден обязательный фрагмент: %r' % old[:70]); sys.exit(1)
        return
    assert n == 1, 'ожидалось 1 вхождение, найдено %d: %r' % (n, old[:70])
    s = s.replace(old, new)

# 1) смайлы: код срабатывает и после букв (сборка 37; если уже применена — пропустится)
rep("код не срабатывает после буквы/цифры (10:30 не портим)",
    "код не срабатывает после цифры (время «10:30» не портим)", required=False)
rep("if (text.startsWith(c, i) && (i === 0 || !/[0-9a-zа-яё]/i.test(text[i - 1]))) {",
    "if (text.startsWith(c, i) && (i === 0 || !/[0-9]/.test(text[i - 1]))) {", required=False)

# 2) онлайн: один ник — один человек (сборка 37; пропустится, если уже есть)
rep("""function onlineList() {
  const now = Date.now();
  // в онлайне показываем только тех, кто подтверждает жизнь пингом (свежий пинг в пределах 2 минут)
  return [...clients.values()].filter(c => c.pinged && now - c.lastPing < 120000).map(c => c.name);
}""",
"""function onlineList() {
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
}""", required=False)

# 3) /ping: после первого пинга сразу рассылать список онлайна (сборка 37; пропустится, если есть)
rep("""    for (const [res2, meta] of clients) {
      if (meta && meta.cid === cid) { meta.lastPing = Date.now(); meta.pinged = true; found = true; break; }
    }""",
"""    for (const [res2, meta] of clients) {
      if (meta && meta.cid === cid) {
        const was = meta.pinged;
        meta.lastPing = Date.now(); meta.pinged = true; found = true;
        if (!was) broadcast('online', onlineList());
        break;
      }
    }""", required=False)

# 4) надгробия удалённых комнат — после блока чтения rooms.json
rep("""const ROOMS_FILE = path.join(__dirname, 'rooms.json');
try {
  const j = JSON.parse(fs.readFileSync(ROOMS_FILE, 'utf8'));
  if (j && typeof j === 'object' && !Array.isArray(j)) for (const [k, v] of Object.entries(j)) if (slugOk(k)) rooms.set(k, String(v || k).slice(0, 40));
} catch (e) { }""",
"""const ROOMS_FILE = path.join(__dirname, 'rooms.json');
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
}""")

# 5) dbCheck: таблица не должна воскрешать удалённые; лишнее — вычистить на месте
rep("""    const roomsRows = await rfetch('GET', '/dchat_rooms?select=slug,title');
    if (!Array.isArray(roomsRows)) throw new Error('неожиданный ответ PostgREST');
    for (const r of roomsRows) if (slugOk(r.slug)) rooms.set(r.slug, String(r.title || r.slug).slice(0, 40));
    dbMode = 'db';""",
"""    const roomsRows = await rfetch('GET', '/dchat_rooms?select=slug,title');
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
    dbMode = 'db';""")

# 6) mirrorRestore: не восстанавливать удалённые комнаты и их сообщения из облака
rep("""    const rows = await mirGetAll('dchat_messages', 'id,room,name,text,ts,token,edited');
    if (!rows.length) return;
    const nm = await mirGetAll('dchat_names', 'name_norm,token,phash');
    const rm = await mirGetAll('dchat_rooms', 'slug,title');
    if (dbMode === 'db') {""",
"""    const rowsAll = await mirGetAll('dchat_messages', 'id,room,name,text,ts,token,edited');
    const authR = roomsAuthoritative();
    const rows = rowsAll.filter(r => {
      const rr = r.room || 'general';
      return !roomDel.has(rr) && (!authR || authR.has(rr));
    });
    if (!rows.length) return;
    const nm = await mirGetAll('dchat_names', 'name_norm,token,phash');
    const rm = await mirGetAll('dchat_rooms', 'slug,title');
    if (dbMode === 'db') {""")
rep("""    for (const r of rm) {
      if (slugOk(r.slug)) rooms.set(r.slug, String(r.title || r.slug).slice(0, 40));
    }""",
"""    for (const r of rm) {
      const slug = r.slug;
      if (!slugOk(slug) || roomDel.has(slug) || (authR && !authR.has(slug))) continue;
      rooms.set(slug, String(r.title || slug).slice(0, 40));
    }""")

# 7) syncAll: повторные DELETE удалённых комнат в облаке и БД
rep("await mirUpsert('dchat_rooms', [...rooms.entries()].map(r => ({ slug: r[0], title: r[1] })));",
"""for (const slug of roomDel) {
      try { await mirDelete('dchat_messages', '?room=eq.' + encodeURIComponent(slug)); } catch (e) { }
      try { await mirDelete('dchat_rooms', '?slug=eq.' + encodeURIComponent(slug)); } catch (e) { }
      if (dbMode === 'db') await purgeRoomRefs(slug);
    }
    await mirUpsert('dchat_rooms', [...rooms.entries()].map(r => ({ slug: r[0], title: r[1] })));""")

# 8) удаление: помечать надгробием (оба места)
rep("""        if (!rooms.has(slug)) return send(res, 404, 'Нет такой комнаты');
        rooms.delete(slug);
        if (dbMode === 'db') {""",
"""        if (!rooms.has(slug)) return send(res, 404, 'Нет такой комнаты');
        rooms.delete(slug);
        markRoomDeleted(slug);
        if (dbMode === 'db') {""")
rep("""    messages = messages.filter(m => (m.room || 'general') !== slug);
    if (before !== messages.length) saveHistory();
  }
  rooms.delete(slug);
  saveRoomsFile();""",
"""    messages = messages.filter(m => (m.room || 'general') !== slug);
    if (before !== messages.length) saveHistory();
  }
  rooms.delete(slug);
  markRoomDeleted(slug);
  saveRoomsFile();""")

# 9) создание комнаты с тем же slug снимает надгробие (оба места)
rep("""          const slug = slugFromTitle(title);
          rooms.set(slug, title);
          if (dbMode === 'db') { try { await rfetch('POST', '/dchat_rooms', [{ slug: slug, title""",
"""          const slug = slugFromTitle(title);
          rooms.set(slug, title);
          roomAlive(slug);
          if (dbMode === 'db') { try { await rfetch('POST', '/dchat_rooms', [{ slug: slug, title""")
rep("""        const slug = slugFromTitle(title);
        rooms.set(slug, title);
        if (dbMode === 'db') { try { await rfetch('POST', '/dchat_rooms', [{ slug, title""",
"""        const slug = slugFromTitle(title);
        rooms.set(slug, title);
        roomAlive(slug);
        if (dbMode === 'db') { try { await rfetch('POST', '/dchat_rooms', [{ slug, title""")

# 10) клиент: по roomDeleted сразу убирать комнату из списка
rep("""  es.addEventListener('roomDeleted', (e) => {
    const d = JSON.parse(e.data);
    if (d.room && d.room === room) switchRoom('general');
  });""",
"""  es.addEventListener('roomDeleted', (e) => {
    const d = JSON.parse(e.data);
    roomList = roomList.filter(x => x.slug !== d.room);
    paintRoomMenu();
    if (d.room && d.room === room) switchRoom('general');
  });""")

data = s.encode('utf-8')
b64 = base64.b64encode(data).decode()
lines = '\n'.join(b64[i:i + 76] for i in range(0, len(b64), 76))
out = src[:beg + len(BEG)] + lines + '\n' + src[end:]
open(p, 'w', encoding='utf-8').write(out)
print('OK: messenger.js md5 =', hashlib.md5(data).hexdigest(), '(%d байт)' % len(data))
print('OK: install-vps.sh md5 =', hashlib.md5(out.encode()).hexdigest())
