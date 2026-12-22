import { FFT } from "./fft.js";
// 麦克风自动校准：每台设备在指定时刻播放一段扫频“啾”声，听众位的麦克风录下来，
// 用互相关找出每台设备实际出声的时间，算出各自的固定延迟差。

const CHIRP_SEC = 0.05;

// 宽频“啾”：1kHz → 12kHz。频带越宽，峰越尖，定位越准（手机小喇叭也放得出来）
export function makeChirp(sr) {
  const n = Math.round(sr * CHIRP_SEC), out = new Float32Array(n);
  const f0 = 1000, f1 = Math.min(10800, sr * 0.45), T = CHIRP_SEC; // 上限 10.8kHz：48k 播放、24k 录音时的形状完全一样
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    const w = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (n - 1)); // Hann 窗
    out[i] = Math.sin(2 * Math.PI * (f0 * t + ((f1 - f0) * t * t) / (2 * T))) * w;
  }
  return out;
}

const REC_WORKLET = `
class Rec extends AudioWorkletProcessor {
  constructor() { super(); this.frame = 0; this.buf = new Float32Array(2048); this.i = 0; this.start = -1; }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    const len = ch ? ch.length : 128;
    for (let k = 0; k < len; k++) {
      if (this.start < 0) this.start = this.frame;
      this.buf[this.i++] = ch ? ch[k] : 0;
      this.frame++;
      if (this.i === this.buf.length) {
        this.port.postMessage({ end: this.frame, data: this.buf }, [this.buf.buffer]);
        this.buf = new Float32Array(2048); this.i = 0;
      }
    }
    return true;
  }
}
registerProcessor('sm-rec', Rec);`;

export class MicRecorder {
  constructor(ctx, clockNow, deviceId = '') { this.ctx = ctx; this.clockNow = clockNow; this.deviceId = deviceId; }
  async start() {
    const audio = { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1 };
    if (this.deviceId) audio.deviceId = { exact: this.deviceId };
    try { this.stream = await navigator.mediaDevices.getUserMedia({ audio }); }
    catch (e) {
      if (!this.deviceId) throw e;
      delete audio.deviceId; this.stream = await navigator.mediaDevices.getUserMedia({ audio }); // 选的麦克风拔掉了：用默认的
    }
    if (this.ctx.state !== 'running') await this.ctx.resume();
    if (!this.ctx.__smRec) {
      const url = URL.createObjectURL(new Blob([REC_WORKLET], { type: 'application/javascript' }));
      await this.ctx.audioWorklet.addModule(url);
      URL.revokeObjectURL(url);
      this.ctx.__smRec = true;
    }
    // 麦克风本身的输入延迟（录到的声音比实际晚这么多），之后从测量结果里扣掉，才能算出声音真正到达的时刻
    const st = this.stream.getAudioTracks()[0]?.getSettings?.() || {};
    this.inLat = Number.isFinite(st.latency) && st.latency > 0 && st.latency < 0.3 ? st.latency : (this.ctx.baseLatency || 0.01);
    this.src = this.ctx.createMediaStreamSource(this.stream);
    this.node = new AudioWorkletNode(this.ctx, 'sm-rec', { channelCount: 1, channelCountMode: 'explicit' });
    const mute = this.ctx.createGain(); mute.gain.value = 0;
    this.src.connect(this.node); this.node.connect(mute); mute.connect(this.ctx.destination);
    this.chunks = []; this.startHost = null; this.pairs = [];
    this.node.port.onmessage = (e) => {
      const { end, data } = e.data;
      // 每收到一段都记下“录到第几个采样点 ↔ 当时的控制端时间”，结束时用全部数据拟合（见 stop）
      const now = this.clockNow();
      if (this.startHost === null) this.startHost = now - (end / this.ctx.sampleRate) * 1000;
      this.pairs.push([end, now]);
      this.chunks.push(data);
    };
  }
  stop() {
    try { this.src.disconnect(); this.node.disconnect(); } catch {}
    this.stream.getTracks().forEach((t) => t.stop());
    const n = this.chunks.reduce((a, c) => a + c.length, 0), rec = new Float32Array(n);
    let o = 0; for (const c of this.chunks) { rec.set(c, o); o += c.length; }
    // 用整段录音拟合“采样点 → 时间”：斜率修正录音设备声卡时钟的快慢（十几秒可差约 1ms），
    // 截距取下包络（网页忙时消息只会晚到、不会早到），不再受第一段消息偶尔晚到的影响
    const sr = this.ctx.sampleRate, P = this.pairs, nominal = 1000 / sr;
    let startHost = this.startHost, out = rec;
    if (P.length >= 8) {
      // 每 1 秒只取“延迟最小”的那个点（消息只会晚到，最早到的那个最接近真实），再用这些点拟合直线
      const bins = new Map();
      for (const p of P) { const k = Math.floor(p[0] / sr); const q = bins.get(k); if (!q || p[1] - nominal * p[0] < q[1] - nominal * q[0]) bins.set(k, p); }
      const Q = bins.size >= 4 ? [...bins.values()] : P;
      const mx = Q.reduce((a, p) => a + p[0], 0) / Q.length, my = Q.reduce((a, p) => a + p[1], 0) / Q.length;
      let sxx = 0, sxy = 0; for (const [x, y] of Q) { sxx += (x - mx) ** 2; sxy += (x - mx) * (y - my); }
      let b = sxx ? sxy / sxx : nominal;
      const ratio = Math.min(1.0005, Math.max(0.9995, b / nominal)); b = nominal * ratio;
      startHost = Math.min(...P.map(([x, y]) => y - b * x));
      if (Math.abs(ratio - 1) > 2e-6) { // 重采样成“每个采样点正好 1/sr 秒（控制端时间）”
        // 第 j 个输出点 = 时间 startHost + j/sr → 原录音第 j/ratio 个采样点
        const m = Math.floor((rec.length - 1) * ratio); out = new Float32Array(m);
        for (let j = 0; j < m; j++) { const p = j / ratio, i = Math.floor(p), t = p - i; out[j] = rec[i] * (1 - t) + rec[i + 1] * t; }
      }
    }
    const res = { rec: out, sr, startHost, inLat: this.inLat || 0 };
    return typeof window !== 'undefined' && window.__smFakeMic ? window.__smFakeMic(res) : res; // 自动测试用（平时不存在）
  }
}

