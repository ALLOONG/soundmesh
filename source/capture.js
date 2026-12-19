// SoundMesh 2 抓电脑声音：关掉浏览器所有声音处理（回音消除、降噪、自动音量），原样取得 48kHz 立体声。
// 时间戳：每个声音片段“到达时刻 - 片段结束的音频时间”的最近 10 秒最小值＝两边时间的差（到达一定比实际晚），
// 用它把音频时间换成控制端时间，稳定、不会跟着网页忙碌程度抖动。
// 切成 20ms（960 个采样点）一段，每段带它第一个采样点的控制端时间。
export class Capture {
  constructor(now, onChunk) { this.now = now; this.onChunk = onChunk; this.running = false; }
  async startShare() {
    if (!navigator.mediaDevices?.getDisplayMedia) throw new Error('这个浏览器不支持共享声音，请用电脑上的 Chrome 或 Edge');
    const stream = await navigator.mediaDevices.getDisplayMedia({
      video: { frameRate: { ideal: 5, max: 10 }, width: { max: 640 }, height: { max: 360 } },
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: { ideal: 2 }, sampleRate: { ideal: 48000 }, suppressLocalAudioPlayback: true },
      systemAudio: 'include', selfBrowserSurface: 'exclude', surfaceSwitching: 'include',
    });
    if (!stream.getAudioTracks().length) { stream.getTracks().forEach((t) => t.stop()); throw new Error('没有抓到声音：共享时要打开“同时共享标签页音频”（或系统音频）'); }
    this.label = stream.getVideoTracks()[0]?.label || '共享的分页';
    return this.start(stream);
  }
  // SoundMesh 扩展送来的分页（没有“正在共享”的提示条）
  async startTab(id, title) {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: { mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: id } }, video: false });
    this.label = title || '扩展送来的分页';
    return this.start(stream);
  }
  async start(stream) {
    this.stop();
    if (!window.MediaStreamTrackProcessor) throw new Error('这个浏览器不支持，请用电脑上的 Chrome 或 Edge');
    this.stream = stream; this.running = true; this.label ||= '电脑声音';
    const track = stream.getAudioTracks()[0];
    track.addEventListener('ended', () => this.stop());
    for (const v of stream.getVideoTracks()) v.enabled = false; // 画面用不到
    this.reader = new MediaStreamTrackProcessor({ track }).readable.getReader();
    this.acc = [new Float32Array(0), new Float32Array(0)];
    this.frames = 0; this.offs = []; this.off = null; this.sr = 48000; this.rms = 0;
    const gen = (this.gen = (this.gen || 0) + 1);
    (async () => {
      while (this.running && this.gen === gen) {
        let r; try { r = await this.reader.read(); } catch { break; }
        if (r.done) break;
        try { this.take(r.value); } finally { r.value.close(); }
      }
    })();
  }
  take(d) {
    const n = d.numberOfFrames, sr = d.sampleRate, chs = d.numberOfChannels;
    const planes = [];
    for (let c = 0; c < 2; c++) {
      const x = new Float32Array(n);
      try { d.copyTo(x, { planeIndex: Math.min(c, chs - 1), format: 'f32-planar' }); } catch { // 不是 planar 格式：先取整段再拆开
        const all = new Float32Array(n * chs); d.copyTo(all, { planeIndex: 0, format: 'f32' });
        for (let i = 0; i < n; i++) x[i] = all[i * chs + Math.min(c, chs - 1)];
      }
      planes.push(x);
    }
    this.sr = sr;
    // 音频时间（以第一段开始算）→ 控制端时间
    const tEnd = ((this.frames + n) / sr) * 1000, arr = this.now(), o = arr - tEnd;
    // 来源中断过（例如影片暂停时浏览器不送声音）：之后每段都“晚”同样多。连续 5 段都晚 50ms 以上＝时间线断了，马上重新对准
    // （电脑只是卡一下的话，之后会一口气补上，晚的量会越来越小，不会连续 5 段）
    if (this.off !== null && o - this.off > 50) { (this.lateRun ||= []).push(o); if (this.lateRun.length >= 5) { this.off = Math.min(...this.lateRun); this.offs = []; this.lateRun = []; } }
    else this.lateRun = [];
    this.offs.push([arr, o]);
    while (this.offs.length > 1 && arr - this.offs[0][0] > 10000) this.offs.shift();
    let mn = Infinity; for (const q of this.offs) if (q[1] < mn) mn = q[1];
    this.off = this.off === null || Math.abs(mn - this.off) > 20 ? mn : this.off + (mn - this.off) * 0.05;
    const startMs = (this.frames / sr) * 1000;
    this.frames += n;
    if (sr !== 48000) { for (let c = 0; c < 2; c++) planes[c] = resample(planes[c], sr, 48000); }
    // 接到累积缓冲，凑满 960 个就送出
    const accStart = startMs - (this.acc[0].length / 48000) * 1000;
    const L = concat(this.acc[0], planes[0]), R = concat(this.acc[1], planes[1]);
    let i = 0; let e = 0;
    for (; i + 960 <= L.length; i += 960) {
      const l = L.slice(i, i + 960), rr = R.slice(i, i + 960);
      for (let k = 0; k < 960; k += 8) e += l[k] * l[k] + rr[k] * rr[k];
      this.onChunk(accStart + (i / 48000) * 1000 + this.off, l, rr);
    }
    if (i) this.rms = this.rms * 0.9 + Math.sqrt(e / (i / 4)) * 0.1;
    this.acc = [L.slice(i), R.slice(i)];
  }
  stop() {
    this.running = false;
    try { this.reader?.cancel(); } catch {}
    this.stream?.getTracks().forEach((t) => t.stop());
    this.stream = null;
    this.onStop?.();
  }
}
function concat(a, b) { if (!a.length) return b; const o = new Float32Array(a.length + b.length); o.set(a); o.set(b, a.length); return o; }
// 只在来源不是 48kHz 时用（很少见）：线性插值
function resample(x, from, to) {
  const n = Math.round((x.length * to) / from), o = new Float32Array(n), k = from / to;
  for (let i = 0; i < n; i++) { const p = i * k, j = Math.floor(p), f = p - j; o[i] = (x[j] ?? 0) * (1 - f) + (x[j + 1] ?? x[j] ?? 0) * f; }
  return o;
}
