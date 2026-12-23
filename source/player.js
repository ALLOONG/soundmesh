// SoundMesh 3 播放器：把控制端送来的每一段声音，排在“控制端时间 ts + 缓冲 + 这台的延迟”那个确切的采样点播放。
// 经验：
// 1. 声卡时间↔时钟的对应关系用 3 秒中位数（一次离谱读数不会让整台设备跳 10 多 ms）。
// 2. 设备自己的延迟改了、或卡顿后偏差 > 3ms：直接跳到正确位置（以前每秒只追 1–3ms，要十几秒才对齐）。
// 3. 音质：选“原声”时每个采样点原样播放（没有重采样、没有压限）；两边时钟快慢差累积到 1.5 个采样点时，
//    只在这一段“最安静”的地方加/减 1 个采样点并做 0.7ms 的交叉淡化，其他采样点一个都不动。
import { PLAYER_SRC } from './worklet.js';
import { Tone } from './sound.js';

export class Player {
  constructor(clock) {
    this.clock = clock;
    const AC = window.AudioContext || window.webkitAudioContext;
    this.ctx = new AC({ sampleRate: 48000, latencyHint: 'interactive' });
    this.out = this.ctx.createGain(); this.out.connect(this.ctx.destination);
    this.tone = new Tone();
    this.vol = 1; this.D = 0; this.ld = 300;
    this.stats = { got: 0, late: 0, resyncs: 0, conceals: 0, err: null };
    this.cursor = null; this.ema = 0; this.lastJump = 0; this.prevD = null;
    this.ready = this.ctx.audioWorklet.addModule(URL.createObjectURL(new Blob([PLAYER_SRC], { type: 'application/javascript' })));
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') this.ctx.resume().catch(() => {}); });
  }
  get running() { return !!this.node && this.ctx.state === 'running'; }
  // 一定要在“点一下”的事件里叫：手机浏览器只允许在用户碰过屏幕之后出声
  async unlock() {
    const p = this.ctx.resume();
    try { const b = this.ctx.createBuffer(1, 1, 48000), s = this.ctx.createBufferSource(); s.buffer = b; s.connect(this.ctx.destination); s.start(); } catch {}
    await p; await this.ready;
    if (!this.node) {
      this.node = new AudioWorkletNode(this.ctx, 'sm-live-player', { numberOfInputs: 0, outputChannelCount: [2], processorOptions: { ch: 2 } });
      this.node.connect(this.out);
      this.node.port.onmessage = (e) => { if (e.data.conceals !== undefined) this.stats.conceals = e.data.conceals; };
      setInterval(() => this.node.port.postMessage({ stats: 1 }), 1000);
    }
  }
  setPlan({ D, vol, ld, tone }) {
    if (tone !== undefined) this.tone.set(tone);
    if (Number.isFinite(D)) this.D = D;
    if (Number.isFinite(ld)) this.ld = ld;
    if (Number.isFinite(vol) && vol !== this.vol) { this.vol = vol; this.out.gain.setTargetAtTime(vol, this.ctx.currentTime, 0.03); }
  }
  outputCtxNow() {
    const ts = this.ctx.getOutputTimestamp?.();
    if (ts && ts.performanceTime > 0 && this.ctx.state === 'running') {
      const pn = performance.now(), off = ts.contextTime - ts.performanceTime / 1000;
      const W = this.offWin || (this.offWin = []);
      W.push([pn, off]); while (W.length > 1 && pn - W[0][0] > 3000) W.shift();
      if (this.mapOff === undefined || pn - (this.offAt || 0) > 100) {
        const s = W.map((x) => x[1]).sort((a, b) => a - b), med = s[s.length >> 1];
        if (this.mapOff === undefined || Math.abs(med - this.mapOff) > 0.001) this.mapOff = med;
        else this.mapOff += (med - this.mapOff) * 0.1;
        this.offAt = pn;
      }
      return this.mapOff + pn / 1000;
    }
    return this.ctx.currentTime - (this.ctx.outputLatency || this.ctx.baseLatency || 0);
  }
  clockToCtx(ms) { return this.outputCtxNow() + (ms - this.clock.now()) / 1000; }