// slots: [{ did, at }]，at = 该设备“应该”在听众位被听到的控制端时间
// 返回每个 slot 的误差（毫秒，正数 = 实际比应有的晚）
// 做法：用 FFT 算互相关，再取“包络”（不会因为波形一正一负而跳半个周期），
// 找最早到达的那个峰（不是墙壁反射回来的），再用抛物线插值精确到不到 1 个采样点（约 0.02ms）
export function detectChirps({ rec, sr, startHost, inLat = 0 }, slots) {
  const tpl = makeChirp(sr), m = tpl.length;
  const before = Math.round(0.3 * sr), after = Math.round(0.6 * sr); // 往后多听一点：蓝牙音箱可能晚 0.5 秒
  let N = 1; while (N < before + after + m * 2) N <<= 1;
  const fft = new FFT(N);
  const tr = new Float64Array(N), ti = new Float64Array(N);
  for (let i = 0; i < m; i++) tr[i] = tpl[i];
  fft.run(tr, ti, false);
  return slots.map((s) => {
    const center = Math.round(((s.at - startHost) / 1000) * sr);
    const a = center - before, len = before + after + m;
    if (a < 0 || a + len > rec.length) return { ...s, ok: false };
    const re = new Float64Array(N), im = new Float64Array(N);
    for (let i = 0; i < len; i++) re[i] = rec[a + i];
    fft.run(re, im, false);
    // Y × conj(X)，只保留正频率（×2）→ 反变换后取模 = 互相关的包络
    for (let k = 0; k < N; k++) {
      if (k > N / 2) { re[k] = 0; im[k] = 0; continue; }
      const xr = tr[k], xi = -ti[k], yr = re[k], yi = im[k], w = k === 0 || k === N / 2 ? 1 : 2;
      re[k] = (yr * xr - yi * xi) * w; im[k] = (yr * xi + yi * xr) * w;
    }
    fft.run(re, im, true);
    const L = before + after, env = new Float64Array(L);
    let best = 0, bi = 0;
    for (let i = 0; i < L; i++) { env[i] = Math.hypot(re[i], im[i]); if (env[i] > best) { best = env[i]; bi = i; } }
    // 最早到达：最高峰之前 4ms 内，如果有一个超过最高峰 60% 的峰，那才是直达声（后面的是反射）
    let pk = bi;
    for (let i = Math.max(1, bi - Math.round(0.004 * sr)); i < bi; i++) {
      if (env[i] >= best * 0.6 && env[i] >= env[i - 1] && env[i] >= env[i + 1]) { pk = i; break; }
    }
    const y0 = env[pk - 1] || 0, y1 = env[pk], y2 = env[pk + 1] || 0, den = y0 - 2 * y1 + y2;
    const frac = den ? Math.max(-0.5, Math.min(0.5, (0.5 * (y0 - y2)) / den)) : 0;
    const sorted = Array.from(env).sort((x, y) => x - y);
    const noise = sorted[Math.floor(sorted.length * 0.5)] || 1e-12;
    const ratio = y1 / noise;
    const err = startHost + ((a + pk + frac) / sr) * 1000 - inLat * 1000 - s.at;
    return { ...s, err, ratio, ok: ratio > 8 };
  });
}

// 稳健的“代表值”：先取中位数，再把离中位数 0.5ms 以内的结果取平均（去掉偶尔的误判）
export function robustMean(arr) {
  const med = median(arr);
  if (med === null) return null;
  const near = arr.filter((v) => Math.abs(v - med) <= 0.5);
  return near.length ? near.reduce((a, b) => a + b, 0) / near.length : med;
}

export const median = (arr) => { const a = [...arr].sort((x, y) => x - y); return a.length ? (a.length % 2 ? a[(a.length - 1) / 2] : (a[a.length / 2 - 1] + a[a.length / 2]) / 2) : null; };

