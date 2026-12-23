// 饱满音效：让“几台小喇叭一起放”听起来有力，不空。
// 1. Loudness（控制端）：视频通常比音乐小声很多。慢慢量响度，太小声就整体提高，只加大、不压小；有限幅不会爆音。
// 2. Tone（每台设备各自做）：低音交给最有力的那台（主力，通常是电脑），手机、平板不重复放低音——
//    同样的低音从几台放出来、差几毫秒就会互相抵消，这是“空空的”主要原因。
//    小喇叭放不出的低音，用它的泛音代替（虚拟低音：耳朵听到 120、180、240 Hz 就会觉得有 60 Hz）。
// 全部没有延迟（一个采样点都不晚），所以不影响设备之间的同步和影片对嘴。校准时会自动关掉。
class Biquad {
  constructor(type, f, q = 0.707, db = 0, sr = 48000) {
    const w = (2 * Math.PI * f) / sr, c = Math.cos(w), s = Math.sin(w), al = s / (2 * q), A = 10 ** (db / 40), r = 2 * Math.sqrt(A) * al;
    let b0, b1, b2, a0, a1, a2;
    if (type === 'hp') { b0 = (1 + c) / 2; b1 = -(1 + c); b2 = b0; a0 = 1 + al; a1 = -2 * c; a2 = 1 - al; }
    else if (type === 'lp') { b0 = (1 - c) / 2; b1 = 1 - c; b2 = b0; a0 = 1 + al; a1 = -2 * c; a2 = 1 - al; }
    else if (type === 'pk') { b0 = 1 + al * A; b1 = -2 * c; b2 = 1 - al * A; a0 = 1 + al / A; a1 = b1; a2 = 1 - al / A; }
    else if (type === 'ls') { b0 = A * (A + 1 - (A - 1) * c + r); b1 = 2 * A * (A - 1 - (A + 1) * c); b2 = A * (A + 1 - (A - 1) * c - r); a0 = A + 1 + (A - 1) * c + r; a1 = -2 * (A - 1 + (A + 1) * c); a2 = A + 1 + (A - 1) * c - r; }
    else { b0 = A * (A + 1 + (A - 1) * c + r); b1 = -2 * A * (A - 1 + (A + 1) * c); b2 = A * (A + 1 + (A - 1) * c - r); a0 = A + 1 - (A - 1) * c + r; a1 = 2 * (A - 1 - (A + 1) * c); a2 = A + 1 - (A - 1) * c - r; }
    this.k = [b0 / a0, b1 / a0, b2 / a0, a1 / a0, a2 / a0]; this.x = 0; this.y = 0;
  }
  run(p) {
    const [b0, b1, b2, a1, a2] = this.k; let z1 = this.x, z2 = this.y;
    for (let i = 0; i < p.length; i++) { const v = p[i], o = b0 * v + z1; z1 = b1 * v - a1 * o + z2; z2 = b2 * v - a2 * o; p[i] = o; }
    this.x = Math.abs(z1) < 1e-20 ? 0 : z1; this.y = Math.abs(z2) < 1e-20 ? 0 : z2;
    return p;
  }
}

// 限幅：整段（20ms）已经在手上，可以先看到后面的尖峰，提早 2ms 平滑地压下去；两声道一起压，左右位置不会飘
export class Limiter {
  constructor(ceil = 0.94) { this.ceil = ceil; this.g = 1; }
  run(planes) {
    const N = planes[0].length, G = new Float32Array(N), up = 1 - Math.exp(-1 / (0.12 * 48000)), dn = 1 / 96;
    let hit = this.g < 0.9999;
    for (let i = 0; i < N; i++) { let m = 0; for (const p of planes) { const a = Math.abs(p[i]); if (a > m) m = a; } G[i] = m > this.ceil ? this.ceil / m : 1; if (G[i] < 1) hit = true; }
    if (!hit) return planes;
    for (let i = N - 2; i >= 0; i--) { const lim = G[i + 1] + dn; if (G[i] > lim) G[i] = lim; } // 往前铺 2ms 的斜坡
    let g = this.g;
    for (let i = 0; i < N; i++) { g = Math.min(G[i], g + (1 - g) * up); for (const p of planes) p[i] *= g; }
    this.g = g; return planes;
  }
}

