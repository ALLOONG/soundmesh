// 音频线程里的播放器（沿用一代测试过的版本）：按采样点编号的环形时间线 + 丢包补偿
export const PLAYER_SRC = `
// 丢包补偿也在这里做：一发现某个采样点没有数据，立刻把刚播过的 20ms 倒着放并淡出；
// 数据回来时再用 4ms 交叉淡入。因为是在音频线程里逐个采样点判断，不受网页忙不忙影响，绝不会硬切。
const CL = 960, FI = 192, H = 2048;
class SMLivePlayer extends AudioWorkletProcessor {
  constructor(o) {
    super();
    this.ch = o.processorOptions.ch; this.size = 1 << 18; this.mask = this.size - 1; this.hi = 0;
    this.ring = []; this.hist = []; this.cbuf = [];
    for (let c = 0; c < this.ch; c++) { this.ring.push(new Float32Array(this.size)); this.hist.push(new Float32Array(H)); this.cbuf.push(new Float32Array(CL)); }
    this.valid = new Uint8Array(this.size);
    this.hpos = 0; this.hcount = 0; this.missing = true; this.concealing = false; this.ck = 0; this.fade = 0; this.conceals = 0;
    this.port.onmessage = (e) => {
      const m = e.data, mask = this.mask, lim = currentFrame + this.size - 256;
      if (m.w) {
        const f = m.f, n = m.w[0].length;
        for (let i = Math.max(0, currentFrame - f); i < n; i++) {
          const fi = f + i; if (fi >= lim) break;
          const j = fi & mask; this.valid[j] = 1;
          for (let c = 0; c < this.ch; c++) this.ring[c][j] = (m.w[c] || m.w[0])[i];
        }
        if (f + n > this.hi) this.hi = f + n;
      } else if (m.cut !== undefined) {
        const T = m.cut, k = m.fade || 192;
        for (let fi = Math.max(currentFrame, T - k); fi < T; fi++) for (let c = 0; c < this.ch; c++) this.ring[c][fi & mask] *= (T - fi) / k;
        for (let fi = Math.max(currentFrame, T); fi < Math.min(this.hi, lim); fi++) { const j = fi & mask; this.valid[j] = 0; for (let c = 0; c < this.ch; c++) this.ring[c][j] = 0; }
      } else if (m.clear) { for (const r of this.ring) r.fill(0); this.valid.fill(0); this.hi = 0; this.missing = true; this.concealing = false; this.hcount = 0; }
      else if (m.stats) this.port.postMessage({ conceals: this.conceals });
    };
  }
  process(inputs, outputs) {
    const out = outputs[0], n = out[0].length, mask = this.mask, ch = this.ch;
    for (let i = 0; i < n; i++) {
      const j = (currentFrame + i) & mask;
      if (this.valid[j]) {
        if (this.missing) { this.missing = false; this.fade = FI; }
        let g = 1;
        if (this.fade > 0) { g = 1 - this.fade / FI; this.fade--; }
        for (let c = 0; c < ch; c++) {
          let v = this.ring[c][j];
          if (g < 1) v = v * g + (this.concealing && this.ck < CL ? this.cbuf[c][this.ck] * (1 - this.ck / CL) : 0) * (1 - g);
          this.hist[c][this.hpos] = v;
          if (c < out.length) out[c][i] = v;
        }
        if (g < 1) this.ck++; else this.concealing = false;
        this.hpos = (this.hpos + 1) & (H - 1); if (this.hcount < H) this.hcount++;
      } else {
        if (!this.missing) {
          // 刚断：把最近的 20ms 倒过来准备好（从倒数第二个采样点开始，接缝处波形连续）
          this.missing = true; this.ck = 0; this.concealing = this.hcount >= CL + 2;
          if (this.concealing) { this.conceals++; for (let c = 0; c < ch; c++) for (let k = 0; k < CL; k++) this.cbuf[c][k] = this.hist[c][(this.hpos - 2 - k + 2 * H) & (H - 1)]; }
        }
        for (let c = 0; c < ch; c++) if (c < out.length) out[c][i] = this.concealing && this.ck < CL ? this.cbuf[c][this.ck] * (1 - this.ck / CL) : 0;
        if (this.concealing) this.ck++;
      }
      this.valid[j] = 0; for (let c = 0; c < ch; c++) this.ring[c][j] = 0;
    }
    for (let c = ch; c < out.length; c++) out[c].set(out[ch - 1]);
    return true;
  }
}
registerProcessor('sm-live-player', SMLivePlayer);
`;