// ---------- 分工检查：分析每台设备单独出声时的频谱 ----------
// windows: [{ did, from, to }]（控制端时间），noiseWin: { from, to }（所有设备静音时的底噪）
export function analyzeWindows({ rec, sr, startHost }, windows, noiseWin) {
  const N = 2048, fft = new FFT(N), hann = new Float64Array(N);
  for (let i = 0; i < N; i++) hann[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N);
  const binHz = sr / N;
  const toIdx = (t) => Math.round(((t - startHost) / 1000) * sr);
  const feats = (from, to) => {
    const a = Math.max(0, toIdx(from)), b = Math.min(rec.length, toIdx(to));
    let low = 0, mid = 0, high = 0; const fe = [];
    const re = new Float64Array(N), im = new Float64Array(N);
    for (let s = a; s + N <= b; s += N / 2) {
      for (let i = 0; i < N; i++) { re[i] = rec[s + i] * hann[i]; im[i] = 0; }
      fft.run(re, im, false);
      let e = 0;
      for (let k = 1; k < N / 2; k++) {
        const f = k * binHz, p = re[k] * re[k] + im[k] * im[k];
        if (f < 200) low += p; else if (f < 2500) mid += p; else if (f < 10000) high += p;
        if (f < 10000) e += p;
      }
      fe.push(e);
    }
    const mean = fe.reduce((x, y) => x + y, 0) / (fe.length || 1);
    const sd = Math.sqrt(fe.reduce((x, y) => x + (y - mean) ** 2, 0) / (fe.length || 1));
    return { low, mid, high, total: low + mid + high, cv: mean ? sd / mean : 0 };
  };
  const noise = feats(noiseWin.from, noiseWin.to);
  return windows.map((w) => {
    const f = feats(w.from + 400, w.to - 150); // 去掉开头淡入和结尾
    // 减去底噪再算占比
    const clean = { low: Math.max(0, f.low - noise.low), mid: Math.max(0, f.mid - noise.mid), high: Math.max(0, f.high - noise.high) };
    const tot = clean.low + clean.mid + clean.high;
    const snr = 10 * Math.log10((f.total + 1e-12) / (noise.total + 1e-12));
    const share = tot > 0 ? { low: clean.low / tot, mid: clean.mid / tot, high: clean.high / tot } : { low: 0, mid: 0, high: 0 };
    let label;
    if (snr < 4) label = '几乎听不到';
    else if (f.cv > 0.9) label = '打击（鼓）为主'; // 能量一下一下忽大忽小
    else if (share.low > 0.55) label = '低音为主';
    else if (share.mid > 0.6) label = '人声/旋律（中频）为主';
    else if (share.high > 0.45) label = '高频为主';
    else label = '全频混合';
    return { did: w.did, snr, share, cv: f.cv, label };
  });
}

// ---------- 用正在播的音乐校准 ----------
// 先轻微低通再换到目标采样率（24kHz：对齐用足够，传输量小一半）
export function toRate(x, sr, out = 24000) {
  const f = new Float32Array(x.length);
  for (let i = 0; i < x.length; i++) f[i] = 0.25 * (x[i - 1] ?? x[i]) + 0.5 * x[i] + 0.25 * (x[i + 1] ?? x[i]);
  if (sr === out) return f;
  const k = sr / out, n = Math.floor((x.length - 1) / k), y = new Float32Array(n);
  for (let j = 0; j < n; j++) { const p = j * k, i = Math.floor(p), t = p - i; y[j] = f[i] * (1 - t) + f[i + 1] * t; }
  return y;
}

