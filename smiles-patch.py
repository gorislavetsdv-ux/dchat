#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Вшивает анимированные смайлы QIP (колобки) и кнопку-пикер смайлов в messenger.js.

Обе фазы идемпотентны: смайлы и кнопка добавляются только если их ещё нет.

Запуск (python3, без внешних зависимостей; PIL опционально для сжатия):
  python3 smiles-patch.py                       # найдёт messenger.js рядом
  python3 smiles-patch.py /opt/chat/messenger.js
Опции:
  --zip PATH          локальный smiles4qip.zip (иначе скачается с GitHub)
  --install-vps PATH  пересобрать вшитый messenger.js в установщике install-vps.sh
  --out PATH          куда писать результат (по умолчанию — перезаписать исходник, бэкап *.bak)
"""
import base64, io, json, os, sys, urllib.request

REPO_ZIP = 'https://codeload.github.com/xbeowolf/smiles4qip/zip/refs/heads/master'
REPO_RAW = 'https://raw.githubusercontent.com/gorislavetsdv-ux/dchat/main/'

# (файл gif, коды)
MAPPING = [
 ('ab', [':)', ':-)', '=)']),
 ('ac', [':(', ':-(']),
 ('ad', [';)', ';-)']),
 ('ae', [':P', ':-P', ':p', ':-p']),
 ('ag', [':D', ':-D', ':))', ':-))']),
 ('ai', [':O', ':o', '=-O', ':-O']),
 ('af', ['8)', '8-)', 'B)', 'B-)']),
 ('ak', [":'(", ':((']),
 ('ah', [':-[']),
 ('aa', ['O:)', 'O:-)', '0=)']),
 ('al', [':X', ':-X']),
 ('am', ['>:o', '>:-o']),
 ('ao', [':-/', ':\\', ':-\\']),
 ('an', [':-|']),
 ('be', ['%)']),
 ('aq', [']:->', ']:>', '>:)', '>:-)']),
 ('ax', ['@}->--', '@>->--']),
 ('bb', ['@=']),
 ('ap', ['*JOKINGLY*']),
 ('as', ['*KISSED*']),
 ('aj', [':*', ':-*']),
 ('aw', ['*KISSING*', ':**:']),
 ('au', ['*TIRED*']),
 ('bn', ['*DONT_KNOW*', '*UNKNOWN*']),
 ('bp', ['*YAHOO*', '*YAHOO!*']),
 ('bm', ['*CRAZY*']),
 ('bj', ['*ROFL*', '*LOL*']),
 ('bg', ['*WASSUP*', '*SUP*']),
 ('bc', ['*HELP*']),
 ('bh', ['*SORRY*']),
 ('bi', ['*BRAVO*']),
 ('bk', ['*PARDON*']),
 ('bf', ['*OK*']),
 ('bl', ['*NO*']),
 ('az', ['*DRINK*']),
 ('bo', ['*DANCE*']),
 ('bd', ['\\m/']),
 ('bq', ['*хакер*']),
 ('br', ['*да*']),
 ('bu', ['*мда*']),
 ('bw', ['*думаю*']),
 ('bx', ['*пока*']),
 ('bt', ['*привет*']),
 ('ca', ['*забей*']),
]

def get_zip(path):
    if path and os.path.isfile(path):
        return open(path, 'rb').read()
    print('Скачиваю набор колобков с GitHub (~2 МБ)...')
    return urllib.request.urlopen(REPO_ZIP, timeout=60).read()

def load_gifs(zipdata):
    import zipfile
    zf = zipfile.ZipFile(io.BytesIO(zipdata))
    out = {}
    for fname, _codes in MAPPING:
        hits = [n for n in zf.namelist() if n.endswith('/' + fname + '.gif')]
        if not hits:
            print('НЕТ В АРХИВЕ: ' + fname + '.gif'); sys.exit(1)
        out[fname] = zf.read(hits[0])
    return out

def shrink(data):
    try:
        from PIL import Image
    except ImportError:
        return data
    try:
        img = Image.open(io.BytesIO(data))
        frames, durs = [], []
        while True:
            frames.append(img.convert('RGBA').copy())
            durs.append(img.info.get('duration', 100))
            img.seek(img.tell() + 1)
    except (EOFError, Exception):
        pass
    try:
        n = len(frames)
    except NameError:
        return data
    if n <= 3:
        return data
    step = max(1, (n + 5) // 6)
    keep = list(range(0, n, step))
    if keep[-1] != n - 1:
        keep.append(n - 1)
    per = max(80, sum(durs) // len(keep))
    seq = []
    for i in keep:
        f = frames[i].copy()
        f.info['duration'] = per
        seq.append(f)
    buf = io.BytesIO()
    seq[0].save(buf, format='GIF', save_all=True, append_images=seq[1:], loop=0, duration=per, disposal=2)
    return buf.getvalue() if len(buf.getvalue()) < len(data) else data

def code_js(c):
    # блок вставляется в template literal страницы: бэкслэши/обратные кавычки/доллар-скобку удваиваем
    s = json.dumps(c, ensure_ascii=False)
    return s.replace('\\', '\\\\').replace('`', '\\`').replace('${', '\\${')

def build_block(gifs):
    js = "// смайлы QIP (колобки, набор «QIP Russian Edition»), вшиты как data URI\nconst SMILE_LIST = [\n"
    for fname, codes in MAPPING:
        data = gifs[fname]
        if len(data) > 6000:
            data = shrink(data)
        b64 = base64.b64encode(data).decode()
        js += "['" + b64 + "',[" + ','.join(code_js(c) for c in codes) + "]],\n"
    js += "];\n"
    js += """const SMILE_MAP = {}, SMILE_BY_FIRST = {};