  // 加/减 1 个采样点：找这一段最安静的位置（远离两端），在那里用 32 个采样点交叉淡化
  static nudge(planes, d) {
    const N = planes[0].length, X = 32;
    let k = N >> 1, best = Infinity;
    for (let i = X + 1; i < N - X - 1; i += 2) { let e = 0; for (const p of planes) e += Math.abs(p[i]) + Math.abs(p[i + 1] - p[i]); if (e < best) { best = e; k = i; } }
    return planes.map((p) => {
      const out = new Float32Array(N - d);
      if (d > 0) { // 少 1 个：k 之后整体提前 1 个，k 前 X 个点渐渐过渡
        out.set(p.subarray(0, k - X));
        for (let i = k - X; i < k; i++) { const w = (i - (k - X) + 1) / (X + 1); out[i] = p[i] * (1 - w) + p[i + 1] * w; }
        out.set(p.subarray(k + 1), k);
      } else { // 多 1 个：k 之后整体延后 1 个
        out.set(p.subarray(0, k - X));
        for (let i = k - X; i <= k; i++) { const w = (i - (k - X) + 1) / (X + 2); out[i] = p[i] * (1 - w) + (p[i - 1] ?? p[i]) * w; }
        out.set(p.subarray(k), k + 1);
      }
      return out;
    });
  }

  // ts：这段声音第一个采样点在控制端的时间（ms）；planes：[左, 右] Float32Array
  push(ts, planes) {
    if (!this.node || !this.clock.synced) return;
    this.stats.got++;
    planes = this.tone.run(planes); // 饱满音效（没有延迟）；选“原声”或校准时原样通过
    const sr = 48000, N = planes[0].length;
    const expF = Math.round(this.clockToCtx(ts + this.ld + this.D) * sr);
    const minF = Math.round((this.ctx.currentTime + 0.012) * sr);
    if (expF + N < minF) { this.stats.late++; return; }
    const cursor = this.cursor, gap = cursor === null ? null : expF - cursor;
    // 这台的延迟或缓冲改了：直接跳到新位置（一次交叉淡化），不慢慢滑
    const tgt = this.D + this.ld, jump = this.prevD !== null && Math.abs(tgt - this.prevD) > 0.2;
    this.prevD = tgt;
    const eNow = cursor === null ? 0 : this.ema * 0.95 - gap * 0.05, nowMs = performance.now();
    const off3 = cursor !== null && Math.abs(eNow) > 0.003 * sr && nowMs - this.lastJump > 2000;
    let startF, fadeIn = 0;
    if (cursor === null || jump || off3 || cursor < minF || gap < -0.04 * sr || gap > 0.25 * sr) {
      startF = Math.max(expF, minF);
      if (cursor !== null) { this.node.port.postMessage({ cut: startF, fade: 192 }); this.stats.resyncs++; this.lastJump = nowMs; }
      fadeIn = cursor === null ? 480 : 192;
      this.ema = 0;
      if (startF > expF) { const skip = startF - expF; if (skip >= N) return; planes = planes.map((x) => x.subarray(skip)); }
      planes = planes.map((x) => x.slice());
    } else if (gap >= N / 2) {
      startF = expF; // 中间缺了一段：照时间写，缺口由音频线程补偿
    } else {
      startF = cursor;
      let e = this.ema * 0.95 + (cursor - expF) * 0.05;
      if (Math.abs(e) >= 1.5) { const d = Math.sign(e); planes = Player.nudge(planes, d); e -= d; } else planes = planes.map((x) => x.slice());
      this.ema = e;
    }
    if (fadeIn) { const k = Math.min(fadeIn, planes[0].length); for (const x of planes) for (let i = 0; i < k; i++) x[i] *= i / k; }
    const len = planes[0].length; // 一定要在交给音频线程之前记下长度（交出去之后这边就读不到了）
    this.node.port.postMessage({ f: startF, w: planes }, planes.map((a) => a.buffer));
    this.cursor = startF + len;
    this.stats.err = ((startF - expF) / sr) * 1000;
  }
  reset() { this.cursor = null; this.ema = 0; }
}