// GCC-PHAT：找出 y（录到的）在 x（原声）里的位置。返回最佳位移（可以是小数）和峰值清晰度
function gccPhat(y, x, maxLag, rate) {
  let N = 1; while (N < x.length + y.length) N <<= 1;
  const fft = new FFT(N);
  const yr = new Float64Array(N), yi = new Float64Array(N), xr = new Float64Array(N), xi = new Float64Array(N);
  for (let i = 0; i < y.length; i++) yr[i] = y[i];
  for (let i = 0; i < x.length; i++) xr[i] = x[i];
  fft.run(yr, yi, false); fft.run(xr, xi, false);
  const lo = Math.floor((200 / rate) * N), hi = Math.ceil((Math.min(9000, rate * 0.45) / rate) * N);
  for (let k = 0; k < N; k++) {
    const kk = k <= N / 2 ? k : N - k;
    // conj(Y)·X，再只留相位（PHAT）：对音乐这种能量集中在低频的信号，峰会变得很尖
    const r = yr[k] * xr[k] + yi[k] * xi[k], im = yr[k] * xi[k] - yi[k] * xr[k], m = Math.hypot(r, im);
    if (kk < lo || kk > hi || m < 1e-12) { yr[k] = 0; yi[k] = 0; } else { yr[k] = r / m; yi[k] = im / m; }
  }
  fft.run(yr, yi, true);
  let best = -Infinity, bi = 0;
  for (let k = 0; k <= maxLag; k++) if (yr[k] > best) { best = yr[k]; bi = k; }
  const vals = []; for (let k = 0; k <= maxLag; k++) vals.push(Math.abs(yr[k]));
  vals.sort((a, b) => a - b);
  const med = vals[vals.length >> 1] || 1e-12;
  // 第二高的峰（离最高峰 1ms 以外）：判断有没有别的声音（比如电脑本身在放原声）
  const guard = Math.round(rate * 0.001);
  let second = -Infinity, si = -1;
  for (let k = 0; k <= maxLag; k++) if (Math.abs(k - bi) > guard && yr[k] > second && yr[k] >= (yr[k - 1] ?? -Infinity) && yr[k] >= (yr[k + 1] ?? -Infinity)) { second = yr[k]; si = k; }
  const y0 = yr[bi - 1] ?? best, y2 = yr[bi + 1] ?? best, den = y0 - 2 * best + y2;
  const frac = den ? Math.max(-0.5, Math.min(0.5, (0.5 * (y0 - y2)) / den)) : 0;
  // 离最高峰 20ms 以外最高的峰：持续的长音、重复的节奏会在别的位置也有差不多高的峰（大范围搜索时就分不清哪个才对）
  const far20 = Math.round(rate * 0.02); let far = 0;
  for (let k = 0; k <= maxLag; k++) if (Math.abs(k - bi) > far20 && yr[k] > far) far = yr[k];
  // 第一个到达的峰：房间里墙壁的反射声可能比直达声还强，但一定比较晚到。
  // 反射晚到 → lag 较小（lag 越大代表越早到）。所以从最高峰往“更早”那一侧找，
  // 15ms 内只要有够高（≥ 最高峰 45%）的峰，就以最早的那个为准
  let fi = bi;
  const reach = Math.round(rate * 0.015), thr = best * 0.45;
  for (let k = Math.min(maxLag - 1, bi + reach); k > bi; k--) {
    if (yr[k] >= thr && yr[k] >= yr[k - 1] && yr[k] >= yr[k + 1]) { fi = k; break; }
  }
  const pk = yr[fi], z0 = yr[fi - 1] ?? pk, z2 = yr[fi + 1] ?? pk, dn = z0 - 2 * pk + z2;
  const ff = dn ? Math.max(-0.5, Math.min(0.5, (0.5 * (z0 - z2)) / dn)) : 0;
  return { lag: fi + ff, peakLag: bi + frac, far: far / best, clarity: best / med, second: second > 0 ? second / best : 0, secondLag: si };
}

// mic: { rec, sr, startHost, inLat }（rec 已经是 rate 采样率）
// windows: [{ did, a, b, expect }]：a~b 是这台设备单独出声的那段（控制端时间，毫秒），
//   expect = 预计“原声第 t 毫秒”会在 t + expect 被听到（= 缓冲 + 这台设备的总延迟 + 已知的真实延迟）
// getSrc(tsFrom, n, rate)：取原声（控制端时间轴）从 tsFrom 开始 n 个采样点
// 返回每台设备的“实际听到时刻 - 原声时间”（毫秒），以及清晰度和是否有别的声音
export function alignMusic(mic, windows, getSrc, rate, search) {
  return windows.map((w) => {
    const i0 = Math.round(((w.a - mic.startHost) / 1000) * rate), i1 = Math.round(((w.b - mic.startHost) / 1000) * rate);
    if (i0 < 0 || i1 > mic.rec.length || i1 - i0 < rate * 0.5) return { did: w.did, ok: false };
    const y = mic.rec.subarray(i0, i1);
    const S = search; // 往前后各搜索 S 毫秒
    const xFrom = w.a - w.expect - S, n = (i1 - i0) + Math.round(((2 * S) / 1000) * rate);
    const x = getSrc(xFrom, n, rate);
    if (!x) return { did: w.did, ok: false };
    let e2 = 0; for (const v of y) e2 += v * v;
    const maxLag = Math.round(((2 * S) / 1000) * rate);
    const g = gccPhat(y, x, maxLag, rate);
    // 分成三段各自比对：至少两段和整段结果一致（±1.5ms），才代表对到的是真的。
    // 单纯的音调、重复的节奏会产生很尖但每段都不一样的“假峰”；房间回音只会造成零点几毫秒的小差异
    const K = 3, seg = Math.floor(y.length / K), tol = 0.0015 * rate, segs = [];
    for (let s = 0; s < K; s++) {
      const gs = gccPhat(y.subarray(s * seg, (s + 1) * seg), x.subarray(s * seg, (s + 1) * seg + maxLag), maxLag, rate);
      segs.push(gs);
    }
    // 每段可能对到直达声、也可能对到反射声，两者都是真的对上了（假峰不会刚好落在这两个位置）
    const refs = [g.lag, g.peakLag], hit = (gs) => [gs.lag, gs.peakLag].some((l) => refs.some((r) => Math.abs(l - r) < tol));
    const near = segs.filter(hit).length;
    const agree = near >= 2;
    const spreadMs = (Math.max(...segs.map((q) => q.lag)) - Math.min(...segs.map((q) => q.lag))) / rate * 1000;
    // y[0]（时刻 a）对应原声 xFrom + lag/rate → 听到时刻 - 原声时间
    const offset = w.a - (xFrom + (g.lag / rate) * 1000) - (mic.inLat || 0) * 1000;
    const rms = Math.sqrt(e2 / y.length), quiet = rms < 0.0002; // 约 -74dB：关掉自动增益后耳机麦克风录到的音量本来就小
    // 一定要前后两半吻合（真的对上时一定一致；单纯的音调、重复的节奏会产生很尖但不一致的“假峰”），
    // 而且峰不能落在搜索范围的最边缘（那通常是真正的位置在范围外）
    const edge = g.lag < 2 || g.lag > maxLag - 2;
    // 最高峰必须“独一无二”：20ms 外还有差不多高的峰 → 可能差了一拍/一个音的周期，不采用
    const unique = g.far < 0.7; // 实测：真的对上 ≤ 0.6（回音很重的房间），差一个周期的假峰 ≥ 0.73
    const ok = !quiet && !edge && agree && unique && g.clarity > 9; // 实测：真的对上 ≥ 13，完全对不上 ≤ 7.5
    return { did: w.did, ok, offset, clarity: g.clarity, far: g.far, unique, agree, near, spreadMs, segs: segs.map((q) => (q.lag - g.lag) / rate * 1000), levelDb: Math.round(20 * Math.log10(rms + 1e-9)), other: g.second > 0.5 ? { ratio: g.second, ms: ((g.secondLag - g.lag) / rate) * 1000 } : null, quiet };
  });
}

