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
// ---------- 听歌对位置（只在找不到带时间的歌词时用）----------
// 电脑在浏览器里跑免费的语音识别（Whisper，开源模型，从 Hugging Face 下载一次后存在浏览器里，不用账号），
// 听抓到的声音里唱了什么字，找出是歌词的哪一句，就把那一句对准到那个时间。只是“复制一份”来听，不碰播放的声音。
const ASR_WORKER = `
import { pipeline, env } from 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.8.1';
env.allowLocalModels = false;
let asr = null, loading = null, gpu = false;
const say = (m) => self.postMessage(m);
async function load() {
  const prog = (p) => { if (p.status === 'progress' && p.total > 1e6) say({ prog: Math.round(p.progress || 0), file: p.file }); };
  if (self.navigator?.gpu) {
    try {
      asr = await pipeline('automatic-speech-recognition', 'onnx-community/whisper-base', { device: 'webgpu', dtype: { encoder_model: 'fp32', decoder_model_merged: 'q4' }, progress_callback: prog });
      gpu = true; return;
    } catch (e) { say({ warn: String(e && e.message || e) }); }
  }
  asr = await pipeline('automatic-speech-recognition', 'onnx-community/whisper-tiny', { device: 'wasm', dtype: 'q8', progress_callback: prog });
}
self.onmessage = async (e) => {
  const m = e.data;
  try {
    if (!asr) { loading ||= load(); await loading; say({ ready: true, gpu }); }
    if (!m.audio) return;
    const t0 = performance.now();
    const out = await asr(m.audio, { return_timestamps: true, language: m.lang || null, task: 'transcribe' });
    say({ id: m.id, chunks: (out.chunks || [{ text: out.text, timestamp: [0, null] }]).map((c) => ({ text: c.text, s: c.timestamp?.[0] ?? 0 })), ms: Math.round(performance.now() - t0) });
  } catch (err) { say({ id: m.id, err: String(err && err.message || err) }); }
};
`;
// 常见繁体 → 简体（只用来比对歌词，不改显示）：识别出来的字和歌词一个繁一个简也对得上
const T2S = (() => { const a = '們这這这個个來来說说時时會会對对開开關关無无與与為为讓让從从點点愛爱夢梦讀读聽听見见經经過过還还裡里裏里麼么樣样嗎吗氣气東东車车電电話话問问間间門门長长頭头戀恋戲戏隻只傷伤淚泪憶忆歲岁錯错離离難难願愿實实現现發发給给終终歡欢樂乐寫写習习飛飞風风雲云燈灯陽阳鳥鸟溫温塵尘遠远邊边誰谁該该認认識识謝谢動动聲声夠够號号歸归處处帶带誤误響响語语詞词變变數数歷历億亿緣缘線线紅红綠绿藍蓝結结絕绝總总雙双獨独憂忧傳传輕轻書书筆笔畫画斷断舊旧鐘钟遺遗戰战擁拥驚惊顏颜隨随沒没麗丽漸渐靜静鬧闹盡尽齊齐興兴慣惯餘余腦脑體体須须證证試试貝贝賣卖買买錢钱張张機机場场師师學学員员決决參参憐怜寶宝選选擇择樹树葉叶華华萬万嘆叹憑凭陣阵稱称鬆松題题顯显類类聞闻銀银鐵铁讚赞喚唤墜坠執执圍围園园團团圓圆應应獲获靈灵熱热燒烧煙烟燭烛輪轮轉转達达適适遙遥違违運运連连進进遊游隱隐陰阴際际雖虽雜杂霧雾飄飘馬马騙骗髮发鬥斗魚鱼鮮鲜鳴鸣黃黄龍龙親亲憶忆嚮向準准緊紧擔担徬彷誘诱憾憾錯错淺浅涼凉濕湿滿满漫漫遲迟陌陌將将愛爱'; const m = new Map(); for (let i = 0; i + 1 < a.length; i += 2) m.set(a[i], a[i + 1]); return m; })();
function normTxt(s) {
  return [...String(s || '').toLowerCase().normalize('NFKC')].map((c) => T2S.get(c) || c).join('').replace(/[^\p{L}\p{N}]/gu, '');
}
// 两段字有多像（0–1）：相邻两个字为一组，看有几组相同
function similar(a, b) {
  if (!a || !b) return 0;
  const grams = (s) => { const m = new Map(); if (s.length === 1) m.set(s, 1); for (let i = 0; i + 1 < s.length; i++) { const g = s.slice(i, i + 2); m.set(g, (m.get(g) || 0) + 1); } return m; };
  const A = grams(a), B = grams(b); let both = 0, na = 0, nb = 0;
  for (const v of A.values()) na += v; for (const v of B.values()) nb += v;
  for (const [g, v] of A) both += Math.min(v, B.get(g) || 0);
  return (2 * both) / (na + nb || 1);
}
const WHISPER_LANG = { 'zh-CN': 'chinese', 'zh-TW': 'chinese', ja: 'japanese', ko: 'korean' };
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
    this.host = host; this.now = null; this.key = ''; this.lines = []; this.mode = null; this.status = ''; this.offset = 0; this.anchors = new Map(); this.userAnch = new Set(); this.asrHits = 0;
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
    $('#lyListen').onclick = () => { store.set('sm3-ly-listen', !this.listenOn()); this.asrNote = ''; this.showFine(); this.showMode(); };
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
  showMode() {
    const lag = Math.round(this.delay()), est = this.mode === 'estimated';
    document.querySelector('#lyMode').textContent = [this.mode === 'synced' ? '同步歌词 · LRCLIB' : est ? '没有带时间的歌词：估计时间 · 点正在唱的那一句可以校正' : '', this.mode && lag ? `已对齐你听到的声音（晚 ${(lag / 1000).toFixed(2)} 秒）` : '', est && this.listenOn() ? (this.host.cap?.running ? this.asrNote || '🎧 听歌对位置：等歌声' : '🎧 共享声音后会听歌对位置') : '', this.trNote].filter(Boolean).join(' · ');
    const b = document.querySelector('#lyListen'); b.hidden = !est; b.textContent = `🎧 听歌对位置：${this.listenOn() ? '开' : '关'}`;
  },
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
    this.lines = []; this.tr = null; this.trNote = ''; this.mode = null; this.offset = 0; this.anchors = new Map(); this.userAnch = new Set(); this.asrHits = 0; this.abuf = null; this.asrPending = null; this.asrNote = this.worker ? '🎧 听歌对位置中' : ''; this.cur = -2;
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
  // ---------- 听歌对位置 ----------
  listenOn() { return store.get('sm3-ly-listen', true); },
  asrWanted() { return this.mode === 'estimated' && this.lines.length > 2 && this.listenOn() && !!this.host.cap?.running && !!this.now && !this.now.paused; },
  // 抓到的声音某个时刻（控制端时间）＝ YouTube Music 的第几秒
  mediaAt(tsHost) {
    const n = this.now, wall = tsHost + (Date.now() - performance.now());
    return n.pos + ((wall - CAP_LAT - n.t) / 1000) * (n.rate || 1);
  },
  // 每 20ms 收到一段电脑声音（复制一份）：变成 16kHz 单声道，滤掉低音（鼓、贝斯），凑满 8 秒交给识别
  feed(ts, L, R) {
    if (!this.asrWanted()) { this.abuf = null; return; }
    let b = this.abuf;
    if (!b || b.key !== this.key || Math.abs(ts - b.next) > 30) b = this.abuf = { key: this.key, t0: ts, parts: [], n: 0, hx: 0, hy: 0 };
    const out = new Float32Array(L.length / 3), a = 0.954; // 一阶高通约 120Hz
    for (let i = 0, k = 0; k < out.length; i += 3, k++) {
      const x = (L[i] + R[i] + L[i + 1] + R[i + 1] + L[i + 2] + R[i + 2]) / 6;
      b.hy = a * (b.hy + x - b.hx); b.hx = x; out[k] = b.hy;
    }
    b.parts.push(out); b.n += out.length; b.next = ts + (L.length / 48000) * 1000;
    if (b.n < 16000 * 8) return;
    const all = new Float32Array(b.n); let o = 0; for (const p of b.parts) { all.set(p, o); o += p.length; }
    this.asrSend(all, this.mediaAt(b.t0));
    // 留最后 2 秒（跨在两段中间的那句也听得到）
    const keep = all.slice(all.length - 32000);
    b.parts = [keep]; b.n = keep.length; b.t0 = b.next - 2000;
  },
  asrSend(audio, M0) {
    if (!this.worker) {
      try {
        this.worker = new Worker(URL.createObjectURL(new Blob([ASR_WORKER], { type: 'text/javascript' })), { type: 'module' });
        this.worker.onmessage = (e) => this.asrMsg(e.data);
        this.worker.onerror = () => { this.asrNote = '⚠️ 听歌识别载入失败'; this.showMode(); };
        this.asrNote = '🎧 第一次用：正在下载听歌识别模型…'; this.showMode();
      } catch { this.asrNote = '⚠️ 这个浏览器跑不了听歌识别'; this.showMode(); return; }
    }
    const job = { id: (this.asrId = (this.asrId || 0) + 1), key: this.key, M0, audio, lang: WHISPER_LANG[guessLang(this.lines.map((l) => l.text).filter(Boolean))] || null };
    if (this.asrBusy) { this.asrPending = job; return; } // 电脑忙不过来：只留最新那段
    this.asrRun(job);
  },
  asrRun(job) {
    this.asrBusy = job; this.asrPending = null;
    this.worker.postMessage({ id: job.id, audio: job.audio, lang: job.lang }, [job.audio.buffer]);
  },
  asrMsg(m) {
    if (m.prog !== undefined) { this.asrNote = `🎧 下载听歌识别模型 ${m.prog}%（只要下载一次）`; this.showMode(); return; }
    if (m.ready) { this.asrNote = `🎧 听歌对位置中${m.gpu ? '' : '（电脑没有显卡加速，用小模型，比较不准）'}`; this.showMode(); return; }
    if (m.warn) return;
    const job = this.asrBusy; this.asrBusy = null;
    if (this.asrPending) this.asrRun(this.asrPending);
    if (!job || m.id !== job.id) return;
    if (m.err) { this.asrNote = '⚠️ 听歌识别出错：' + m.err.slice(0, 60); this.showMode(); return; }
    this.asrLast = (m.chunks || []).map((c) => c.text).join(' ').trim();
    if (job.key !== this.key || this.mode !== 'estimated') return;
    let hit = 0;
    for (const c of m.chunks || []) if (this.asrMatch(normTxt(c.text), job.M0 + (c.s || 0))) hit++;
    if (hit) { this.asrHits += hit; this.cur = -2; this.tick(); }
    this.asrNote = `🎧 听歌对位置中 · 已对上 ${this.asrHits} 次`; this.showMode();
  },
  // 听到的一段字 → 歌词的哪一句（也比对“这句+下一句”，因为一段可能跨两句）。重复的副歌：选时间最接近目前位置的那一句
  asrMatch(t, M) {
    if (t.length < 3) return false;
    const L = this.lines.map((l) => normTxt(l.text));
    const cand = [];
    for (let i = 0; i < L.length; i++) {
      if (!L[i]) continue;
      let sc = similar(t, L[i]);
      if (L[i + 1]) sc = Math.max(sc, similar(t, L[i] + L[i + 1]) * 0.97);
      if (t.length > L[i].length * 1.6 && L[i + 1]) sc = Math.max(sc, similar(t, L[i] + L[i + 1] + (L[i + 2] || '')) * 0.95);
      cand.push([i, sc]);
    }
    const best = Math.max(0, ...cand.map((c) => c[1])), need = t.length < 6 ? 0.72 : 0.5;
    if (best < need) return false;
    const close = cand.filter((c) => c[1] >= best - 0.08).sort((a, b) => Math.abs(this.lines[a[0]].t - (M + this.offset)) - Math.abs(this.lines[b[0]].t - (M + this.offset)));
    return this.addAnchor(close[0][0], M + this.offset, false);
  },
  // 记下对准点（第几句 ↔ 歌的第几秒）。前后矛盾的旧对准点拿掉（你自己点的不拿掉，跟你点的矛盾就不要这次的）
  addAnchor(i, v, user) {
    for (const [k, x] of this.anchors) {
      if (k === i) continue;
      const bad = (k < i && x >= v - 0.3) || (k > i && x <= v + 0.3);
      if (!bad) continue;
      if (this.userAnch.has(k) && !user) return false;
      this.anchors.delete(k); this.userAnch.delete(k);
    }
    if (!user && this.userAnch.has(i)) return false;
    this.anchors.set(i, v); if (user) this.userAnch.add(i);
    this.applyAnchors();
    return true;
  },
  applyAnchors() {
    const an = [...this.anchors].map(([k, v]) => [this.lines[k].est, v]).sort((a, b) => a[0] - b[0]);
    if (!an.length) return;
    for (const l of this.lines) {
      const e = l.est;
      if (an.length === 1) { l.t = e + (an[0][1] - an[0][0]); continue; }
      let a = an[0], b = an[1];
      for (let k = 0; k < an.length - 1; k++) if (e >= an[k][0]) { a = an[k]; b = an[k + 1]; }
      const slope = b[0] !== a[0] ? (b[1] - a[1]) / (b[0] - a[0]) : 1;
      l.t = a[1] + (e - a[0]) * Math.max(0.5, Math.min(2, slope));
    }
  },
  // 估计时间的歌词：点“正在唱的这一句”当作对准点；点越多句越准（对准点之间线性调整）
  tapLine(i) {
    const L = this.lines[i]; if (!L) return;
    // 同步歌词的时间本来就是准的：点了不改时间（以前点一下会整首移动，还会“学起来”套用到之后每首，容易越弄越不准）
    if (this.mode === 'synced') return;
    // 估计时间的歌词：记下对准点（第几句 ↔ 现在的时间），对准点之间按比例调整
    this.addAnchor(i, this.pos(), true);
    this.cur = -2; this.tick(true);
  },
  index(p) { let k = -1; for (let i = 0; i < this.lines.length; i++) { if (this.lines[i].t <= p) k = i; else break; } return k; },
  renderAll() {
    const esc = (s) => String(s).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
    const n = this.now, $ = (s) => document.querySelector(s);
    const ext = !!document.documentElement.dataset.smExt;
    $('#lyTitle').textContent = n ? n.title : '还没有播放 YouTube Music';
    $('#lyArtist').textContent = n ? n.artist : (ext ? '在 YouTube Music 放一首歌' : '要先安装 SoundMesh 扩展（1.4 版以上），才能读到 YouTube Music 正在放的歌');
    this.showMode(); this.showFine();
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