for (const [b64, codes] of SMILE_LIST) {
  const uri = 'data:image/gif;base64,' + b64;
  for (const c of codes) {
    SMILE_MAP[c] = uri;
    (SMILE_BY_FIRST[c[0]] = SMILE_BY_FIRST[c[0]] || []).push(c);
  }
}
for (const k in SMILE_BY_FIRST) SMILE_BY_FIRST[k].sort((a, b) => b.length - a.length);
// вставляет текст, заменяя коды смайлов на картинки; код не срабатывает после буквы/цифры (10:30 не портим)
function appendSmiles(parent, text) {
  if (!text) return;
  const frag = document.createDocumentFragment();
  let last = 0, i = 0;
  while (i < text.length) {
    const list = SMILE_BY_FIRST[text[i]];
    let matched = false;
    if (list) {
      for (const c of list) {
        if (text.startsWith(c, i) && (i === 0 || !/[0-9a-zа-яё]/i.test(text[i - 1]))) {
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
"""
    return js


# --- фаза 2: кнопка-пикер рядом с полем ввода ---
PICKER_HTML_OLD = (
  "<footer>\n"
  "  <input id=\"input\" placeholder=\"Сообщение…\" maxlength=\"2000\" autocomplete=\"off\">\n"
  "  <button id=\"send\">➤</button>\n"
  "</footer>")
PICKER_HTML_NEW = (
  "<div id=\"smilepanel\" class=\"smilepanel\"></div>\n"
  "<footer>\n"
  "  <input id=\"input\" placeholder=\"Сообщение…\" maxlength=\"2000\" autocomplete=\"off\">\n"
  "  <button id=\"smiley\" title=\"Смайлы\" type=\"button\">😀</button>\n"
  "  <button id=\"send\">➤</button>\n"
  "</footer>")
PICKER_CSS_OLD = "  footer { display:flex; gap:8px; padding:12px 16px; background:var(--panel); border-top:1px solid var(--line); }"
PICKER_CSS_NEW = (
  "  #smiley { background:none; border:none; font-size:20px; cursor:pointer; padding:2px 8px; border-radius:12px; }\n"
  "  #smiley:hover { background:var(--field); }\n"
  "  .smilepanel { display:none; position:fixed; left:16px; right:16px; bottom:64px; max-height:40vh; overflow-y:auto; background:var(--panel); border:1px solid var(--line); border-radius:12px; padding:8px; grid-template-columns:repeat(auto-fill,minmax(44px,1fr)); gap:2px; z-index:5; box-shadow:0 8px 24px rgba(0,0,0,.35); }\n"
  "  .smilepanel button { background:none; border:none; padding:4px; cursor:pointer; border-radius:8px; }\n"
  "  .smilepanel button:hover { background:var(--field); }\n"
  "  .smilepanel img { width:28px; height:28px; display:block; }\n"
  + PICKER_CSS_OLD)
PICKER_JS = """// пикер смайлов: кнопка 😀 открывает панель, клик вставляет код в позицию курсора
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
"""
def apply_picker(src):
    if 'smilepanel' in src:
        print('Пикер уже вшит — пропускаю фазу 2.')
        return src
    if src.count(PICKER_HTML_OLD) != 1:
        print('ОШИБКА: не нашёл <footer> с полем ввода — пикер не добавлен.'); sys.exit(1)
    src = src.replace(PICKER_HTML_OLD, PICKER_HTML_NEW)
    if src.count(PICKER_CSS_OLD) != 1:
        print('ОШИБКА: не нашёл CSS footer — пикер не добавлен.'); sys.exit(1)
    src = src.replace(PICKER_CSS_OLD, PICKER_CSS_NEW)
    if src.count(ANCHOR) != 1:
        print('ОШИБКА: не нашёл renderBody — пикер не добавлен.'); sys.exit(1)
    src = src.replace(ANCHOR, PICKER_JS + "\n" + ANCHOR)
    return src


REPL = [
 ("    if (m.index > last) el.appendChild(document.createTextNode(text.slice(last, m.index)));",
  "    if (m.index > last) appendSmiles(el, text.slice(last, m.index));"),
 ("    } else el.appendChild(document.createTextNode(m[0]));",
  "    } else appendSmiles(el, m[0]);"),
 ("  if (!hit) { el.textContent = text || ''; return; }\n  if (last < text.length) el.appendChild(document.createTextNode(text.slice(last)));",
  "  if (!hit) { appendSmiles(el, text || ''); return; }\n  if (last < text.length) appendSmiles(el, text.slice(last));"),
 (".mention {", ".smile { height: 1.3em; vertical-align: -0.25em; }\n.mention {"),
]
ANCHOR = "function renderBody(el, text) {"

def patch(src, block):
    if 'SMILE_LIST' in src:
        print('Смайлы уже вшиты — пропускаю патч кода.')
        return src
    if src.count(ANCHOR) != 1:
        print('ОШИБКА: не нашёл якорь ' + ANCHOR.strip() + ' — файл не тот или уже правился.'); sys.exit(1)
    src = src.replace(ANCHOR, block + "\n" + ANCHOR)
    for old, new in REPL:
        if src.count(old) != 1:
            print('ОШИБКА: не нашёл фрагмент для замены: ' + old.strip()[:60]); sys.exit(1)
        src = src.replace(old, new)
    return src

def rebuild_installer(path, messenger_src):
    lines = open(path, encoding='utf-8').read().split('\n')
    try:
        a = next(i for i, l in enumerate(lines) if l.strip() == '# BEGIN_MESSENGER')
        b = next(i for i, l in enumerate(lines) if l.strip() == '# END_MESSENGER')
    except StopIteration:
        print('В ' + path + ' нет блока # BEGIN_MESSENGER — пропускаю пересборку.')
        return
    b64 = base64.encodebytes(messenger_src.encode()).decode().rstrip('\n')
    lines[a + 1:b] = [b64]
    open(path, 'w', encoding='utf-8').write('\n'.join(lines))
    print('Установщик пересобран: ' + path)

def main():
    args = sys.argv[1:]
    zip_path = None
    out_path = None
    inst = None
    rest = []
    i = 0
    while i < len(args):
        a = args[i]
        if a == '--zip': zip_path = args[i + 1]; i += 2
        elif a == '--out': out_path = args[i + 1]; i += 2
        elif a == '--install-vps': inst = args[i + 1]; i += 2
        elif a in ('-h', '--help'): print(__doc__); return
        else: rest.append(a); i += 1
    # где messenger.js
    mp = rest[0] if rest else None
    if not mp:
        for cand in ['messenger.js', '/opt/chat/messenger.js', os.path.expanduser('~/messenger.js')]:
            if os.path.isfile(cand):
                mp = cand
                break
    if not mp or not os.path.isfile(mp):
        print('ОШИБКА: не нашёл messenger.js. Укажи путь явно: python3 smiles-patch.py /путь/к/messenger.js'); sys.exit(1)
    print('Файл: ' + mp)
    src = open(mp, encoding='utf-8').read()
    gifs = load_gifs(get_zip(zip_path))
    block = build_block(gifs)
    new = patch(src, block)
    new = apply_picker(new)
    dst = out_path or mp
    if dst == mp:
        try: os.replace(mp, mp + '.bak')
        except OSError: pass
    open(dst, 'w', encoding='utf-8').write(new)
    print('Готово: ' + dst + ' (' + str(len(new)) + ' байт; было ' + str(len(src)) + ')')
    print('Бэкап: ' + (mp + '.bak' if dst == mp else '(исходник не менялся)'))
    # пересборка установщика: сам или рядом
    cands = [inst] if inst else [os.path.join(os.path.dirname(dst) or '.', 'install-vps.sh'), os.path.join(os.path.dirname(dst) or '.', 'install-vps (28).sh')]
    for c in cands:
        if c and os.path.isfile(c):
            rebuild_installer(c, new)
            break
    if os.system('node --check "' + dst + '" > /dev/null 2>&1') == 0:
        print('Синтаксис node: OK')
    else:
        print('node не найден или проверка не удалась — проверь файл руками (node --check).')

if __name__ == '__main__':
    main()