// 找“很早就出现的同一份音乐”：比如电脑自己还在放原声（不经过 SoundMesh，所以比所有设备都早）
// 在 a~b 这段录音里，搜索“原声后 lagFrom~lagTo 毫秒”有没有清楚的相关峰
export function findEarlyCopy(mic, a, b, lagFrom, lagTo, getSrc, rate) {
  const i0 = Math.round(((a - mic.startHost) / 1000) * rate), i1 = Math.round(((b - mic.startHost) / 1000) * rate);
  if (i0 < 0 || i1 > mic.rec.length || i1 - i0 < rate * 0.5 || lagTo <= lagFrom) return null;
  const y = mic.rec.subarray(i0, i1);
  const x = getSrc(a - lagTo, (i1 - i0) + Math.round(((lagTo - lagFrom) / 1000) * rate), rate);
  if (!x) return null;
  const g = gccPhat(y, x, Math.round(((lagTo - lagFrom) / 1000) * rate), rate);
  return { found: g.clarity > 10, lagMs: lagTo - (g.lag / rate) * 1000, clarity: g.clarity };
}

// ---------- 测设备特长：扫频测每台设备能放多低、多高（只用来分配角色，不改音色） ----------
export const SWEEP_SEC = 2.0;

// 对数扫频 30Hz → 20kHz（每个八度停留时间相同，低音也测得准）
export function makeSweep(sr, amp = 0.5) {
  const n = Math.round(sr * SWEEP_SEC), out = new Float32Array(n);
  const f0 = 30, f1 = Math.min(20000, sr * 0.45), T = SWEEP_SEC, K = Math.log(f1 / f0);
  const fade = Math.round(sr * 0.04);
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    const ph = (2 * Math.PI * f0 * T / K) * (Math.exp((t / T) * K) - 1);
    const w = i < fade ? i / fade : i > n - fade ? (n - i) / fade : 1;
    out[i] = Math.sin(ph) * w * amp;
  }
  return out;
}

// 1/3 倍频程频带（25Hz–16kHz）
export const THIRD_OCT = (() => { const a = []; for (let k = -16; k <= 13; k++) a.push(1000 * 2 ** (k / 3)); return a; })();

// 一段信号的“能量谱”（Welch 平均，N 点，50% 重叠，汇总成每个频点的能量）
function energySpectrum(sig, a, b, fft, N, hann) {
  const out = new Float64Array(N / 2), re = new Float64Array(N), im = new Float64Array(N);
  for (let s = a; s < b; s += hann[0] === 1 ? N : N / 2) {
    for (let i = 0; i < N; i++) { const j = s + i, v = j < b && j >= 0 && j < sig.length ? sig[j] : 0; re[i] = v * hann[i]; im[i] = 0; }
    fft.run(re, im, false);
    for (let k = 0; k < N / 2; k++) out[k] += re[k] * re[k] + im[k] * im[k];
  }
  return out;
}

