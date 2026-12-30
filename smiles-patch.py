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



# --- фаза 3: иконки (колобок-пузырь) + favicon ---
ICONS_192_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAMAAAADACAYAAABS3GwHAAAioElEQVR4nO2debwcZZnvv+9bVb33WXPCkrCGRAKEXQSUxeVy2cR7BXUUAR3FERxBcRmdQUH06sC4cGEUXLgjGrioeC+DyiDqDAzIHtaQACFAIIQlOWvvXVXvO3+8Ved0kpMEYnKquru+n0+frbtPv139/N73ed7leUTvrN01CQldioy6AQkJUZIIIKGrSQSQ0NUkAkjoahIBJHQ1iQASuppEAAldTSKAhK4mEUBCV5MIIKGrSQSQ0NUkAkjoahIBJHQ1iQASuppEAAldTSKAhK4mEUBCV5MIIKGrSQSQ0NUkAkjoahIBJHQ1iQASuppEAAldTSKAhK4mEUBCV5MIIKGrsaNuQCcigi9CmJ+FmLpPbSERpWx5rNbrP0cnSSy3OYkAtgFCGMMVAjTgeeD70GhqlAKlNChAgO2Izfwj8Nypx0pLIASkU2BJgWNPvYbWoNTMvL9OJhHAVtBq8L4yht5oapQPQkJ/r6QnK5k/1yabFew/z6GnR2IDh+6TwrIxVtyKBix4YoXLyIQCDQ8+2aTegKdfcKnUNOtGFb6nERJSjiCTFliWebpSyQixNYgkO/TrQwiwpHFHmi5U6wrtQzYr2H2Ozd67Oxw432H/BQ4L5znM7rfo7xGQEmALE21pwNcbG38rVstjg9FgYkwxUVY8+ZzLIytcHn7a5cnnXFa+4DFeMsNANiNIp8RkG5PR4fWRCGALWBIQUG9oqjWNbQt2GrI4YlGKow9N85b90uy7h022TxpDVxjD9TT4xhBb/X6xGQ8I1u/FpTCvLe3gl5QAC/DBqyhWvODxwLImdz/c4I4lDVa97FGradJpQS4jkNKMUMnIsGkSAUxD2Nt7PpSrGqU083e1OfawDO85Nsvh+6UYGLLAEdDU0NQozxh6GPSGt22B1lN+v9ZT7SMdiEJDdcTnsWdcbv7PGrfdXWfpCpdGU1PMS1JOMipsikQALYSGVW9qKhVNsSA55tA0Hzoxz8lHZSjOskwPX1co1xiV3MbG/nrRgFZTorMcjCAcgVdS3PFQg+t/V+WWO2u8stYnnRbkcyIJnjcgEQAbGH5Zs8cuNn91Qo4PHp9j0cKU6ekrCt/FuCQRGPyWCEcHrTGBcc409KVVLjf+qcZ1v6vywNIG6ZSgkBPJiBDQ1QIQGGMJe/zd5ticfWqBs0/NM3uuDXWNrmnT08v4Gf2m0ATGrcFKC8gLmuOKG26tcuV1JR5c1pwUQrfHCF0rAMsyPv7EhGK3nW3OPi0w/Dk2VDReQyOlMfx2RmsTCNsWUJS4JcX/bRFCLivIpgW+v/nJqU6l6wQQui9jJUUxJ7ngzCLnfKDA0M7G8P2mbqve/vWiAeUH7lEghBturXLJ1eM884JHb4/ECmaNuomuEoBtQa2hqTfglGOzfPO8XhbumzI9flNjdaDhb8h6QuiRrHvF51s/nuBHN5ZpNDU9RYHvdc9o0BUCEMK4MiNjij12trnsc32cdmIOfPCrndnjb4lJIaRMjPDgkgYXXDrKnUsa9PZ2z2jQ8QKwLLNyW6tpTj8px6Wf62PHnW3UuPl0293H/0sJp0WtgsBvai69psQ/XjNB09MU8gLPi7qF25eOFoBjw1hJ05sXfOcL/Zz1/gLUNH5DB3toXm+337GXaBKlzD4m0Se59946Z391hKUrXQb7ZUeLoCMFIADLhuERxVsWpfnRJQPsvyiFP6qQUgTujjIrSZPGLTb4Dzq4BfsRhGz5e4eizcyY3SMYHVWc941RFv+uQl+vRLDlrdztSMcJIFyVHR1R/M37C3zny/3kcwKvpLFtDdrHrGalwcqCVQDhgJ1naheaAFUH1QC/Bn4VVA20Zx4jgi2YHSoGP4wNMvD9n5a44NtjOClB2um8uKCjBCClGcqrNc33Pt/Hp84qQgP8psKSPsgUOAPgzAK7B6TD1KG4DS+DmPq79o0A3FForgWvbP4uptvX3BmEq8qyT/Kn22uc+ffDDE8oClmB50fdum1HxwjAktBwoV7XXHPxAGd9uIA/rJF4CGlBZi6kdwSZMU+YdH9ez9sPXSBpxOCNQ+15813YdLJr5HlgD0oeXtLgpE+tZe2YorfQOSLoCAFYlun1B3okP//WIO84Kos3rrCFB6lByO1pXB3tY3azwesPgFsJ3CNhGQE1XjZC0H7gFrX9pZwWzwO7KHj2BY+zvjTMXY82mNUncTsgOG57AVgWVOuavrzklh8McdAhabxhH9vSxvAzc8wDQ99/mxAKwTbxQeXJYDRw6FQR+L6ZKh0fV7z7nLXc2SEiaOtZcEuanr8vL7nlqiEOOjCNt87HthTk50NmV2P429T4mfpf2gUrA8X9wO4NguTOXFGzLPDLmt685DdXDXHUAWnWjSmzx6iNaVsBSGkWuPoKgfEfkMYbU9iOhvwCSM8B3WRyGnO7IAL3xw5E0NPxIlB1I4KbrxribQekGS/rthZBWwpACDPbU6lpfvSVAQ46JI07qrAtD7J7bmD8270164vAym2HESc+SAv8uqavR7L40kGGeiXlmtlH1Y60ZbMFUKtrfvq1Ad59QhZvncKxfXAGzWzPjBl/S4u0b2KA3LwZfN1osCzwK5rddrH53Q+GGOyRNN31cxq1C20nAMeG0THFJZ/s5cwzCnhjGtvGzMLk9iC6IFQY98cZNNOtOjg+1qFYFnglzUGHpLn+m4PUm+a6t9s7bisBODasG1WccXKeL57Tg7tOYdmB4aWGwCpG735oBemdOnqRLMS2wR1WHHNMlis+38fouJrMU9QutI0ALAmlqmbfeQ5XXNgPTY0tQlMXpueN3OAE4INdiIcYZwDHBm9ccc5HipxxUp7hMYXTRunW2kIAYQY2WwquvWSAvn6JajK1qc3KBjMwQU7ByJFmAS5yQc4MljCzQ1dc2M9+8xxKlfYJituimZaE8ZLi25/p5ZDDMngTLduZtQKZN/t8iMtOLQ1WuLmu8xHCzDv09Ut+eskAjm0O28ehK9oSsf+EbAtGJzSnHJ3lk2cUzVz/ekOsDnZyxuVyB6K0sjET5fbFssCb0BxyeIYLP9bD+ER7xAOxFoAQ0PRgsFdy+d/1o/1NNTguxt9KHNu0fbEs8McUF3ysyFEHp5loA1co1s2zJJRKim9+qpc9Fjio4PzuxnSfscURIQAFTkrwz1/qJx24QnEmtgKwJExUNEcfkuEjp+Xxx5VJEjsdOoY7srQfo6B85rCk2TO0/8FpznlfgfGJeO8Xiq0AlDazC986rxc7bRLATm9KAvzggEos0ObsgKp1/GLYppASVEXx92cXmbeLTa0R36wbsRSAbcHYhOKjp+Q58q0Z/NKmfMnA2PyKMbjYvB0B7gTxEeXMMjkrtIPN18/ppVpTsY0FYtks14e+ouSzHy6i63oLvYc0Z3fd8ZgcSglWpt2R4BRZ1O2JBmmBKilOPT7HofukKNc2Fb9FS+yaZFswUVJ88Pgc8/dJoV7XhRPmrG7kxqaNCL1xMyoRY+d3OyMwYVCqKLng9CKNho7lZrnYCWCy9z+9iG5sqfeHycPp7gi4wzHYg6OhvjriNsSDcBR4b4xHgVg1Z+t6/xAB1WenUpfMuAEqECmorwncn6iFGD3hKJBuGQXiFgzHRgAC0/sP9LyR3j8kcD38ClRXtiSxmim0MX5vzByST4x/ktZR4LD90lRq8XKFYiMAKaFc0Rx3RIb5C5032PuDMULHZGqoPD2DyauUMXhvAkpLmSzymwCYK6F8SPdIzjwpR6MeLzcoPk0JbOask/OmYslW2VAogjWBCGy2rzukQaQD4388Qvcr3lgSqCpOfVeWHYcsGm581gViIQApoFKD/fdyOObwNGxyy8ProUUE5SfMYpRwpu7bJgTrD8KG5itQXmqMPxbTsPFDCPAbsOOuDie/LUu5Ep91gVg0Q0poNBR/dXyObJ+F7/2lTkQgguZrMPGIcYuQGwhh04aqlCmNutH/nDT8lMkZWl5ubjFPjBWWSYq0dUF23TNPzpFOidgk2o2FAFwfeouS096ZhbraRj5iIALdNImryo9PrRUIpyWlYfBYTDJMrTUybyMz1pQIhJx6jl+F2nNGWM1XY58aUQUhilUIVmgjaqYlQVc1RxycZtFeDpV6PA7RRy6AMLnVm/dJsceeDqqxLS9MmMHNMYlty08Yw62uNL+H2SOEbR5jpRAZm4eWjLJyZRlZsFFKmdmlxstTz689B/ixzwSnFMgcjI7Bn+/VRgxOsEcvAnwf7ILkhLdmaW6zju4vI/LTm0KA52lOOSaLTAu8mkZu8wXUMJMzpgf3y2axSjogsyBslJVHZmwuunycH//yZbJZh0vP7+e045uoiQZSBAmvhNVi+PE3/qVPaT52icdzL8PbDxb86Cs2PbkgZJnhHlgIwNOccnSGb/+8FIut0pFr0FeQzUiOOjAF7vZcKGn14R3zXXvgjeM3hpFyFdfdsIIrF7/CQI+DQPOF76zl8cdqiCwo7UyJKMaGD4GbY8H4BHz6Mp/Va2GnQfjDA5qLfuCDE02xCymAumaf+Q6772TRaM68CDdqU6QvLqDagH33tFm4IIWuz9QJoqmqMBob6dhUxh2u/LWkv8fGV5qMA3XP5opfaJMMOuY9fiu+AlmAG29VLF2pGeiBehN2HIRf36547HGNlZv5YhdCgO9Brt/imEPS1BvRzwZFKwAJblNx2L4p0j0SFUHOeaU1IqO5f6li9WuatGMqw3sKClnNA8sVa9eAlYougHyjSAm6Drfdr8hkjO8NwWq7B7+/T4MTzfvRQUOOOiht5h1mvgnrEakAdPDlyAOjuxhaAxLuelTh+VNDstYm581ro7DkSQ2p9qiRpbQ5i//yGlj2nCbT0m6lwXHgnscVXpVIel8pgYbizfum6CnKyAttRCoAL5j+fMu+KWhGMysgg1xWz7xoUq209ooC03uuXK3Bao8RQGvAhhfXasbKZoNh2G6tIWXD6rWaWsmENDP9nmRwWGa3XWwW7GpTb0Rbqjayl5bCpDefO9tizo4WuDO/g0YHk0PVcVj1qia1gUFobTIdPLlKQwSzJltDGAA/tUrjbdBmrU06w9EJeP5lDREIAMzeoFResHAPB9fVke6cikwAQkDT1bxpd4dsr/H/ozAwIcBtQqkS+M7T3D9a0ps5kxxDBIyWjMuzYZulMAFxqYopeRZB8zSAJThggfHPouxYIhWA8jSL5jtgR7s0LgSbTeIU56wGm2JzbZZbeL/bGyEAX7P/fBsZ8WcfmQC0BmkJDt7bAT/aXkDrqZmS6Yg6UNsaNtdmtYX3u70RAmhqFu7hMKtPbuSqzSSRCUBh/NGhfivS7IFag5OCYj7YNzPN/f1Fk4a6DWJgg4b+YhBwbnCX0pBJQTGHOcoQQfMEgA89BUExJyNdEY5EAEKA58Lsfou9drHBjeaUkAgSOOR6YbcdBM0NeiIhTE+5924isoDxjSKCWa037SawN2iz2XYC/T2w+04issDeuL+Q77OYv6tNI6LPH6IcATSkHHOLsmtVwazJXrsI/A0CcY3xlefNFWbvWxtEwWa/DewyJOgrsN7aRphrde6QIFuMZj9QK9KCbFpE2rFEIgApoNHULNzdoThgoSI8IRTms3zbAXK9OXMhzKrp7H44ZG8BzXhs390SUoBqwk47wz57COot7ZYCXBeOWCSxI9gK0YrSgC04eO8UyosuBowuCA6+R92rSmG2DRy2n2DubGgExd5sCeUqvHmhYGhn8GOwcev1ohSIDBx3mKRen5rx0ZjV7f/+FmHWXWLwfqJuQ3RrcBr6e2TkwaUQoFzI98Gn32cxWjJbBOquCRbP+4BlDnxF2MY3iiVBleG04yX7zROMTJj38sownHqsZP9FAj+irRDrEdiAiNAGIguCla/ZP1gDiDq4tCxQFTj9FMmn3ycZKRlX6J/Os1i0SKBr0S7Xv1HCQLi3B678osXcIXh5GP7bmwVfO9esukftzrWuBVgR2kCkB2K8GByICJEATfjauRbvOUrSW4B5ewlUub2MP0RKUFXY702CWy93WPac5ohFAhmcEhUxeU9R20CkAoiVWxEc69UNOPgAAcqMCu1o/CGhCPr74K2HCwgytsfF+CF6G4j8SGTcEMIYDaK9jT9EBgfflGt+jjrojBuJAKahEwy/FSFMsZGEjemwjzoh4Y0RqQCS4TghahuIVABuDGvbJcwsUdtAJALQGqQtWLK8EdlGuIRo0cFWiCXLmnjduBkOzJJ95PNgCZES9QbbaEYAzExLqaJxY1g1JGH7IwAUjE6o7jsSqTWkHcHK1R61CRVJdoKEaBFBtugnVroIK7qtENEeivc04xUd2eHshAgR4Db0ZOG8rtoMFyadWjuqWLXGAyf6DXEJM4eZBIHahOLZ1R7pCD//SEcArTWrX/NBJgLoJkxaFHhtVFGqzlQ+2OmJTgCYWaCHlkeQESshUrQGUoInVrqMTqiNzi7PJJGmRbFswePPNNHNZC2gmzD5WAWPPu2iVZdmhlPBTNAzL/qUx3xkMhPUNcigUMZjK1xkxAeiIh0BUg6sWeez8kUPUkkc0A2YhGhQHVM8+bxLKuIJkEhXgi0J1arinsdccOJTOTBh+6E1kBY89ZzLsy/566Vvj4Jo6wNoEJbg7kcboKP1BRNmBhUEwPctdanVurxCjNKQSQseeKLJ+FofK6KqJQkzhxSgXc3tD9aREa4AT7YnyhfXQZ7KlS95PPakC5nEDepktDaFOcfX+tzzWJNsDD7vyE+EyaBM6h/vb8QiRUrC9kNpICO4f2mTl9f5pGIw4kcuAKUglZLccleN5oSKNG/9poj6Q9oaYtnmYP7/pttruF481n6iF4CGXAaWrnR5bHkTsiIWBZTBGJFSpjZ2LA1qUwTlkJUKzlzEgND9Ka/z+dP9DbLZaNOih0QuAAhSETY0i2+pIuzoE/GHBTOEAzIP1WqQS6cdRBBUvWw2TaV4mTXvJWoB+wpETnLrXXWeecElm46+TRATAfgKcjnJTbfXGF7jISOsyWumZsHqMyVSv/htn6PP8Xh+Deh0tBmVt4TW4Ju0/3zgKx6f+UefFas0Vi+IVLSjQbj6+7PfVhDTVe6IiFgIQGvIpmDVGo/f3F5DRDQ8am0MZaQMl/8fxUnnuSy+VbF6rebin3gIG3N2ISYf3oZ4Plj9cPWvFH9+VHPjvyvefb7HFy71WfWyRhZAR3BdlQKRFSxf3uT2JQ0Kufi4ubEQAIQlPAWLb6lGclDeVyCycM8jmmM+4XLZtT4jJVNqaLAHbrtfc+F3faycqegUF986xPXAGYBf/Vpx2WKfgV7oLZiOdvG/KY7/W49f3qIgO/NtVxpERnD9rTVKZRWrooOxEYCvoJgX3PVIgzvvrSMLM9tLmAUamLeroDcP2axZo/B8c+srwg//VRkR5M2BjigLzYUoZa6dMwt+eZPiM5f7ZNPmvrA6zEAPVBuw6ywx4+dvtQYrBcMveVz3bxXy+XgEvyGxEQCYYwGuD//0s9KM1+UVQWWV2TvDxWfb1OuBSxTc7/umWsyPb1b83WU+ZQ+sYnQzLWGgLjNg5eBfrld8/n/7FLKBmAM3zbZg7Ric+z8lh79V4M9wwl+lQOQlP7mxwnMvemQijO+mI1YC8BX0FgS33l3nzrtnfhSwLPDH4F1vF3z6fZJXR0wlyxDPh8E++Nmtivec53HHvRqZN0bo+6b92/uzVSqYobLB6oUVqzQf+QePL3/fJ5cNhBw0wrGN8R97kODzH7Xwx2fW+LUGmYLhNR5X3VgmX4hX7w8xEwAEJ8X01Cgw00gL/An40icsznlvIIIWn9X3jUuxco3m9As9zv+Wz4oXNFYRrMJUZUlfbZueTmOM3gumMmXOGP66CfjuNYqTz/f44wOagV5zv24x/uFxOHJfwY8vspGA1DObitBv6f1XrYlf7w8gemftHrMmmV6qXNH8+w+HeNuRGfzyzJ4b1Rq0MHPoF17u88ObFEP9xhDDD1AKQMB4yQSbRx8sOe2dgmMOlKT6MHORTVMOdHLmpaVY3SZft+VnKYwgSQMOUIeHlmt+/R+K2+5RvPgq9BRMPbPWntWxYd0YHL6v4Gf/y6YnB6ox870/tsn7c/AHXmXduMKJ4aGnWArAkjBR0Rx3eIabrx6Cup7x9N5agxJgZeGrV/r86P8rinlI2etXYbekqXJSqZrf95sneNtBgiP2Exy6UNLXB6SCB4fPa27iRR2MSGTw3YN6GZY9q7nzUc3djynue0LTaJrV80wqWOQKni6DxbqRCTj6IME1F9n05EHVAyHNIL4PVr/kG98b4yvfH2ewX262en1UxFIAYNyO4VHF9d8c5IPvK+CPzfw+Ia3NlKdVgF/+TvG1H/qMVaCvEAS/YUlVpnrXagNqdXAcmDME8+YIFu4u2HUnwYJdBTamJrFlsb6LJ+H5lzTlJry6VrNyNSx/QfHMi/DCK5pq3Zygy2eDyi8to5EQ5nqVq+bvf/NeyZf+2sJiqjDGTGKqVAqeedblzae/akZTIvFot0hsBSCCmrY7DkoevGEHegoSEUVhZ20MXRbh+ec1F13tc+s9mmwaclnj3rRu6ZVBZRmloelCozk1HWlb5r6hvmneh4CRcVOmNQx0bduMOOlUUPlRrz/jJIT5e8OFibIZfb72SYujDhfosml7FGkHfQVWUXDqueu46Y4afUURiynj6YitACAYBcYUXzijyGVfHcAbjW4RxfeNOwRw4x8UP7lJ8ejTmlQK8hnzd6XX93GFMLdw5V9rQJtFq+kuumOZPUeCMG/Sxv8TjIikgHrT9Pq77ginn2Dx8f8hKfSCH5R6jeKIne+D1Se56TcVTvvCML3F+Kz6TkesBQDmgy5XNX+4aohjjsrgT+jItkwrFRh1AdwK3HSH4pqbFI89Yy5hPmMCUMTGI0Mrm+qVNxUghiIC07tWa2a9ZJcdjOF/+ETJrB2Bigm6oyrxpILAd3hMcdiHXuW1UUXaifbM75aIvwAkVOuaBbs43HP9bDKOQPrRVhbx/aD6egHcCbj9EcXv79bcdp9ieCxM+WJcl8nCdC1XeXPCEC0/hyNA0zW9vdZQyMERiwQnHy15xyGSWTsBVVPJPuoieJ4Pdp/krz+3jn/5TYXBvngGvq3EXgAQukKaT70/zz9/YwBvTMdiP8mkEHLm95df0jz6jOY/lmgefkqzao2mUpuKAcKp3HRq4/8lML58aPRhDJB2YO4Ogn33FLzjUMGBCwTzdxdmZqkWD8MH8D2wBiTX/6LMGV8dMX5/jF2fkLYQABjjGRnXXPeNAT70gQLeiFpvlTYqwoUqMHteSAEC/Ao8t1rz0lpY/qLm+dWaF18zm/xWvKgnRRGiFOw5R5BOQ19esGA3wYK5sPNswfy5gmwfwV4RU8tYqXgYPgQdQV6w7CmXoz7yKk3fdFpxm/OfjrYRgBDBpi8Jd167A/u8yTELZDEYCULC3huC3j6FKURrYdYAlLmVxjY2Dq2ht5eptQC75Tnhglpw0isORwlDtAZtQd2Ht5/1Gg8/3aSYj++sz4a0jQDAuBuliuagBSl+/5MhejLm9Ecc6/qGsz7hbdK/F2Yn6bTP8adWjVXLc8LZpLihMZ2SXRCcc+EIV99YZtaAjLzw3RshhqazaXzfbJa7f2mDT18yiszJ2B5QEZie2pLGHbDk1PSl9qa/hQtqcoPnxNH4IYhTBiVXXVvi6l+WGWwz44c2EwCYOfTBAcniWyucf9EIIiPw9fTz6nEl7NE3vLUTngd2j+Bni8uc/+0x+gckfpsZP7ShAMBc/ME+yRU/L3HZ1RPYsyReG178dsX1TM9/x111PnrxCLmsWG8jXzvRlgIAM+3WP0vy1avHufbnZZzB+M85dwKeB06f5OElDT705WFyWWFqfLWj9dPGAgiDzGxG8LGLR7j2+jJ2G/qg7YTrmoWuhx9tcOK5axmZUKTs+J2PfiO0rQBgas98IT8lAme23GaHURKm8DxwhiQPP9LgxHPWMlZR5GKUxGxraWsBQLBTMxDBJ74+wre+O46VE2jR3j1TnPA8sPvNBreTzl3LWFmRy7TPXP/maHsBwNSceT4n+PvvjnHe10eRBYF04pG5oV3RQcYJe7bk2hvKvPezw0zUOsf4oUMEAMGCk4LB2ZIrbyhxxmeHGa9prKJIZoi2ApMaUmDlBd/87hif+PoIPQVByml/t6eVjhEAmMDY82CwX7L4txWO+/hrPLbcxR6QsciP2S54njnQMlpVnPH5Yf7h8nHyWZNTqNPcyo4SQIjnwaxByUNPu7zjo69y7S/KWH0SYSUu0eYIcxzZg5L7Hmpw9BmvsviWCrNmyWkP5nQCHSkAMIs1PXlB04OPXjjMuRcOU3I1Vo+cTDGSMIXngcwIZF7w/WsmeNfH17Jitcdgf2dPLbfVZritITxNNTKuWDQ/xfe+2Mc7j81CReM347WbNAomzzT0SJ55usnnLhvj5jtq9BYl1gbpVjqRjhdAiG1BuabRCv72gwW+fHYvs3aw0BMKpeg6IYRZJaweiVdX/PjGChd/f5y14z4DPd2zltI1AgAml+zHxhXzdrW56JO9nHFK3tQoLik0RF62c3szafg5AWnB7XfVuejKcf5zSZ1iQZJy6KotJV0lgBDbglpDU61qTjgqy+c+UuSdR2RAClS5M4WwnuGnBMuWNbnyuhI//dcKXpCTtVt6/Va6UgAwdUZ3rGSOKR53ZIbPnlnknUdmQAh0RcXq2OHWoAEV9OYbGv4Nt1YZKyn6eiRSdL6vvym6VgAhljSGMl5WWEJw3JEZLjizyDsOz0BKQNUEy0JM5eyJO5O9vQ3kTKOXLW9yxXUlfhEYfk9R4ljd5e5MR9cLIGRSCCWFYwveemCa00/McfKxWWbPscHVUNNmHSGYWYrLyKCZykNkSZOWkLSgOaq47b46P/9thT/eW2dkTNHTYwy/NadoN5MIYAOsIFAuVTWeq9l9js3Jx2Y5/cQchy5MYfdI8DTUNb47Wfp2Rk91tZ41hqCnzwhwBNQ0y59z+X9/qvGr31dZuqKJAoo5iWMnhr8hiQA2wVT6QU2lqsmmBQvnOZzwtizvOizNIXunKA5ZZimxqcHVKC/IHgcQioKtF0Zo4CpIqRiKTdoYY0+Zf+xNKB55usmfH2ly8x01lixrMl5SpNOCfMY0QiWGPy2JALZAGCz7Cmp1TaOpsW3BnnNtDtknxZEHpDhi/zTz59r09EtIB4lAfQ0uoPRG2R629HrrZY8QQRIsGaRYdjXVCcWqV3weeKLJ3Y80ePCJJsuedanVNLYjyGcFtrV+BuuE6UkE8AYIRwWlTWHvesMsrOVykh1nSRbsYrPfXg4HLkwxZ7bFXjvb5HOC/t4WYTiBhU931QUm1tCAgokRn6YLT73oMTLm89CTLo+scHlqlcua13zGJ4yq0ilBNiMm3bdundHZGhIBbCUiSIMuMAbXdE3hCt/TCAukFAz1SWxHMH+uEYIt4ZCFKWxbTC8ACUtXuIxMKATw5PMuTRdeG/XxPFC+RlrG4FO2ML4/QUKuxOi3ikQA24hwz5EIbTtIg640NJp60kBVmMNlurhAm+J3QggEQXJdIXDsqSB7UynTE7aOGGTX7Ay0Nm5/K5ZlsiKmHNGS9XnzEbGe/DLlv4dBcMK2JxHAdiTspZPeOr502I6XhIQ3RiKAhK4mEUBCV5MIIKGrSQSQ0NUkAkjoahIBJHQ1iQASuppEAAldTSKAhK4mEUBCV5MIIKGrSQSQ0NUkAkjoahIBJHQ1iQASuppEAAldTSKAhK4mEUBCV5MIIKGrSQSQ0NUkAkjoahIBJHQ1iQASuppEAAldTSKAhK4mEUBCV5MIIKGrSQSQ0NUkAkjoav4LOi3AzCA5gfcAAAAASUVORK5CYII='
ICONS_512_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAgAAAAIACAYAAAD0eNT6AABc3UlEQVR4nO3dd5xkVZ338c8591bq3NMTGDIoIEEFQcUAyLprAEXXtGtAXbPoGlfUfTZgWHF9zO6z6q4JVjGgrouKrquuCQMGgggSHMKQJnWq7q6uqnvPef44t7p7RmBCV3VX+L5fr2GGCd3Vt27f8z3pd8zw2kM9IiIi0lPsar8AERERWXkKACIiIj1IAUBERKQHKQCIiIj0IAUAERGRHqQAICIi0oMUAERERHqQAoCIiEgPUgAQERHpQQoAIiIiPUgBQEREpAcpAIiIiPQgBQAREZEepAAgIiLSgxQAREREepACgIiISA9SABAREelBCgAiIiI9SAFARESkBykAiIiI9CAFABERkR6kACAiItKDFABERER6kAKAiIhID1IAEBER6UEKACIiIj1IAUBERKQHKQCIiIj0IAUAERGRHqQAICIi0oMUAERERHqQAoCIiEgPUgAQERHpQQoAIiIiPUgBQEREpAcpAIiIiPQgBQAREZEepAAgIiLSgxQAREREepACgIiISA9SABAREelBCgAiIiI9SAFARESkBykAiIiI9CAFABERkR6kACAiItKDFABERER6kAKAiIhID1IAEBER6UEKACIiIj1IAUBERKQHKQCIiIj0IAUAERGRHqQAICIi0oMUAERERHqQAoCIiEgPUgAQERHpQQoAIiIiPUgBQEREpAcpAIiIiPQgBQAREZEepAAgIiLSgxQAREREepACgIiISA9SABAREelBCgAiIiI9SAFARESkBykAiIiI9CAFABERkR6kACAiItKDFABERER6kAKAiIhID1IAEBER6UEKACIiIj0oXu0XICKtZRb+s3e8b/YrEZF2ogAg0kEajbkBjFn8zaXtu/M7//0khTTxS/7BbniwFnIxLM0AZpfP0wgIfumvFRpEOoYCgEibMUsb+OzXjYY1SSFNwTlPtRb+3DkPafaPLcQ5A1l77xwMDRhGhyO82/1AgAeMhWrVs23CYWzjN0OI8Es+j40MeE8uNsSxwRjIx4tfA9nrbgQEhQOR9qIAILKKrMka/KzBdB6SBJLUU60vNu4mBmsMwwOGoUHLUMlwv0Ni6lXP4QfGHHxA+PXYsOXYI3Lh35gQFjaui9iwLoLU71kCsDA767lxc0Jks4Y7Nmy+I+Hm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neeEo3Icf0SOow7Jsf/6iGjAQkwIBUkIBaTsFAwwiwGBNh81WNrAk/3aENZE2AjIhZP1yBpv5hzbdziu35xw1Y11rrqxxq+vqbH57pTtk6HBz+VCg5+LwzXQ0L5IcygAiLTA0gJCSQL1xDNf9eHAmZxhbMhy4H4Rx9wvxwMOzXHsoTGHHBBz6MaI0WEbVrU3goH3kBACglusSd/o9ZqF/ywJCkvtY2jYtVfdaNzD/yz+ujGVYSyYiDA0ksv+oPE11DzTU467tqXcdlfCVZvqbNqccs2NNW6+I2HrhKOWBaZC3pDP7dzge/XyRZpOAUBkBTRGCAyhIasnUKt7anWPT8HEYS57zbDl0I0Rhx4Qc+TBMYdvjNl/Y8TG0Yj1ay1DJUs0kDXnueznlNBKGkK9gprf+ROnHreXZ9YbAybHztVx4qz33ljIEGe/n2Sfv+aZmHLMznluuiOhXHZcfXPCnVsSbrw1YdOdCeOTjqlZj0vC683lDIWssW+MoKjBF1kZCgAiq2DXhYCNYjb1NASDJFkMBtYYhgcMfSXL/mstY2si1gxYHnhkjnrVc9gBMQcfGJNUPcMDhsMPiiGre+8cDA9Y7IAJ4WB3QwGesPCu6pmYdNisvScybNmWcue2lDgPk1OOq26oExcMt92ecMvdKfPznhtvT0jqnm2TYQl/WvcQQWQNhTzEkSGOFkcp1NiLrB4FAJE2ck/BAEKlwtRBknjqiQ9TAEn2byKIY4NzUCwY1o7YhU56mnr2XxexYV0UAsVuPr8nDOXPzHpu3JwQ2azDb2F6xjE144myffWunr24CKwNJXUL+fBzLl78enz2gd2SdQEisvoUAEQ6wMJiQMNOCwNh51X1zoctiktb+noSRhT2eHtBVuq4kF/y970nynrvCwv7zOLnbzTsjcCiHr1I+4t3/1dEZLUtNLJ70LDmcjv/fz5nMHu5DHBpYx7oiFyRbqMAINJl7mn1vojIruxqvwARERFZeQoAIiIiPUgBQEREpAcpAIiIiPQgBQAREZEepAAgIiLSgxQAREREepACgIiISA9SABAREelBCgAiIiI9SAFARESkBykAiIiI9CAFABERkR6kACAiItKDFABERER6kAKAiIhID1IAEBER6UEKACIiIj1IAUBERKQHKQCIiIj0IAUAERGRHqQAICIi0oMUAERERHqQAoCIiEgPUgAQERHpQQoAIiIiPUgBQEREpAcpAIiIiPQgBQAREZEepAAgIiLSgxQAREREepACgIiISA9SABAREelBCgAiIiI9SAFARESkBykAiIiI9CAFABERkR6kACAiItKDFABERER6kAKAiIhID1IAEBER6UEKACIiIj1IAUBERKQHKQCIiIj0IAUAERGRHqQAICIi0oMUAERERHqQAoCIiEgPUgAQERHpQQoAIiIiPUgBQEREpAcpAIiIiPQgBQAREZEepAAgIiLSgxQAREREepACgIiISA9SABAREelBCgAiIiI9SAFARESkBykAiIiI9CAFABERkR6kACAiItKDFABERER6kAKAiIhID1IAEBER6UEKACIiIj1IAUBERKQHKQCIiIj0IAUAERGRHqQAICIi0oMUAERERHqQAoCIiEgPUgAQERHpQQoAIiIiPUgBQEREpAcpAIiIiPQgBQAREZEepAAgIiLSgxQAREREepACgIiISA9SABAREelBCgAiIiI9SAFARESkBykAiIiI9CAFABERkR6kACAiItKD/j/+zUcDUxX8hwAAAABJRU5ErkJggg=='
FAVICON_B64 = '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'

import re
def apply_icons(src):
    if 'rel="icon"' in src:
        print('Иконки уже вшиты — пропускаю фазу 3.')
        return src
    src, n1 = re.subn(r'(const ICON192_B64 = ")[^"]+(")', r'\g<1>' + ICONS_192_B64 + r'\g<2>', src)
    src, n2 = re.subn(r'(const ICON512_B64 = ")[^"]+(")', r'\g<1>' + ICONS_512_B64 + r'\g<2>', src)
    if n1 != 1 or n2 != 1:
        print('ОШИБКА: не нашёл константы иконок ICON192_B64/ICON512_B64 — фаза 3 не применена.'); sys.exit(1)
    old = '<link rel="apple-touch-icon" href="${BASE}/icon-192.png">'
    new = old + '\n<link rel="icon" type="image/png" href="data:image/png;base64,' + FAVICON_B64 + '">'
    if src.count(old) != 1:
        print('ОШИБКА: не нашёл apple-touch-icon — фаза 3 не применена.'); sys.exit(1)
    return src.replace(old, new)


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
    new = apply_icons(new)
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
