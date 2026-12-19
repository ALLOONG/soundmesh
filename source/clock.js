// 时钟同步（沿用一代测试过的版本）：用往返最快的那些 ping 估算“控制端时钟 - 本机时钟”，并估算两边快慢差
export class Clock {
  // 时钟同步：用往返最快的那些 ping 估算“控制端时钟 - 本机时钟”的差值。
  // 另外估算两边时钟走快/走慢的速度（漂移），提前补偿——几分钟一次的小误差也不会累积。
  constructor() { this.reset(); }
  reset() { this.samples = []; this.offset = null; this.rtt = null; this.jitter = null; this.model = null; this.skew = 0; }
  get synced() { return this.offset !== null && this.samples.length >= 3; }
  offsetAt(t) { return this.model ? this.model.a + this.model.b * (t - this.model.t) : (this.offset ?? 0); }
  now() { const t = performance.now(); return t + this.offsetAt(t); }
  add(c, s, t1 = performance.now()) {
    const rtt = t1 - c;
    if (rtt < 0 || rtt > 5000) return;
    this.samples.push({ rtt, offset: s + rtt / 2 - t1, at: t1 });
    this.samples = this.samples.filter((x) => t1 - x.at < 300000).slice(-500);
    // 每 4 秒一组，只取这组里往返最快的一次（最快的那次网络排队最少，最准）
    const buckets = new Map();
    for (const x of this.samples) { const k = Math.floor(x.at / 4000), b = buckets.get(k); if (!b || x.rtt < b.rtt) buckets.set(k, x); }
    let pts = [...buckets.values()].sort((a, b) => a.at - b.at);
    const minR = Math.min(...pts.map((p) => p.rtt));
    pts = pts.filter((p) => p.rtt <= minR * 1.6 + 4); // 网络特别堵的那几组不用
    this.rtt = minR;
    const recent = [...this.samples].sort((a, b) => a.rtt - b.rtt).slice(0, Math.max(1, Math.ceil(Math.min(this.samples.length, 15) / 3)));
    const simple = recent.reduce((a, b) => a + b.offset, 0) / recent.length;
    let model;
    if (pts.length >= 6 && pts[pts.length - 1].at - pts[0].at > 40000) {
      // 直线拟合：offset = a + b × 时间（b 就是两边时钟的快慢差）
      const tr = pts[pts.length - 1].at, n = pts.length;
      const mx = pts.reduce((a, p) => a + (p.at - tr), 0) / n, my = pts.reduce((a, p) => a + p.offset, 0) / n;
      let sxx = 0, sxy = 0;
      for (const p of pts) { sxx += (p.at - tr - mx) ** 2; sxy += (p.at - tr - mx) * (p.offset - my); }
      const b = Math.max(-3e-4, Math.min(3e-4, sxx ? sxy / sxx : 0));
      model = { a: my - b * mx, b, t: tr };
      const res = pts.map((p) => p.offset - (model.a + b * (p.at - tr)));
      this.jitter = Math.sqrt(res.reduce((a, r) => a + r * r, 0) / n) * 2;
    } else {
      model = { a: simple, b: 0, t: t1 };
      this.jitter = recent.length > 1 ? Math.max(...recent.map((x) => x.offset)) - Math.min(...recent.map((x) => x.offset)) : null;
    }
    // 新估算和现在用的差太多（比如重新连线）就直接换；差一点点就平滑过渡，避免声音跳一下
    const cur = this.model ? this.offsetAt(t1) : null, next = model.a + model.b * (t1 - model.t);
    if (cur !== null && Math.abs(next - cur) <= 40) model.a -= (next - cur) * 0.5;
    this.model = model; this.skew = model.b; this.offset = this.offsetAt(t1);
  }
}