// 控制端：响度太小就补（目标约 -15 LUFS，最多加 maxDb）。静音时不动，避免把底噪拉起来
export class Loudness {
  constructor() { this.f = [new Biquad('hp', 60), new Biquad('hp', 60)]; this.s = [new Biquad('hs', 1700, 0.707, 4), new Biquad('hs', 1700, 0.707, 4)]; this.lim = new Limiter(); this.hist = []; this.acc = 0; this.n = 0; this.db = 0; this.cur = 1; }
  run(planes, maxDb) {
    let e = 0;
    planes.forEach((p, c) => { const t = this.s[c].run(this.f[c].run(p.slice())); for (let i = 0; i < t.length; i++) e += t[i] * t[i]; });
    this.acc += e / planes[0].length; this.n++;
    if (this.n === 20) { // 每 0.4 秒一格，看最近 12 秒
      const l = -0.691 + 10 * Math.log10(this.acc / 20 + 1e-12); this.acc = 0; this.n = 0;
      if (l > -50) { this.hist.push(l); if (this.hist.length > 30) this.hist.shift(); }
      if (this.hist.length >= 3) {
        const mean = (a) => 10 * Math.log10(a.reduce((x, v) => x + 10 ** (v / 10), 0) / a.length), all = mean(this.hist), lufs = mean(this.hist.filter((v) => v > all - 10));
        const want = Math.max(0, Math.min(maxDb, -15 - lufs)); this.lufs = lufs;
        this.db += Math.max(-1.2, Math.min(0.5, want - this.db)); // 加大要慢（每秒约 1.2 dB），听不出在动；太大声时退得快一点
      }
    }
    const to = 10 ** (Math.min(this.db, maxDb) / 20), from = this.cur; this.cur = to;
    if (from === 1 && to === 1) return planes;
    const N = planes[0].length, out = planes.map((p) => { const o = new Float32Array(N); for (let i = 0; i < N; i++) o[i] = p[i] * (from + ((to - from) * i) / N); return o; });
    return this.lim.run(out);
  }
}

// 每种设备的音色。main＝低音主力（全频段）；其他台把低音让出来。lv：1 饱满、2 更强
export function toneSpec(type, main, lv) {
  if (!lv) return null;
  const k = lv === 2 ? 1.7 : 1;
  if (type === 'phone') return { hp: main ? 110 : 220, ls: 0, pk: [430, 3 * k], hs: -1.5, vb: 1.1 * k };
  if (type === 'tablet') return { hp: main ? 80 : 160, ls: main ? 3 * k : 0, pk: [320, 2.5 * k], hs: -1, vb: 0.95 * k };
  return { hp: main ? 32 : 120, ls: main ? 4 * k : 0, pk: [230, 2 * k], hs: 0, vb: 0.35 * k };
}

export class Tone {
  set(spec) {
    const key = JSON.stringify(spec || null); if (key === this.key) return; this.key = key; this.spec = spec;
    if (!spec) { this.ch = null; return; }
    this.ch = [0, 1].map(() => [new Biquad('hp', spec.hp, 0.6), spec.ls ? new Biquad('ls', 150, 0.7, spec.ls) : null, new Biquad('pk', spec.pk[0], 0.8, spec.pk[1]), spec.hs ? new Biquad('hs', 7500, 0.7, spec.hs) : null].filter(Boolean));
    this.low = [new Biquad('hp', 38), new Biquad('lp', 130), new Biquad('lp', 130)];
    this.har = [new Biquad('hp', 110), new Biquad('hp', 110), new Biquad('lp', 700)];
    this.env = 0; this.lim = new Limiter(); this.fresh = true;
  }
  // 换设定时用 20ms 淡过去，不会“啪”一声
  run(planes) {
    const spec = this.spec; if (!spec) return planes;
    const N = planes[0].length, dry = this.fresh ? planes.map((p) => p.slice()) : null;
    const lo = new Float32Array(N); for (let i = 0; i < N; i++) lo[i] = (planes[0][i] + planes[1][i]) * 0.5;
    for (const f of this.low) f.run(lo);
    // 泛音：先除以音量包络（固定大小）再产生 2、3、4 倍频，最后乘回来 → 大小声都一样自然
    const at = 1 - Math.exp(-1 / 96), re = 1 - Math.exp(-1 / 1900); let env = this.env;
    for (let i = 0; i < N; i++) {
      const a = Math.abs(lo[i]); env += (a - env) * (a > env ? at : re);
      if (env < 1e-4) { lo[i] = 0; continue; }
      const u = Math.max(-1, Math.min(1, lo[i] / (env * 1.15))), u2 = u * u;
      lo[i] = env * (0.75 * (2 * u2 - 1) + 0.65 * (4 * u2 - 3) * u + 0.4 * (8 * u2 * u2 - 8 * u2 + 1));
    }
    this.env = env < 1e-9 ? 0 : env;
    for (const f of this.har) f.run(lo);
    const out = [0, 1].map((c) => { const p = planes[c].slice(); for (const f of this.ch[c]) f.run(p); for (let i = 0; i < N; i++) p[i] += lo[i] * spec.vb; return p; });
    this.lim.run(out);
    if (dry) { this.fresh = false; for (let c = 0; c < 2; c++) for (let i = 0; i < N; i++) { const w = i / N; out[c][i] = dry[c][i] * (1 - w) + out[c][i] * w; } }
    return out;
  }
}
