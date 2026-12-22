// 逐字卡拉 OK 歌词（只在电脑控制端找歌词；平板、手机显示同一句）：
// SoundMesh 扩展读出 YouTube Music 正在放的歌和进度，然后依次找：
//   1. 你自己导入的歌词  2. AMLL 歌词库（公有领域，真逐字）  3. LRCLIB 的逐字版本
//   4. LRCLIB 逐句同步（字的快慢用估计的）  5. YouTube Music 或 LRCLIB 的纯文字（整首估计，可点一句校正）
// 显示的进度会扣掉 SoundMesh 的延迟（缓冲 + 设备平均延迟），歌词才会跟你听到的声音对齐。
import { parseLrc, parseTtml, parseLyricsfile, parseAny, fillWords } from './lyricfmt.js';
const LRCLIB = 'https://lrclib.net/api';
const HDR = { 'Lrclib-Client': 'SoundMesh/3 (https://github.com/ALLOONG/soundmesh)' };

function cleanTitle(t) {
  return String(t || '')
    .replace(/[（(\[【][^)）\]】]*(official|mv|m\/v|lyric|lyrics|audio|video|live|ver\.|version|remaster|feat|ft\.|歌词|官方|完整版|高音质)[^)）\]】]*[)）\]】]/gi, '')
    .replace(/\s+[-–]\s+(official|lyric).*$/i, '')
    .replace(/\s+(feat\.?|ft\.?)\s.*$/i, '')
    .trim();
}
const firstArtist = (a) => String(a || '').split(/,|&|、|\/| x | X |;| feat\.? | ft\.? /)[0].trim();

// 比对歌名、歌手用：全形转半形、去掉空格标点和大小写
const norm = (t) => String(t || '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
// 同一首歌常见的不同写法：「周杰伦【晴天】MV」「歌手 - 歌名」「晴天 (Sunny Day)」
function titleVariants(raw, artist) {
  const c = cleanTitle(raw), out = [c], add = (v) => { v = (v || '').trim(); if (v && norm(v) !== norm(artist) && !out.some((x) => norm(x) === norm(v))) out.push(v); };
  add(/[【《「『]([^】》」』]{1,60})[】》」』]/.exec(raw)?.[1]);
  add(c.replace(/[（(\[【][^)）\]】]*[)）\]】]/g, ''));
  const dash = c.split(/\s+[-–—|｜]\s+/); if (dash.length > 1) { add(dash[1]); add(dash[0]); }
  const cj = /^([\u3400-\u9fff\s]{2,})\s+[A-Za-z][A-Za-z\s'’]*$/.exec(c); if (cj) add(cj[1]); // 「晴天 Sunny Day」
  return out.slice(0, 4);
}
const OTHER_VER = /live|remix|cover|acoustic|sped|slowed|nightcore|instrumental|karaoke|现场|現場|翻唱|伴奏|演唱会/i;