// windows: [{ did, at }]（扫频开始的控制端时间）；noise: { from, to }
// 返回每台设备在 1/3 倍频程各频带的响应（dB，相对值）和该频带是否听得清
export function analyzeResponse({ rec, sr, startHost }, windows, noise) {
  // 整段一次 FFT（扫频完整落在这段里，前后都是静音），每个频率被计入的分量完全一样，不会因为时间位置而偏差
  const idx = (t) => Math.round(((t - startHost) / 1000) * sr);
  const len = Math.round((SWEEP_SEC + 0.55) * sr); // 扫频长度 + 设备输出延迟/房间余响的余量
  let N = 1; while (N < len) N <<= 1;
  const fft = new FFT(N), ones = new Float64Array(N).fill(1);
  const whole = (sig, a, b) => energySpectrum(sig, a, b, fft, N, ones);
  const X = whole(makeSweep(sr), 0, len);
  // 底噪：用较短的一段估算，换算到同样长度
  const Nw = 8192, fftN = new FFT(Nw), hann = new Float64Array(Nw);
  for (let i = 0; i < Nw; i++) hann[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / Nw);
  const na = Math.max(0, idx(noise.from)), nb = Math.min(rec.length, idx(noise.to));
  const Nn0 = energySpectrum(rec, na, nb, fftN, Nw, hann), segs = Math.max(1, Math.ceil((nb - na) / (Nw / 2)));
  const Nn = new Float64Array(N / 2), ratio = N / Nw;
  for (let k = 0; k < N / 2; k++) Nn[k] = (Nn0[Math.min(Nw / 2 - 1, Math.floor(k / ratio))] / segs / 0.375) * (len / Nw) / ratio;
  const nScale = 1;
  const binHz = sr / N;
  return windows.map((w) => {
    const a = Math.max(0, idx(w.at) - Math.round(0.05 * sr));
    const Y = whole(rec, a, Math.min(rec.length, a + len));
    const bands = THIRD_OCT.map((fc) => {
      const lo = fc / 2 ** (1 / 6), hi = fc * 2 ** (1 / 6);
      let y = 0, x = 0, nz = 0;
      for (let k = Math.max(1, Math.floor(lo / binHz)); k <= Math.ceil(hi / binHz) && k < N / 2; k++) { y += Y[k]; x += X[k]; nz += Nn[k] * nScale; }
      const sig = Math.max(y - nz, 1e-20);
      return { f: fc, db: 10 * Math.log10(sig / Math.max(x, 1e-20)), snr: 10 * Math.log10((y + 1e-20) / (nz + 1e-20)) };
    });
    return { did: w.did, bands };
  });
}


// 从扫频结果算出这台设备的“特长”：能放到多低（低于中频 10dB 的位置）、多高、低音有多足
// （录音设备的麦克风本身也有偏差，但所有设备用同一个麦克风测，互相比较是准的）
export function profileFromBands(bands) {
  const ok = bands.filter((b) => b.snr > 6);
  const midB = ok.filter((b) => b.f >= 400 && b.f <= 2500);
  if (midB.length < 3) return null;
  const mid = midB.reduce((a, b) => a + b.db, 0) / midB.length;
  const lowOk = ok.filter((b) => b.f <= 400 && b.db >= mid - 10).map((b) => b.f);
  const highOk = ok.filter((b) => b.f >= 4000 && b.db >= mid - 12).map((b) => b.f);
  const bassB = ok.filter((b) => b.f >= 50 && b.f <= 160);
  return {
    low: Math.round(lowOk.length ? Math.min(...lowOk) : 400),
    high: Math.round(highOk.length ? Math.max(...highOk) : 4000),
    bass: bassB.length ? Math.round((bassB.reduce((a, b) => a + b.db, 0) / bassB.length - mid) * 10) / 10 : -30,
    level: Math.round(mid * 10) / 10,
    measured: true,
  };
}

// ================= 新校准：每台设备专属的“声音指纹” =================
// 每台设备一段不同的随机噪声（500–9000Hz，0.2 秒），彼此几乎不相关 → 录音里谁是谁不会搞混。
// 用频率定义（不是采样点），所以 48k 播放、24k 录音生成的形状完全一样。
const CODE_SEC = 0.2, CODE_F0 = 500, CODE_F1 = 9000;
const codeCache = new Map();
export function makeCode(idx, sr) {
  const key = idx + '@' + sr; if (codeCache.has(key)) return codeCache.get(key);
  let s = (idx * 7919 + 12345) >>> 0; const rnd = () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296);
  const n = Math.round(sr * CODE_SEC), out = new Float32Array(n), df = 1 / CODE_SEC;
  for (let f = CODE_F0; f <= CODE_F1; f += df) {
    const ph = rnd() * 2 * Math.PI, w = (2 * Math.PI * f) / sr;
    // 递推产生 cos(w·i + ph)，比每点算 cos 快很多
    let c = Math.cos(ph), sn = Math.sin(ph); const cw = Math.cos(w), sw = Math.sin(w);
    for (let i = 0; i < n; i++) { out[i] += c; const c2 = c * cw - sn * sw; sn = sn * cw + c * sw; c = c2; }
  }
  let pk = 0;
  for (let i = 0; i < n; i++) { const win = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (n - 1)); out[i] *= win; pk = Math.max(pk, Math.abs(out[i])); }
  for (let i = 0; i < n; i++) out[i] /= pk;
  codeCache.set(key, out); return out;
}

