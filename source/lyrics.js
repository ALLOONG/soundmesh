// 滚动歌词（只在电脑控制端）：
// SoundMesh 扩展读出 YouTube Music 正在放的歌和进度 → 先去 LRCLIB（免费歌词库）找“带时间”的同步歌词；
// 找不到就请扩展把 YouTube Music 自己的歌词抄下来，按每句长短估计时间，点一下正在唱的那句就能校正。
// 显示的进度会扣掉 SoundMesh 的延迟（缓冲 + 设备平均延迟），歌词才会跟你听到的声音对齐。
const LRCLIB = 'https://lrclib.net/api';
const HDR = { 'Lrclib-Client': 'SoundMesh/2 (https://github.com/ALLOONG/soundmesh)' };

function cleanTitle(t) {
  return String(t || '')
    .replace(/[（(\[【][^)）\]】]*(official|mv|m\/v|lyric|lyrics|audio|video|live|ver\.|version|remaster|feat|ft\.|歌词|官方|完整版|高音质)[^)）\]】]*[)）\]】]/gi, '')
    .replace(/\s+[-–]\s+(official|lyric).*$/i, '')
    .replace(/\s+(feat\.?|ft\.?)\s.*$/i, '')
    .trim();
}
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
  // 歌词提早 0.3 秒亮起：眼睛读完要一点时间，刚好在开唱时读到（卡拉 OK 的做法）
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
    return p + this.offset + this.bias() + this.LEAD;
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
    this.lines = []; this.mode = null; this.offset = 0; this.anchors = new Map(); this.cur = -2;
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
    if (best.synced) { this.lines = parseLrc(best.synced.syncedLyrics); this.mode = 'synced'; this.status = ''; this.renderAll(); return; }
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
    this.cur = -2; this.tick(true);
  },
  index(p) { let k = -1; for (let i = 0; i < this.lines.length; i++) { if (this.lines[i].t <= p) k = i; else break; } return k; },
  renderAll() {
    const esc = (s) => String(s).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
    const n = this.now, $ = (s) => document.querySelector(s);
    const ext = !!document.documentElement.dataset.smExt;
    $('#lyTitle').textContent = n ? n.title : '还没有播放 YouTube Music';
    $('#lyArtist').textContent = n ? n.artist : (ext ? '在 YouTube Music 放一首歌' : '要先安装 SoundMesh 扩展（1.4 版以上），才能读到 YouTube Music 正在放的歌');
    $('#lyMode').textContent = this.mode === 'synced' ? '同步歌词 · LRCLIB' : this.mode === 'estimated' ? '估计时间 · 点正在唱的那一句可以校正' : '';
    $('#lyLines').innerHTML = this.lines.length ? this.lines.map((l, i) => `<div class="ly" data-i="${i}">${esc(l.text || '♪')}</div>`).join('') : `<div class="lystatus">${esc(this.status || (n ? '' : ext ? '放一首歌就会自动显示歌词' : '需要 SoundMesh 扩展'))}</div>`;
    this.cur = -2; this.tick(true);
  },
  tick(force) {
    const $ = (s) => document.querySelector(s);
    if (!this.lines.length) { const sig = `${this.now?.title}|none`; if (sig !== this.sentSig) { this.sentSig = sig; this.host.shareLyric?.({ title: this.now?.title || '', artist: this.now?.artist || '', line: '', next: '' }); } $('#lyricMini').textContent = this.now ? (this.status || `♪ ${this.now.title}`) : '🎤 歌词：在 YouTube Music 放歌就会显示'; return; }
    const p = this.pos(), i = this.index(p);
    const L = this.lines[i], next = this.lines[i + 1];
    // 把“现在唱到哪一句”送给手机、平板（它们的播放画面也显示歌词）
    const sig = `${this.now?.title}|${i}|${this.lines.length}`;
    if (sig !== this.sentSig) { this.sentSig = sig; this.host.shareLyric?.({ title: this.now?.title || '', artist: this.now?.artist || '', line: L ? L.text || '♪' : '', next: next ? next.text || '' : '' }); }
    $('#lyricMini').textContent = L ? `🎤 ${L.text || '♪'}` : `♪ ${this.now?.title || ''}`;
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