// AMLL 歌词库：目录约 0.5 MB（压缩后），下载一次后存在浏览器里，3 天更新一次
const AMLL = 'https://raw.githubusercontent.com/amll-dev/amll-ttml-db/HEAD';
const amll = {
  async index() {
    if (this.list) return this.list;
    if (this.loading) return this.loading;
    return (this.loading = (async () => {
      const url = `${AMLL}/metadata/raw-lyrics-index.jsonl`; let txt = null, box = null;
      try { box = await caches.open('soundmesh-lyrics'); const hit = await box.match(url); if (hit && Date.now() - store.get('sm2-amll-t', 0) < 3 * 864e5) txt = await hit.text(); } catch {}
      if (!txt) try {
        const r = await fetch(url, { signal: AbortSignal.timeout(20000) });
        if (r.ok) { txt = await r.text(); try { await box?.put(url, new Response(txt)); store.set('sm2-amll-t', Date.now()); } catch {} }
      } catch {}
      if (!txt) try { txt = await (await box?.match(url))?.text(); } catch {} // 没网络：旧的也能用
      this.loading = null;
      if (!txt) return [];
      this.list = [];
      for (const row of txt.split('\n')) try {
        const o = JSON.parse(row), m = Object.fromEntries(o.metadata);
        this.list.push({ file: o.rawLyricFile, names: (m.musicName || []).map(norm), raw: (m.musicName || []).join(' '), artists: (m.artists || []).map(norm).filter(Boolean) });
      } catch {}
      return this.list;
    })());
  },
  async find(titles, artist, dur, rawTitle) {
    const T = titles.map(norm).filter(Boolean), A = String(artist).split(/,|&|、|\/|;| x | X /).map(norm).filter(Boolean);
    const same = (a, b) => a === b || (Math.min(a.length, b.length) >= 2 && (a.includes(b) || b.includes(a)));
    const hits = (await this.index()).filter((x) => x.names.some((n) => T.includes(n)) && x.artists.some((a) => A.some((b) => same(a, b))) && OTHER_VER.test(x.raw) === OTHER_VER.test(rawTitle)).reverse().slice(0, 3); // 越后面越新
    for (const h of hits) try {
      const r = await fetch(`${AMLL}/raw-lyrics/${h.file}`, { signal: AbortSignal.timeout(8000) });
      const L = r.ok ? parseTtml(await r.text()) : [];
      const last = L.length ? L[L.length - 1] : null;
      // 歌词比歌还长、或太早就唱完，就是别的版本
      if (last && L.some((l) => l.real) && (!dur || ((last.end ?? last.t) <= dur + 2 && last.t >= dur * 0.45))) return L;
    } catch {}
    return null;
  },
};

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
    $('#lyReload').onclick = () => { if (this.now) { try { localStorage.removeItem('sm2-lyf-' + this.key); } catch {} this.key = ''; this.onNow(this.now); } };
    $('#lyImport').onclick = () => $('#lyFile').click();
    $('#lyFile').onchange = async (e) => { const f = e.target.files[0]; e.target.value = ''; if (f) this.importText(await f.text()); };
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
  // 你“听到”的歌曲时间（秒）
  // 换到下一句会提早 0.3 秒（让你先看到要唱什么）；字的填色则完全照声音，不提早
  LEAD: 0.3,
  // 你手动调过的偏移会“学起来”一半，套用到之后每一首同步歌词（每套设备的延迟不太一样）
  bias() { return this.mode === 'synced' ? store.get('sm2-ly-bias', 0) : 0; },
  adjust(delta) {
    if (this.mode === 'synced') { const b = store.get('sm2-ly-bias', 0), nb = Math.max(-3, Math.min(3, b + delta * 0.5)); store.set('sm2-ly-bias', nb); this.offset += delta - (nb - b); }
    else this.offset += delta;
    this.cur = -2; this.tick(true);
  },
  pos() {
    const n = this.now; if (!n) return 0;
    let p = n.pos + (n.paused ? 0 : ((Date.now() - n.t) / 1000) * (n.rate || 1));
    if (this.host.cap?.running) {
      const act = this.host.active(), avgD = act.length ? act.reduce((a, d) => a + this.host.planOf(d).D, 0) / act.length : 0;
      p -= (this.host.ld + avgD) / 1000;
    }
    return p + this.offset + this.bias();
  },
  async get(path, params) {
    const ctl = new AbortController(), timer = setTimeout(() => ctl.abort(), 7000);
    try {
      const r = await fetch(`${LRCLIB}/${path}?${new URLSearchParams(params)}`, { headers: HDR, signal: ctl.signal });
      if (!r.ok || !/json/.test(r.headers.get('content-type') || '')) return null;
      return await r.json();
    } catch { return null; } finally { clearTimeout(timer); }
  },
  // 设好歌词：补齐每个字的时间，记下来源
  use(lines, mode, src) {
    this.lines = fillWords(lines); this.mode = mode; this.src = src; this.status = '';
    this.wordly = lines.filter((l) => l.real).length > lines.length / 2;
    this.retime(); this.renderAll();
  },
  // 每一句什么时候换上来：提早 0.3 秒，但不会打断还没唱完的上一句
  retime() { this.lines.forEach((l, i) => { const prev = this.lines[i - 1]; l.show = Math.max(l.t - this.LEAD, Math.min(prev?.end ?? -1e9, l.t)); }); },
  importText(txt) {
    const L = parseAny(txt);
    if (!L.length) { this.status = '⚠️ 这个文件读不出歌词时间（支持 .lrc、增强 LRC、.ttml、.json、.yaml）'; if (!this.lines.length) this.renderAll(); else document.querySelector('#lyMode').textContent = this.status; return false; }
    if (this.key) try { localStorage.setItem('sm2-lyf-' + this.key, txt); } catch {}
    this.offset = 0; this.key ||= 'import'; this.use(L, 'synced', '你导入的歌词');
    return true;
  },
  async load(n, key) {
    this.lines = []; this.mode = null; this.offset = 0; this.anchors = new Map(); this.cur = -2; this.src = '';
    let own = null; try { own = localStorage.getItem('sm2-lyf-' + key); } catch {}
    if (own) { const L = parseAny(own); if (L.length) return this.use(L, 'synced', '你导入的歌词'); }
    this.status = '🔎 正在找歌词…'; this.renderAll();
    const artist = firstArtist(n.artist), titles = titleVariants(n.title, artist), title = titles[0], dur = Math.round(n.dur || 0);
    const stale = () => key !== this.key;
    const near = (x) => (dur ? Math.abs((x.duration || 0) - dur) : 0);
    const found = []; let words = null, noVocal = false;
    const take = (list) => {
      for (const x of list || []) {
        if (!x) continue;
        if (x.instrumental) continue;
        found.push(x);
        if (!words && x.lyricsfile && near(x) <= 3) { const L = parseLyricsfile(x.lyricsfile); if (L.filter((l) => l.real).length > L.length / 2) words = L; }
      }
    };
    const synced = (tol) => found.filter((x) => x.syncedLyrics && near(x) <= tol).sort((a, b) => near(a) - near(b))[0];
    // AMLL 和 LRCLIB 同时找；先找到逐句的就先显示，之后找到逐字的再换上去
    const pA = amll.find(titles, n.artist, dur, n.title).catch(() => null);
    const pL = (async () => {
      if (dur) { const x = await this.get('get', { track_name: title, artist_name: artist, ...(n.album ? { album_name: n.album } : {}), duration: dur }); noVocal = !!x?.instrumental; take([x]); }
      for (const t of titles) { if (stale() || noVocal || words || synced(3)) break; take(await this.get('search', { track_name: t, artist_name: artist })); }
      if (!stale() && !noVocal && !words && !synced(3)) take(await this.get('search', { q: `${titles[titles.length > 1 ? 1 : 0]} ${artist}` }));
      if (!stale() && !words && synced(3)) this.use(parseLrc(synced(3).syncedLyrics), 'synced', 'LRCLIB');
    })();
    const [A] = await Promise.all([pA, pL]);
    if (stale()) return;
    if (A) return this.use(A, 'synced', 'AMLL 歌词库');
    if (words) return this.use(words, 'synced', 'LRCLIB');
    if (this.lines.length) return;
    if (noVocal) { this.status = '🎵 纯音乐（没有歌词）'; this.renderAll(); return; }
    // 只有长度差一点的版本（例如 MV 多了片头）：先用，提醒可以点一句对准
    const loose = synced(15);
    if (loose) return this.use(parseLrc(loose.syncedLyrics), 'synced', `LRCLIB · 版本长度差 ${Math.round(near(loose))} 秒，不准就点正在唱的那句`);
    // 没有同步歌词：请扩展把 YouTube Music 的歌词抄下来（会短暂切到“歌词”分页）
    this.status = '📝 歌词库没有这首的同步版本，正在读取 YouTube Music 的歌词（约 5–10 秒）…'; this.renderAll();
    const ytm = await new Promise((res) => {
      const t = setTimeout(() => { this.ytmWait = null; res(null); }, 12000);
      this.ytmWait = (d) => { if (d.key !== key) return; clearTimeout(t); this.ytmWait = null; res(d.text || null); };
      window.postMessage({ __soundmesh: 'scrapeLyrics', key }, location.origin);
    });
    if (stale() || this.lines.length) return;
    const text = ytm || found.filter((x) => x.plainLyrics && near(x) <= 15).sort((a, b) => near(a) - near(b))[0]?.plainLyrics;
    if (text) return this.use(estimateTimes(text, n.dur), 'estimated', ytm ? 'YouTube Music' : 'LRCLIB');
    this.status = '😶 找不到这首歌的歌词（可以按下面的“导入歌词”）';
    this.renderAll();
  },
  // 估计时间的歌词：点“正在唱的这一句”当作对准点；点越多句越准（对准点之间线性调整）
  tapLine(i) {
    const L = this.lines[i]; if (!L) return;
    // 同步歌词：整体移动，让“这一句”刚好从现在开始
    if (this.mode === 'synced') { this.adjust(L.t - this.pos()); return; }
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
    fillWords(this.lines); this.retime();
    this.cur = -2; this.tick(true);
  },
  index(p) { let k = -1; for (let i = 0; i < this.lines.length; i++) { if (this.lines[i].show <= p) k = i; else break; } return k; },
  renderAll() {
    const esc = (s) => String(s).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
    const n = this.now, $ = (s) => document.querySelector(s);
    const ext = !!document.documentElement.dataset.smExt;
    $('#lyTitle').textContent = n ? n.title : '还没有播放 YouTube Music';
    $('#lyArtist').textContent = n ? n.artist : (ext ? '在 YouTube Music 放一首歌' : '要先安装 SoundMesh 扩展（1.4 版以上），才能读到 YouTube Music 正在放的歌');
    $('#lyMode').textContent = !this.mode ? '' : `${this.mode === 'estimated' ? '估计时间 · 点正在唱的那一句可以校正' : this.wordly ? '✨ 逐字同步' : '逐句同步（字的快慢是估计的）'} · ${this.src}`;
    // 每个字一个 <span class="w">；没有空格相连的英文音节包在一起，不会从单字中间断行
    const html = (l) => {
      let out = '', open = false;
      l.words.forEach((w, k) => {
        const glue = !w.sp && l.words[k + 1] && /[\p{Script=Latin}'’-]$/u.test(w.text) && /^[\p{Script=Latin}'’-]/u.test(l.words[k + 1].text);
        if (glue && !open) { out += '<span class="wg">'; open = true; }
        out += `<span class="w">${esc(w.text)}</span>`;
        if (!glue && open) { out += '</span>'; open = false; }
        if (w.sp) out += ' ';
      });
      return out;
    };
    $('#lyLines').innerHTML = this.lines.length ? this.lines.map((l, i) => `<div class="ly" data-i="${i}">${l.words?.length ? html(l) : '♪'}</div>`).join('') : `<div class="lystatus">${esc(this.status || (n ? '' : ext ? '放一首歌就会自动显示歌词' : '需要 SoundMesh 扩展'))}</div>`;
    this.cur = -2; this.tick(true);
  },
  // 逐字填色：换到这一句时，把每个字的 CSS transition 一次排好（delay＝还有几秒唱到，duration＝唱多久），
  // 之后全部交给浏览器跑，不用每一帧改样式。只有跳转、暂停、时间偏了才重新排
  sweep(el, L, p, playing, rate) {
    const ws = el.querySelectorAll('.w');
    ws.forEach((w, k) => {
      const W = L.words[k], d = Math.max(0.06, W.end - W.t), x = Math.max(0, Math.min(1, (p - W.t) / d));
      w.style.transition = 'none'; w.style.setProperty('--x', `${100 - x * 100}%`); w.classList.toggle('up', x > 0);
    });
    el.offsetWidth; // 让上面的“现在位置”先生效，下面才开始动
    if (!playing) return;
    ws.forEach((w, k) => {
      const W = L.words[k], d = Math.max(0.06, W.end - W.t), left = W.t + d - p;
      if (left <= 0) { w.style.transition = ''; return; }
      const wait = Math.max(0, W.t - p) / rate, run = Math.min(d, left) / rate;
      w.style.transition = `background-position ${run.toFixed(3)}s linear ${wait.toFixed(3)}s, transform .45s cubic-bezier(.2,.7,.2,1) ${wait.toFixed(3)}s`;
      w.style.setProperty('--x', '0%'); w.classList.add('up');
    });
  },
  tick(force) {
    const $ = (s) => document.querySelector(s);
    if (!this.lines.length) { const sig = `${this.now?.title}|none`; if (sig !== this.sentSig) { this.sentSig = sig; this.host.shareLyric?.({ title: this.now?.title || '', artist: this.now?.artist || '', line: '', next: '' }); } $('#lyricMini').textContent = this.now ? (this.status || `♪ ${this.now.title}`) : '🎤 歌词：在 YouTube Music 放歌就会显示'; return; }
    const p = this.pos(), i = this.index(p), L = this.lines[i], next = this.lines[i + 1];
    const playing = !!this.now && !this.now.paused, rate = this.now?.rate || 1, clk = performance.now();
    // 跟上次排的时间表比：差超过 80 毫秒（跳转、校正、暂停又放）就要重排
    const an = this.an, moved = !an || an.playing !== playing || an.rate !== rate || Math.abs(p - (an.p + (playing ? ((clk - an.clk) / 1000) * rate : 0))) > 0.08;
    if (moved) this.an = { p, clk, playing, rate };
    // 把“现在唱到哪一句、每个字的时间”送给手机、平板（at＝p 对应的控制端时钟，它们各自换算）
    const sig = `${this.now?.title}|${i}|${this.lines.length}|${this.src}`;
    if (sig !== this.sentSig || moved) {
      this.sentSig = sig;
      this.host.shareLyric?.({ title: this.now?.title || '', artist: this.now?.artist || '', line: L ? L.text || '♪' : '', next: next ? next.text || '' : '',
        w: L?.words?.map((w) => [w.text + (w.sp ? ' ' : ''), +(w.t - p).toFixed(3), +(w.end - p).toFixed(3)]), at: clk, on: playing, rate });
    }
    $('#lyricMini').textContent = L ? `🎤 ${L.text || '♪'}` : `♪ ${this.now?.title || ''}`;
    if ($('#lyricView').hidden) { this.cur = -2; return; }
    const box = $('#lyLines'), changed = i !== this.cur;
    if (changed || force) {
      const jump = force || Math.abs(i - this.cur) > 1;
      this.cur = i;
      box.querySelectorAll('.ly').forEach((el, k) => {
        const on = k === i, was = el.classList.contains('on');
        el.classList.toggle('on', on); el.classList.toggle('past', k < i);
        // 还没唱到的句子把填色清掉（往回跳时）；唱过的保持填满，只让整句慢慢变淡，不会闪
        if (!on && k > i && (was || el.dataset.done)) { delete el.dataset.done; el.querySelectorAll('.w').forEach((w) => { w.style.transition = 'none'; w.style.setProperty('--x', '100%'); w.classList.remove('up'); }); }
        if (k <= i) el.dataset.done = '1';
        if (k < i && jump) el.querySelectorAll('.w').forEach((w) => { w.style.transition = 'none'; w.style.setProperty('--x', '0%'); w.classList.add('up'); });
      });
      const el = box.querySelector(`[data-i="${Math.max(0, i)}"]`);
      if (el) box.scrollTo({ top: el.offsetTop - box.clientHeight / 2 + el.clientHeight / 2, behavior: force ? 'auto' : 'smooth' });
    }
    const el = L && box.querySelector('.ly.on');
    if (el && L.words?.length && (changed || force || moved)) this.sweep(el, L, p, playing, rate);
  },
};
