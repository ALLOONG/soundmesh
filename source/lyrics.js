// 滚动歌词（只在电脑控制端）：
// SoundMesh 扩展读出 YouTube Music 正在放的歌和进度 → 先去 LRCLIB（免费歌词库）找“带时间”的同步歌词；
// 找不到就请扩展把 YouTube Music 自己的歌词抄下来，按每句长短估计时间，点一下正在唱的那句就能校正。
// 对齐方法：YouTube Music 回报“现在放到第几秒”，但你听到的声音要晚一段时间才出来
// （电脑抓声音 → 缓冲 → 每台设备的延迟 → 喇叭/蓝牙实际出声 → 传到你耳朵）。歌词用“你听到的”那一秒，
// 每台的实际出声延迟用校准时量到的（host.heardDelay）。暂停时缓冲里的声音还会继续放完，歌词也跟着放完再停。
// 翻译：歌词不是你选的语言就逐句翻译（Google 翻译的免费服务，只送歌词文字；连不上就改用 Chrome 内建的离线翻译）。
const LRCLIB = 'https://lrclib.net/api';
const HDR = { 'Lrclib-Client': 'SoundMesh/2 (https://github.com/ALLOONG/soundmesh)' };

function cleanTitle(t) {
  return String(t || '')
    .replace(/[（(\[【][^)）\]】]*(official|mv|m\/v|lyric|lyrics|audio|video|live|ver\.|version|remaster|feat|ft\.|歌词|官方|完整版|高音质)[^)）\]】]*[)）\]】]/gi, '')
    .replace(/\s+[-–]\s+(official|lyric).*$/i, '')
    .replace(/\s+(feat\.?|ft\.?)\s.*$/i, '')
    .trim();
}
const CAP_LAT = 30; // 电脑抓分页声音本身大约晚 30ms（YouTube Music 的进度 → SoundMesh 收到声音）
const LANGS = [['zh-CN', '中文（简体）'], ['zh-TW', '中文（繁體）'], ['en', 'English'], ['ms', 'Bahasa Melayu'], ['ja', '日本語'], ['ko', '한국어'], ['off', '不翻译']];
// 粗略判断这段歌词主要是什么语言（只用来决定要不要翻译）
function guessLang(lines) {
  const t = lines.join('\n'), n = (re) => (t.match(re) || []).length;
  const kana = n(/[\u3040-\u30ff]/g), hangul = n(/[\uac00-\ud7af]/g), han = n(/[\u3400-\u9fff]/g), latin = n(/[a-z]/gi);
  if (kana > 5) return 'ja'; if (hangul > 5) return 'ko';
  if (han > latin / 3) return /[們這個來說時會對開關無與為們讓從點]/.test(t) ? 'zh-TW' : 'zh-CN';
  return 'latin';
}
// 同一种语言（中文要连简繁都一样才算：繁体歌词选简体也会转成简体）
const sameLang = (a, b) => a === b || (!a.startsWith('zh') && a.split('-')[0] === b.split('-')[0]);
const firstArtist = (a) => String(a || '').split(/,|&|、|\/| x | X |;| feat\.? | ft\.? /)[0].trim();

export function parseLrc(lrc) {
  const out = [];
  for (const raw of String(lrc || '').split(/\r?\n/)) {
    const tags = [...raw.matchAll(/\[(\d+):(\d+(?:\.\d+)?)\]/g)];
    if (!tags.length) continue;
    const text = raw.replace(/\[[^\]]*\]/g, '').trim();
    for (const m of tags) out.push({ t: Number(m[1]) * 60 + Number(m[2]), text });
  }
  out.sort((a, b) => a.t - b.t);
  return out.filter((l, i) => l.text || (out[i + 1] && out[i + 1].t - l.t > 3)); // 空行只留下“真的有间奏”的
}