// 在整段录音里找每台设备的指纹。不需要猜它什么时候会出现：
// 每台设备在串流时间 ts[k] 各放一次，听到的时刻 = ts[k] + c（c 对同一台设备是固定的）。
// 把 lo~hi 之间所有可能的 c 都试一次，看哪个 c 能让所有 ts[k] 同时对到峰（梳状匹配），再逐次精确到零点几个采样点。
// plans: [{ did, idx, ts: [...] }]；返回每台 { did, c, clarity, unique, reps: [{ val, ratio }] }（val = 听到时刻 - ts，毫秒）
export function findCodes({ rec, sr, startHost, inLat = 0 }, plans, lo, hi) {
  const m = Math.round(sr * CODE_SEC);
  let N = 1; while (N < rec.length + m) N <<= 1;
  const fft = new FFT(N);
  const yr = new Float64Array(N), yi = new Float64Array(N);
  for (let i = 0; i < rec.length; i++) yr[i] = rec[i];
  fft.run(yr, yi, false);
  const toIdx = (t) => ((t - startHost + inLat * 1000) / 1000) * sr;
  const toT = (i) => startHost + (i / sr) * 1000 - inLat * 1000;
  const B = Math.max(1, Math.round(sr * 0.0005)); // 粗网格：0.5ms
  return plans.map((p) => {
    const tpl = makeCode(p.idx, sr), xr = new Float64Array(N), xi = new Float64Array(N);
    for (let i = 0; i < m; i++) xr[i] = tpl[i];
    fft.run(xr, xi, false);
    // Y × conj(X)，只留正频率 → 反变换取模 = 互相关的包络（不会因为正负号跳半个周期）
    for (let k = 0; k < N; k++) {
      if (k > N / 2) { xr[k] = 0; xi[k] = 0; continue; }
      const a = yr[k], b = yi[k], c = xr[k], d = -xi[k], w = k === 0 || k === N / 2 ? 1 : 2;
      xr[k] = (a * c - b * d) * w; xi[k] = (a * d + b * c) * w;
    }
    fft.run(xr, xi, true);
    const L = rec.length, env = new Float32Array(L);
    for (let i = 0; i < L; i++) env[i] = Math.hypot(xr[i], xi[i]);
    const nb = Math.ceil(L / B), coarse = new Float32Array(nb);
    for (let i = 0; i < L; i++) { const b = (i / B) | 0; if (env[i] > coarse[b]) coarse[b] = env[i]; }
    const noise = (() => { const s = Array.from(coarse).sort((a, b) => a - b); return s[s.length >> 1] || 1e-12; })();
    const at = (t) => { const b = Math.round(toIdx(t) / B); if (b < 1 || b >= nb - 1) return 0; return Math.max(coarse[b - 1], coarse[b], coarse[b + 1]); };
    // 梳状匹配：每个候选 c 的分数 = 所有次数在 ts[k]+c 的峰值之和（用 min 和 sum 的组合：每一次都要有，才算数）
    const cands = [];
    for (let c = lo; c <= hi; c += 0.5) {
      let sum = 0, mn = Infinity;
      for (const ts of p.ts) { const v = at(ts + c); sum += v; if (v < mn) mn = v; }
      cands.push([c, sum + mn * p.ts.length]);
    }
    let top = cands[0]; for (const q of cands) if (q[1] > top[1]) top = q;
    // 真实房间的回音很长：直达声之后几十～几百 ms 还有很强的反射，梳状匹配在“更晚”的位置也会有高分。直达声一定最早到。
    // 几道反射叠在一起可能比直达声还大声：在最高分之前 50ms 内（直达声不可能早更多），找最早达到最高分一半的
    let best = top;
    for (let k = 1; k < cands.length - 1; k++) {
      const q = cands[k];
      if (q[0] < top[0] - 50) continue;
      if (q[0] >= top[0]) break;
      if (q[1] >= top[1] * 0.5 && q[1] >= cands[k - 1][1] && q[1] >= cands[k + 1][1]) { best = q; break; }
    }
    // 第二高的候选（离最佳 60ms 以外；墙壁反射只会在 0–30ms 内造成次峰，那不算模糊）
    // 模糊度：只看比选中位置“更早” 60ms 以上的候选（更晚的是回音，不算模糊）
    let second = 0; for (const q of cands) if (q[0] < best[0] - 60 && q[1] > second) second = q[1];
    const sc = cands.map((q) => q[1]).sort((a, b) => a - b), med = sc[sc.length >> 1] || 1e-12;
    // 逐次精确定位：在 ts[k]+c 附近 ±2ms 找最高峰，再往前 6ms 找“最早到达”、够大声（≥50%）的直达声（后面的是反射）
    const reps = p.ts.map((ts) => {
      const ctr = Math.round(toIdx(ts + best[0])), w2 = Math.round(sr * 0.002);
      let bi = -1, bv = 0;
      for (let i = Math.max(1, ctr - w2); i <= Math.min(L - 2, ctr + w2); i++) if (env[i] > bv) { bv = env[i]; bi = i; }
      if (bi < 0) return { val: null, ratio: 0 };
      let pk = bi;
      for (let i = Math.max(1, bi - Math.round(sr * 0.006)); i < bi; i++) if (env[i] >= bv * 0.5 && env[i] >= env[i - 1] && env[i] >= env[i + 1]) { pk = i; break; }
      const y0 = env[pk - 1], y1 = env[pk], y2 = env[pk + 1], den = y0 - 2 * y1 + y2;
      const fr = den ? Math.max(-0.5, Math.min(0.5, (0.5 * (y0 - y2)) / den)) : 0;
      return { val: toT(pk + fr) - ts, ratio: y1 / noise };
    });
    let secondC = null; for (const q of cands) if (q[0] < best[0] - 60 && q[1] === second) secondC = q[0];
    return { did: p.did, c: best[0], secondC, clarity: best[1] / med, unique: second / best[1], reps };
  });
}

