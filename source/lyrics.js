// 逐字卡拉 OK 歌词（只在电脑控制端找歌词；平板、手机显示同一句）：
// SoundMesh 扩展读出 YouTube Music 正在放的歌和进度，然后依次找：
//   1. 你自己导入的歌词  2. AMLL 歌词库（公有领域，真逐字）  3. LRCLIB 的逐字版本
//   4. LRCLIB 逐句同步（字的快慢用估计的）  5. YouTube Music 或 LRCLIB 的纯文字（整首估计，可点一句校正）
// 对齐方法：YouTube Music 回报“现在放到第几秒”，但你听到的声音要晚一段时间才出来
// （电脑抓声音 → 缓冲 → 每台设备的延迟 → 喇叭/蓝牙实际出声 → 传到你耳朵）。歌词用“你听到的”那一秒，
// 每台的实际出声延迟用校准时量到的（host.heardDelay）。暂停时缓冲里的声音还会继续放完，歌词也跟着放完再停。
// 翻译：歌词不是你选的语言就逐句翻译（Google 翻译的免费服务，只送歌词文字；连不上就改用 Chrome 内建的离线翻译）。
import { stage } from './stage.js';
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

// 同一首歌常见的不同写法：「周杰伦【晴天】MV」「歌手 - 歌名」「晴天 (Sunny Day)」
function titleVariants(raw, artist) {
  const c = cleanTitle(raw), out = [c], add = (v) => { v = (v || '').trim(); if (v && normTxt(v) !== normTxt(artist) && !out.some((x) => normTxt(x) === normTxt(v))) out.push(v); };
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
        this.list.push({ file: o.rawLyricFile, names: (m.musicName || []).map(normTxt), raw: (m.musicName || []).join(' '), artists: (m.artists || []).map(normTxt).filter(Boolean) });
      } catch {}
      return this.list;
    })());
  },
  async find(titles, artist, dur, rawTitle) {
    const T = titles.map(normTxt).filter(Boolean), A = String(artist).split(/,|&|、|\/|;| x | X /).map(normTxt).filter(Boolean);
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

// 核对版本：歌词库的逐字歌词不写“是哪个版本”，YouTube Music 放的可能是片头长短不同的 MV。
// 拿长度吻合的 LRCLIB 逐句歌词当尺：同一句歌词在两边差几秒？大家都差一样多＝只是片头不同，整首平移；差得乱七八糟＝不是同一个版本
export function checkVersion(words, ref) {
  const R = ref.map((l) => [l.t, normTxt(l.text)]).filter((x) => x[1].length >= 3), ds = [];
  let n = 0;
  for (const l of words) {
    const t = normTxt(l.text); if (t.length < 3) continue;
    const m = R.filter((r) => r[1] === t || (Math.min(r[1].length, t.length) >= 5 && (r[1].includes(t) || t.includes(r[1]) || similar(r[1], t) > 0.8)));
    if (m.length) { n++; for (const r of m) ds.push(r[0] - l.t); }
  }
  if (n < 4) return { ok: R.length >= 6 && words.length >= 6 ? false : null, n, agree: 0 }; // 两边都有很多句却对不到＝不是同一首
  let best = []; for (const d of ds) { const g = ds.filter((x) => Math.abs(x - d) <= 0.5); if (g.length > best.length) best = g; }
  const shift = median(best);
  return { ok: best.length >= Math.max(3, n * 0.5), shift: Math.abs(shift) > 0.4 ? shift : 0, n, agree: best.length }; // 0.4 秒内是两边标得不一样细，相信逐字的
}
const shiftLines = (L, d) => { if (d) for (const l of L) { l.t += d; if (Number.isFinite(l.end)) l.end += d; for (const w of l.words || []) { w.t += d; w.end += d; } } return L; };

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
    $('#lyReload').onclick = () => { if (this.now) { try { localStorage.removeItem('sm2-lyf-' + this.key); } catch {} this.key = ''; this.onNow(this.now); } };
    $('#lyImport').onclick = () => $('#lyFile').click();
    $('#lyFile').onchange = async (e) => { const f = e.target.files[0]; e.target.value = ''; if (f) this.importText(await f.text()); };
    const sel = $('#lyLang');
    sel.innerHTML = LANGS.map(([v, t]) => `<option value="${v}">🌐 ${t}</option>`).join('');
    sel.value = this.lang();
    sel.onchange = () => { store.set('sm3-ly-lang', sel.value); this.translate(); };
    $('#lyFine').onclick = () => { store.set('sm3-ly-fine', 0); stage.resync(); this.tick(); this.showFine(); };
    try { localStorage.removeItem('sm2-ly-bias'); } catch {} // 旧版“学起来”的偏移：可能是点歌词不小心学到的，不再用
    $('#lyListen').onclick = () => { store.set('sm3-ly-listen', !this.listenOn()); this.asrNote = ''; this.showFine(); this.showMode(); };
    setInterval(() => this.tick(), 250);
    stage.init({
      clock: () => this.now && { t: this.pos(), playing: this.playing(), rate: this.now.rate || 1 },
      song: () => this.now && { dur: this.now.dur, pos: this.pos() - this.offset - (this.mode === 'synced' ? this.fine() : 0) },
      ctl: (cmd, val) => this.ctl(cmd, val), canCtl: () => this.canCtl(),
      noCtl: () => toast('要把 SoundMesh 扩展更新到 1.5 版，才能在这里切歌、暂停'),
      bars: (n) => this.bars(n), tap: (i) => this.tapLine(i),
      empty: () => this.status || (this.now ? '' : document.documentElement.dataset.smExt ? '放一首歌就会自动显示歌词' : '需要 SoundMesh 扩展'),
      info: () => ({ 来源: `${this.src || '-'}`, currentTime: this.now ? `${this.now.pos.toFixed(3)}s（${Date.now() - this.now.t} ms 前）` : '-', 扣掉延迟: `${Math.round(this.delay())} ms`, offset: `${(this.offset + this.fine()).toFixed(2)}s`, 扩展: document.documentElement.dataset.smExt || '没装' }),
    });
    window.smLyrics = this;
    this.renderAll();
  },
  open(on) { stage.open(on); },
  // 暂停后缓冲里的声音还会放完，歌词也跟着走完才停；超过 5 秒没收到进度（分页关了）就当作停住
  playing() { const n = this.now; if (!n) return false; const age = Date.now() - n.t; return n.paused ? age < this.delay() : age < 5000; },
  canCtl() { return parseFloat(document.documentElement.dataset.smExt || 0) >= 1.5 && !!this.now; },
  ctl(cmd, val) { if (this.canCtl()) window.postMessage({ __soundmesh: 'playerCtl', cmd, val }, location.origin); },
  // 声音的大小（每 20ms 一格），画波形用：显示“你现在听到的”那一段，不是电脑刚抓到的
  level(ts, L) { let m = 0; for (let i = 0; i < L.length; i += 8) m = Math.max(m, Math.abs(L[i])); (this.env ||= []).push([ts, m]); if (this.env.length > 200) this.env.shift(); },
  bars(n) {
    if (!this.host.cap?.running || !this.env?.length) return null;
    const end = performance.now() - this.delay(), out = new Float32Array(n);
    for (const [ts, v] of this.env) { const k = n - 1 - Math.floor((end - ts) / 40); if (k >= 0 && k < n) out[k] = Math.max(out[k], v); }
    return out;
  },
  onNow(n) {
    const old = this.now; this.now = n;
    if (!old || old.title !== n.title || old.artist !== n.artist || old.cover !== n.cover) { stage.setSong(n); this.songSig = null; }
    const key = `${cleanTitle(n.title).toLowerCase()}|${firstArtist(n.artist).toLowerCase()}`;
    if (key !== this.key && n.title) { this.key = key; this.load(n, key); }
  },
  lang() { return store.get('sm3-ly-lang', 'zh-CN'); },
  // 手动微调（秒，正数＝歌词早一点）：套用到每一首，留着当后备；正常不需要调
  fine() { return store.get('sm3-ly-fine', 0); },
  showMode() {
    const lag = Math.round(this.delay()), est = this.mode === 'estimated';
    document.querySelector('#lyMode').textContent = [this.mode === 'synced' ? `${this.wordly ? '✨ 逐字同步' : '逐行同步（这首没有逐字时间）'} · ${this.src}` : est ? '没有带时间的歌词：估计时间 · 点正在唱的那一句可以校正' : '', this.mode && lag ? `已对齐你听到的声音（晚 ${(lag / 1000).toFixed(2)} 秒）` : '', est && this.listenOn() ? (this.host.cap?.running ? this.asrNote || '🎧 听歌对位置：等歌声' : '🎧 共享声音后会听歌对位置') : '', this.trNote].filter(Boolean).join(' · ');
    const b = document.querySelector('#lyListen'); b.hidden = !est; b.textContent = `🎧 听歌对位置：${this.listenOn() ? '开' : '关'}`;
  },
  showFine() { const f = this.fine(), el = document.querySelector('#lyFine'); el.textContent = f ? `微调 ${f > 0 ? '+' : ''}${f.toFixed(2)} 秒 ✕` : '微调 0'; el.title = f ? '点一下归零' : ''; },
  adjust(delta) {
    if (this.mode === 'synced') store.set('sm3-ly-fine', Math.round(Math.max(-3, Math.min(3, this.fine() + delta)) * 100) / 100);
    else this.offset += delta;
    this.showFine(); stage.resync(); this.tick();
  },
  // 声音从电脑抓到 → 你听到，一共晚几毫秒（没在共享声音时＝0，你直接听 YouTube Music）
  delay() { return this.host.cap?.running ? this.host.heardDelay() + CAP_LAT : 0; },
  // 换到下一句会提早 0.3 秒（让你先看到要唱什么）；字的填色则完全照声音，不提早
  LEAD: 0.3,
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
  // 设好歌词：补齐每个字的时间，记下来源
  use(lines, mode, src) {
    this.lines = fillWords(lines); this.mode = mode; this.src = src; this.status = '';
    // 检查有没有真的拿到字级时间：没有就整句亮（逐行），并写进 console，不静默失效
    const sung = this.lines.filter((l) => l.text), real = sung.filter((l) => l.real).length;
    this.wordly = real > sung.length / 2;
    const say = `[歌词] ${this.now?.title || ''}｜来源 ${src}｜共 ${sung.length} 行，有字级时间 ${real} 行、${sung.reduce((a, l) => a + (l.real ? l.words.length : 0), 0)} 个字`;
    if (!sung.length) console.warn(say + ' → 空歌词'); else if (!real) console.warn(say + ' → 没有字级时间，自动降级为逐行高亮'); else console.info(say + (real < sung.length ? ' → 没有字级时间的行用逐行高亮' : ' → 逐字高亮'));
    this.retime(); this.renderAll(); this.translate();
  },
  // 每一句什么时候换上来：提早 0.3 秒，但不会打断还没唱完的上一句
  retime() { this.lines.forEach((l, i) => { const prev = this.lines[i - 1]; l.show = Math.max(l.t - this.LEAD, Math.min(prev?.end ?? -1e9, l.t)); }); },
  importText(txt) {
    const L = parseAny(txt);
    if (!L.length) { this.status = '⚠️ 这个文件读不出歌词时间（支持 .lrc、增强 LRC、.ttml、.json、.yaml）'; if (!this.lines.length) this.renderAll(); else document.querySelector('#lyMode').textContent = this.status; return false; }
    if (this.key) try { localStorage.setItem('sm2-lyf-' + this.key, txt); } catch {}
    this.offset = 0; this.loose = false; this.anchors = new Map(); this.userAnch = new Set(); this.key ||= 'import'; this.use(L, 'synced', '你导入的歌词');
    return true;
  },
  async load(n, key) {
    this.lines = []; this.tr = null; this.trNote = ''; this.mode = null; this.offset = 0; this.anchors = new Map(); this.userAnch = new Set(); this.asrHits = 0; this.abuf = null; this.asrPending = null; this.asrNote = this.worker ? '🎧 听歌对位置中' : ''; this.cur = -2; this.src = ''; this.loose = false; this.wordly = false;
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
    if (A) {
      const ref = synced(3), v = ref ? checkVersion(A, parseLrc(ref.syncedLyrics)) : { ok: null };
      if (v.ok === false) console.warn(`[歌词] AMLL 逐字歌词跟这个版本对不上（${v.n} 行里只有 ${v.agree} 行一致），不用`);
      else {
        if (v.ok === null) { console.warn('[歌词] 没有第二份歌词可以核对版本：如果整首都偏，点正在唱的那句就能对准'); this.loose = true; }
        else if (v.shift) console.info(`[歌词] 片头长度不同，整首平移 ${v.shift.toFixed(2)} 秒（${v.agree}/${v.n} 行一致）`);
        return this.use(shiftLines(A, v.shift || 0), 'synced', `AMLL 歌词库${v.shift ? `（已平移 ${v.shift > 0 ? '+' : ''}${v.shift.toFixed(1)} 秒）` : ''}${v.ok === null ? ' · 整首偏了就点正在唱的那句' : ''}`);
      }
    }
    if (words) return this.use(words, 'synced', 'LRCLIB');
    if (this.lines.length) return;
    if (noVocal) { this.status = '🎵 纯音乐（没有歌词）'; this.renderAll(); return; }
    // 只有长度差一点的版本（例如 MV 多了片头）：先用，提醒可以点一句对准
    const loose = synced(15);
    if (loose) { this.loose = true; return this.use(parseLrc(loose.syncedLyrics), 'synced', `LRCLIB · 版本长度差 ${Math.round(near(loose))} 秒，不准就点正在唱的那句`); }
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
    if (hit) { this.asrHits += hit; stage.resync(); this.tick(); }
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
    fillWords(this.lines); this.retime();
  },
  // 估计时间的歌词：点“正在唱的这一句”当作对准点；点越多句越准（对准点之间线性调整）
  tapLine(i) {
    const L = this.lines[i]; if (!L) return;
    // 同步歌词的时间本来就是准的：点了不改时间（以前点一下会整首移动，还会“学起来”套用到之后每首，容易越弄越不准）
    // 例外：版本长度不同（片头长短不一样）的，只移动这一首
    if (this.mode === 'synced') { if (this.loose) { this.offset += L.t - this.pos(); stage.resync(); this.tick(); } return; }
    // 估计时间的歌词：记下对准点（第几句 ↔ 现在的时间），对准点之间按比例调整
    this.addAnchor(i, this.pos(), true);
    stage.resync(); this.tick();
  },
  index(p) { let k = -1; for (let i = 0; i < this.lines.length; i++) { if (this.lines[i].show <= p) k = i; else break; } return k; },
  renderAll() {
    const n = this.now, ext = !!document.documentElement.dataset.smExt;
    stage.setSong(n || { title: '还没有播放 YouTube Music', artist: ext ? '在 YouTube Music 放一首歌' : '要先安装 SoundMesh 扩展，才能读到 YouTube Music 正在放的歌' });
    this.showMode(); this.showFine();
    stage.setLines(this.lines, this.tr, this.mode === 'synced' && !this.loose);
    this.songSig = null; this.tick();
  },
  // 每 0.25 秒：把歌词和播放进度送给手机、平板，更新主画面那一行小字。填色由 stage 每一帧自己算
  tick() {
    const $ = (s) => document.querySelector(s), n = this.now;
    if (!this.lines.length) $('#lyricMini').textContent = n ? (this.status || `♪ ${n.title}`) : '🎤 歌词：在 YouTube Music 放歌就会显示';
    if (!n) return;
    const p = this.pos(), clk = performance.now(), on = this.playing(), rate = n.rate || 1;
    // 整首歌词只在换歌、换歌词、点了校正时送一次
    const ls = this.lines, songSig = `${this.key}|${ls.length}|${ls.reduce((x, l) => x + l.show, 0).toFixed(2)}|${this.src}|${this.tr ? 1 : 0}|${n.cover || ''}|${this.status}`;
    let force = false;
    if (songSig !== this.songSig) {
      this.songSig = songSig; force = true;
      const f = (x) => Math.round(x * 1000) / 1000;
      this.host.shareSong?.({ title: n.title, artist: n.artist, cover: n.cover || '', status: this.status, mode: $('#lyMode').textContent.split(' · ')[0], tr: this.tr, lines: ls.map((l) => [f(l.t), f(l.end), f(l.show), l.text, l.real ? l.words.map((w) => [f(w.t), f(w.end), w.text, w.sp ? 1 : 0]) : 0]) });
    }
    // 进度：跟上次送出的往前推，差超过 40 毫秒（拖动、暂停、倍速、微调、延迟改变）才再送
    const an = this.an, moved = force || !an || an.on !== on || an.rate !== rate || an.can !== this.canCtl() || Math.abs(p - (an.p + (on ? ((clk - an.clk) / 1000) * rate : 0))) > 0.04;
    if (moved) { this.an = { p, clk, on, rate, can: this.canCtl() }; this.host.shareTime?.({ p, at: clk, on, rate, dur: n.dur, off: this.offset + (this.mode === 'synced' ? this.fine() : 0), can: this.canCtl() }); }
    if (!ls.length) return;
    const i = this.index(p), L = ls[i];
    $('#lyricMini').textContent = L ? `🎤 ${L.text || '♪'}${this.tr?.[i] ? '　' + this.tr[i] : ''}` : `♪ ${n.title || ''}`;
  },
};