// 没有时间的歌词：前奏、结尾各留一段，其余时间按每句长短分配
export function estimateTimes(text, dur) {
  const rows = String(text || '').split(/\r?\n/).map((s) => s.trim()).filter((s) => !/^\[.*\]$|^\(.*\)$/.test(s));
  const D = dur > 20 ? dur : 210, intro = Math.min(20, Math.max(6, D * 0.08)), outro = D * 0.06;
  const w = rows.map((s) => (s ? 2 + (s.match(/[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]/g) || []).length + (s.match(/[a-z0-9]/gi) || []).length * 0.33 : 7)); // 空行＝段落之间，通常有间奏
  const total = w.reduce((a, b) => a + b, 0) || 1, span = Math.max(10, D - intro - outro);
  let t = intro; const out = [];
  rows.forEach((s, i) => { if (s) out.push({ t, text: s, est: t }); t += (w[i] / total) * span; });
  return out;
}

export const lyrics = {
  init(host) {
    this.host = host; this.now = null; this.key = ''; this.lines = []; this.mode = null; this.status = ''; this.offset = 0; this.anchors = new Map();
    window.addEventListener('message', (e) => {
      const d = e.data; if (e.source !== window || !d) return;
      if (d.__soundmesh === 'nowPlaying') this.onNow(d);
      else if (d.__soundmesh === 'ytmLyrics') this.ytmWait?.(d);
    });
    const $ = (s) => document.querySelector(s);
    $('#lyricBtn').onclick = () => this.open(true);
    $('#lyricMini').onclick = () => this.open(true);
    $('#lyClose').onclick = () => this.open(false);
    $('#lyEarlier').onclick = () => this.adjust(+0.25); // 歌词早一点＝让歌词时间往前跑
    $('#lyLater').onclick = () => this.adjust(-0.25);
    $('#lyReload').onclick = () => { if (this.now) { this.key = ''; this.onNow(this.now); } };
    const sel = $('#lyLang');
    sel.innerHTML = LANGS.map(([v, t]) => `<option value="${v}">🌐 ${t}</option>`).join('');
    sel.value = this.lang();
    sel.onchange = () => { store.set('sm3-ly-lang', sel.value); this.translate(); };
    $('#lyFine').onclick = () => { store.set('sm3-ly-fine', 0); this.cur = -2; this.tick(true); this.showFine(); };
    try { localStorage.removeItem('sm2-ly-bias'); } catch {} // 旧版“学起来”的偏移：可能是点歌词不小心学到的，不再用
    $('#lyLines').addEventListener('click', (e) => { const el = e.target.closest('[data-i]'); if (el) this.tapLine(Number(el.dataset.i)); });
    setInterval(() => this.tick(), 250);
    const loop = () => { if (!$('#lyricView').hidden) this.tick(); requestAnimationFrame(loop); };
    requestAnimationFrame(loop);
    this.renderAll();
  },
  open(on) { document.querySelector('#lyricView').hidden = !on; if (on) { this.cur = -2; this.tick(true); } },
  onNow(n) {
    this.now = n;
    const key = `${cleanTitle(n.title).toLowerCase()}|${firstArtist(n.artist).toLowerCase()}`;
    if (key !== this.key && n.title) { this.key = key; this.load(n, key); }
  },
  lang() { return store.get('sm3-ly-lang', 'zh-CN'); },
  // 手动微调（秒，正数＝歌词早一点）：套用到每一首，留着当后备；正常不需要调
  fine() { return store.get('sm3-ly-fine', 0); },
  showFine() { const f = this.fine(), el = document.querySelector('#lyFine'); el.textContent = f ? `微调 ${f > 0 ? '+' : ''}${f.toFixed(2)} 秒 ✕` : '微调 0'; el.title = f ? '点一下归零' : ''; },
  adjust(delta) {
    if (this.mode === 'synced') store.set('sm3-ly-fine', Math.round(Math.max(-3, Math.min(3, this.fine() + delta)) * 100) / 100);
    else this.offset += delta;
    this.showFine(); this.cur = -2; this.tick(true);
  },
  // 声音从电脑抓到 → 你听到，一共晚几毫秒（没在共享声音时＝0，你直接听 YouTube Music）
  delay() { return this.host.cap?.running ? this.host.heardDelay() + CAP_LAT : 0; },
  // 你“听到”的歌曲时间（秒）
  pos() {
    const n = this.now; if (!n) return 0;
    const el = (Date.now() - n.t) / 1000, lag = this.delay() / 1000, r = n.rate || 1;
    // 播放中：YouTube Music 的进度往前推，再扣掉延迟；暂停：缓冲里的声音放完就停在暂停的那一秒
    const p = n.paused ? n.pos - Math.max(0, lag - el) * r : n.pos + (el - lag) * r;
    return p + this.offset + (this.mode === 'synced' ? this.fine() : 0);
  },
  async get(path, params) {
    const ctl = new AbortController(), timer = setTimeout(() => ctl.abort(), 7000);
    try {
      const r = await fetch(`${LRCLIB}/${path}?${new URLSearchParams(params)}`, { headers: HDR, signal: ctl.signal });
      if (!r.ok || !/json/.test(r.headers.get('content-type') || '')) return null;
      return await r.json();
    } catch { return null; } finally { clearTimeout(timer); }
  },
  async load(n, key) {
    this.lines = []; this.tr = null; this.trNote = ''; this.mode = null; this.offset = 0; this.anchors = new Map(); this.cur = -2;
    this.status = '🔎 正在找歌词…'; this.renderAll();
    const title = cleanTitle(n.title), artist = firstArtist(n.artist), dur = Math.round(n.dur || 0);
    const pick = (list) => {
      const ok = (list || []).filter((x) => x && !x.instrumental && (x.syncedLyrics || x.plainLyrics));
      const near = (x) => (dur ? Math.abs((x.duration || 0) - dur) : 0);
      const synced = ok.filter((x) => x.syncedLyrics && (!dur || near(x) <= 3)).sort((a, b) => near(a) - near(b));
      const plain = ok.filter((x) => !dur || near(x) <= 5).sort((a, b) => near(a) - near(b));
      return { synced: synced[0], plain: plain[0] };
    };
    let best = { synced: null, plain: null };
    const exact = dur ? await this.get('get', { track_name: title, artist_name: artist, ...(n.album ? { album_name: n.album } : {}), duration: dur }) : null;
    if (key !== this.key) return;
    if (exact?.instrumental) { this.status = '🎵 纯音乐（没有歌词）'; this.renderAll(); return; }
    if (exact?.syncedLyrics) best.synced = exact; else if (exact?.plainLyrics) best.plain = exact;
    if (!best.synced) { const r = pick(await this.get('search', { track_name: title, artist_name: artist })); best = { synced: r.synced, plain: best.plain || r.plain }; }
    if (key !== this.key) return;
    if (!best.synced) { const r = pick(await this.get('search', { q: `${title} ${artist}` })); best = { synced: r.synced, plain: best.plain || r.plain }; }
    if (key !== this.key) return;
    if (best.synced) { this.lines = parseLrc(best.synced.syncedLyrics); this.mode = 'synced'; this.status = ''; this.renderAll(); this.translate(); return; }
    // 没有同步歌词：请扩展把 YouTube Music 的歌词抄下来（会短暂切到“歌词”分页）
    this.status = '📝 歌词库没有这首的同步版本，正在读取 YouTube Music 的歌词（约 5–10 秒）…'; this.renderAll();
    const ytm = await new Promise((res) => {
      const t = setTimeout(() => { this.ytmWait = null; res(null); }, 12000);
      this.ytmWait = (d) => { if (d.key !== key) return; clearTimeout(t); this.ytmWait = null; res(d.text || null); };
      window.postMessage({ __soundmesh: 'scrapeLyrics', key }, location.origin);
    });
    if (key !== this.key) return;
    const text = ytm || best.plain?.plainLyrics;
    if (text) { this.lines = estimateTimes(text, n.dur); this.mode = 'estimated'; this.status = ''; }
    else this.status = '😶 找不到这首歌的歌词';
    this.renderAll(); this.translate();
  },
  // ---------- 翻译 ----------
  async translate() {
    const key = this.key, tgt = this.lang(), texts = this.lines.map((l) => l.text || '');
    this.tr = null; this.trNote = '';
    if (tgt === 'off' || !texts.some((t) => t)) return this.renderAll();
    const src = guessLang(texts.filter((t) => t));
    if (src !== 'latin' && sameLang(src, tgt)) return this.renderAll(); // 本来就是你选的语言
    this.trNote = '🌐 翻译中…'; this.renderAll();
    let out = null;
    try { out = await this.trGoogle(texts, tgt); } catch {}
    if (!out) try { out = await this.trLocal(texts, src, tgt); } catch {}
    if (key !== this.key || tgt !== this.lang()) return;
    if (out && src === 'latin' && out.detected && sameLang(out.detected, tgt)) { this.trNote = ''; return this.renderAll(); } // 例如英文歌、你选英文
    this.tr = out ? out.lines : null;
    this.trNote = out ? `译 · ${out.by}` : '⚠️ 翻译不了（连不上翻译服务）';
    this.renderAll();
  },
  // Google 翻译免费服务（不用账号）：整首一次送出，一行对一行
  async trGoogle(texts, tgt) {
    const go = async (arr) => {
      const ctl = new AbortController(), timer = setTimeout(() => ctl.abort(), 10000);
      try {
        const r = await fetch(`https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=${tgt}&dt=t`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' }, body: 'q=' + encodeURIComponent(arr.join('\n')), signal: ctl.signal });
        if (!r.ok) return null;
        const j = await r.json();
        return { text: (j[0] || []).map((x) => x[0] || '').join(''), detected: j[2] || '' };
      } finally { clearTimeout(timer); }
    };
    const idx = texts.map((t, i) => [t.trim(), i]).filter(([t]) => t);
    const res = await go(idx.map(([t]) => t));
    if (!res) return null;
    let parts = res.text.split('\n');
    if (parts.length !== idx.length) { // 行数对不上：逐句翻（少见）
      parts = [];
      for (let k = 0; k < idx.length; k += 6) { const rs = await Promise.all(idx.slice(k, k + 6).map(([t]) => go([t]))); parts.push(...rs.map((x) => (x ? x.text.replace(/\n/g, ' ') : ''))); }
    }
    const lines = texts.map(() => '');
    idx.forEach(([t, i], k) => { const v = (parts[k] || '').trim(); lines[i] = v && v !== t ? v : ''; });
    return { lines, detected: res.detected, by: 'Google 翻译' };
  },
  // 后备：Chrome 内建的离线 AI 翻译（Chrome 138 以上；第一次用要下载语言包）
  async trLocal(texts, src, tgt) {
    if (!self.Translator || src === 'latin') return null;
    const s = src === 'zh-CN' ? 'zh' : src, t = tgt === 'zh-CN' ? 'zh' : tgt;
    if ((await Translator.availability({ sourceLanguage: s, targetLanguage: t })) === 'unavailable') return null;
    const tr = await Translator.create({ sourceLanguage: s, targetLanguage: t });
    const lines = [];
    for (const x of texts) lines.push(x.trim() ? await tr.translate(x) : '');
    return { lines, by: 'Chrome 离线翻译' };
  },
  // 估计时间的歌词：点“正在唱的这一句”当作对准点；点越多句越准（对准点之间线性调整）
  tapLine(i) {
    const L = this.lines[i]; if (!L) return;
    // 同步歌词的时间本来就是准的：点了不改时间（以前点一下会整首移动，还会“学起来”套用到之后每首，容易越弄越不准）
    if (this.mode === 'synced') return;
    // 估计时间的歌词：记下对准点（第几句 ↔ 现在的时间），对准点之间按比例调整
    this.anchors.set(i, this.pos());
    const an = [...this.anchors].map(([k, v]) => [this.lines[k].est, v]).sort((a, b) => a[0] - b[0]);
    for (const l of this.lines) {
      const e = l.est;
      if (an.length === 1) { l.t = e + (an[0][1] - an[0][0]); continue; }
      let a = an[0], b = an[1];
      for (let k = 0; k < an.length - 1; k++) if (e >= an[k][0]) { a = an[k]; b = an[k + 1]; }
      const slope = b[0] !== a[0] ? (b[1] - a[1]) / (b[0] - a[0]) : 1;
      l.t = a[1] + (e - a[0]) * Math.max(0.5, Math.min(2, slope));
    }
    this.cur = -2; this.tick(true);
  },
  index(p) { let k = -1; for (let i = 0; i < this.lines.length; i++) { if (this.lines[i].t <= p) k = i; else break; } return k; },
  renderAll() {
    const esc = (s) => String(s).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
    const n = this.now, $ = (s) => document.querySelector(s);
    const ext = !!document.documentElement.dataset.smExt;
    $('#lyTitle').textContent = n ? n.title : '还没有播放 YouTube Music';
    $('#lyArtist').textContent = n ? n.artist : (ext ? '在 YouTube Music 放一首歌' : '要先安装 SoundMesh 扩展（1.4 版以上），才能读到 YouTube Music 正在放的歌');
    const lag = Math.round(this.delay());
    $('#lyMode').textContent = [this.mode === 'synced' ? '同步歌词 · LRCLIB' : this.mode === 'estimated' ? '估计时间 · 点正在唱的那一句可以校正' : '', this.mode && lag ? `已对齐你听到的声音（晚 ${(lag / 1000).toFixed(2)} 秒）` : '', this.trNote].filter(Boolean).join(' · ');
    this.showFine();
    $('#lyLines').innerHTML = this.lines.length ? this.lines.map((l, i) => `<div class="ly${this.mode === 'synced' ? ' fixed' : ''}" data-i="${i}">${esc(l.text || '♪')}${this.tr?.[i] ? `<div class="lytr">${esc(this.tr[i])}</div>` : ''}</div>`).join('') : `<div class="lystatus">${esc(this.status || (n ? '' : ext ? '放一首歌就会自动显示歌词' : '需要 SoundMesh 扩展'))}</div>`;
    this.cur = -2; this.tick(true);
  },
  tick(force) {
    const $ = (s) => document.querySelector(s);
    if (!this.lines.length) { const sig = `${this.now?.title}|none`; if (sig !== this.sentSig) { this.sentSig = sig; this.host.shareLyric?.({ title: this.now?.title || '', artist: this.now?.artist || '', line: '', next: '' }); } $('#lyricMini').textContent = this.now ? (this.status || `♪ ${this.now.title}`) : '🎤 歌词：在 YouTube Music 放歌就会显示'; return; }
    const p = this.pos(), i = this.index(p);
    const L = this.lines[i], next = this.lines[i + 1];
    // 把“现在唱到哪一句”送给手机、平板（它们的播放画面也显示歌词）
    const sig = `${this.now?.title}|${i}|${this.lines.length}|${this.tr ? 1 : 0}`;
    if (sig !== this.sentSig) { this.sentSig = sig; this.host.shareLyric?.({ title: this.now?.title || '', artist: this.now?.artist || '', line: L ? L.text || '♪' : '', tr: (this.tr && this.tr[i]) || '', next: next ? next.text || '' : '' }); }
    $('#lyricMini').textContent = L ? `🎤 ${L.text || '♪'}${this.tr?.[i] ? '　' + this.tr[i] : ''}` : `♪ ${this.now?.title || ''}`;
    if ($('#lyricView').hidden) return;
    const box = $('#lyLines');
    if (i !== this.cur || force) {
      this.cur = i;
      box.querySelectorAll('.ly').forEach((el, k) => { el.classList.toggle('on', k === i); el.classList.toggle('past', k < i); });
      const el = box.querySelector(`[data-i="${Math.max(0, i)}"]`);
      if (el) box.scrollTo({ top: el.offsetTop - box.clientHeight / 2 + el.clientHeight / 2, behavior: force ? 'auto' : 'smooth' });
    }
    const el = box.querySelector('.ly.on');
    if (el && L) { const end = next ? next.t : L.t + 5; el.style.setProperty('--p', `${Math.max(0, Math.min(100, ((p - L.t) / Math.max(0.3, end - L.t)) * 100))}%`); }
  },
};