// ================= 音量平衡：量每台设备在听众位实际有多大声 =================
// 用的就是上面的“声音指纹”：每台设备放的内容一样大声、一样的频带（500–9000Hz，耳朵最敏感、决定“听起来多大声”的范围），
// 走和音乐完全同一条路（含每台目前的音量设定），同一个麦克风录 → 彼此比较是准的（麦克风本身的偏差对每台都一样）。
// 每次出声：从直达声开始算到指纹结束后 45ms（包含桌面、墙壁的早期反射，和耳朵感觉到的音量一致），
// 只算 500–9000Hz 的能量，扣掉底噪；录音爆音（太近、太大声）的那次不采用。
// found = findCodes 的结果（同顺序）。返回每台 { did, db, n, spread, clipped, snr }，db = 相对音量（dB，只有彼此比较有意义）
export function measureLevels(mic, plans, found) {
  let { rec } = mic; const { sr, startHost, inLat = 0 } = mic;
  const len = Math.round(sr * (CODE_SEC + 0.045)), pre = Math.round(sr * 0.002);
  let N = 1; while (N < len) N <<= 1;
  const fft = new FFT(N), re = new Float64Array(N), im = new Float64Array(N);
  // 两端 5ms 渐入渐出（减少低频噪声“漏”进频带），底噪和信号用同一个窗，扣的时候才一致
  const win = new Float64Array(len), tp = Math.round(sr * 0.005);
  for (let i = 0; i < len; i++) win[i] = i < tp ? 0.5 - 0.5 * Math.cos((Math.PI * i) / tp) : i >= len - tp ? 0.5 - 0.5 * Math.cos((Math.PI * (len - 1 - i)) / tp) : 1;
  const k0 = Math.ceil((CODE_F0 * N) / sr), k1 = Math.min(N / 2 - 1, Math.floor((CODE_F1 * N) / sr));
  const band = (a) => {
    for (let i = 0; i < N; i++) { const j = a + i; re[i] = i < len && j >= 0 && j < rec.length ? rec[j] * win[i] : 0; im[i] = 0; }
    fft.run(re, im, false);
    let e = 0; for (let k = k0; k <= k1; k++) e += re[k] * re[k] + im[k] * im[k];
    return e;
  };
  // 底噪：整段录音每隔半个窗量一次，取最安静的 10%（指纹只占录音的一小部分，最安静的那些一定是没人出声的时候）
  const nz = []; for (let a = 0; a + len <= rec.length; a += len >> 1) nz.push(band(a));
  nz.sort((x, y) => x - y);
  const noise = nz.length ? nz[Math.floor(nz.length * 0.1)] : 0;
  const toIdx = (t) => Math.round(((t - startHost + inLat * 1000) / 1000) * sr);
  // 每台的指纹是用“峰值”统一大小的，实际能量各不相同：用指纹本身在同一个窗、同一个频带的能量当基准扣掉
  const own = (idx) => { const c = makeCode(idx, sr), tmp = new Float32Array(len); tmp.set(c.subarray(0, len)); const r0 = rec; rec = tmp; const e = band(0); rec = r0; return 10 * Math.log10(e + 1e-20); };
  return plans.map((p, i) => {
    const f = found[i], vals = [], snrs = [], base = own(p.idx); let clipped = 0;
    p.ts.forEach((ts, k) => {
      const r = f && f.reps[k];
      if (!r || r.val === null || r.ratio <= 4) return;
      const a = toIdx(ts + r.val) - pre;
      if (a < 0 || a + len > rec.length) return;
      let pk = 0; for (let j = a; j < a + len; j++) { const v = Math.abs(rec[j]); if (v > pk) pk = v; }
      if (pk > 0.97) { clipped++; return; }
      const e = band(a), snr = 10 * Math.log10((e + 1e-20) / (noise + 1e-20));
      if (snr < 12) return; // 太接近底噪：量不准
      vals.push(10 * Math.log10(Math.max(e - noise, 1e-20)) - base); snrs.push(snr);
    });
    const db = median(vals);
    return { did: p.did, db, n: vals.length, spread: vals.length > 1 ? Math.max(...vals) - Math.min(...vals) : null, clipped, snr: median(snrs) };
  });
}
