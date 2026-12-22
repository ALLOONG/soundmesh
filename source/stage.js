// 歌词舞台：左边逐字歌词、右边黑胶唱盘。电脑控制端和手机、平板用同一套画面。
// 驱动方式：每一帧（requestAnimationFrame）问“你现在听到第几秒”，直接算出当前行、当前字、进度 0~1，
// 只改“正在唱的那个字”的 CSS 变量 --x（移动渐层），不改文字、不重新排版。
const q$ = (s) => document.querySelector(s);
const escH = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const mmss = (t) => { t = Math.max(0, Math.floor(t || 0)); return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, '0')}`; };

// 播放时钟：来源（YouTube Music 的 currentTime）每秒只来几次，中间用时间往前推。
// 差一点点（网络、取样抖动）就慢慢追上，不会一抖一抖；差超过 0.12 秒（拖动、切歌、后台切回）就直接跳过去
export class SongClock {
  constructor() { this.p = null; this.at = 0; this.on = false; this.jumps = 0; }
  read(target, playing, rate = 1) {
    const now = performance.now(), dt = Math.min(5, (now - this.at) / 1000);
    let jumped = false;
    if (this.p === null || playing !== this.on) { this.p = target; jumped = true; }
    else {
      const pred = this.p + (playing ? dt * rate : 0), err = target - pred;
      if (Math.abs(err) > 0.12) { this.p = target; this.jumps++; jumped = true; }
      else this.p = pred + err * Math.min(1, dt * 4);
    }
    this.at = now; this.on = playing;
    return jumped;
  }
}

export const stage = {
  // src：{ clock():{t,playing,rate}, song():{title,artist,cover,dur,pos}, ctl(cmd,val), canCtl(), bars(n), tap(i), empty():string, info():object }
  init(src) {
    this.src = src; this.lines = []; this.cur = -2; this.clk = new SongClock(); this.scrollHold = 0;
    this.debug = new URLSearchParams(location.search).has('lydebug');
    const box = q$('#lyLines');
    box.addEventListener('click', (e) => { const el = e.target.closest('[data-i]'); if (el) src.tap?.(Number(el.dataset.i)); });
    for (const ev of ['wheel', 'touchmove']) box.addEventListener(ev, () => { this.scrollHold = performance.now() + 3000; }, { passive: true }); // 你自己在翻歌词时，先不要拉回去
    q$('#dkPrev').onclick = () => this.ctl('prev'); q$('#dkNext').onclick = () => this.ctl('next');
    q$('#dkPlay').onclick = () => this.ctl(this.src.clock().playing ? 'pause' : 'play');
    const bar = q$('#dkBar');
    bar.oninput = () => { this.drag = true; this.paintBar(Number(bar.value) / 1000, true); };
    bar.onchange = () => { this.drag = false; const d = src.song()?.dur; if (d) this.ctl('seek', (Number(bar.value) / 1000) * d); };
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') this.resync(); }); // 后台切回：时钟和画面都重新来
    window.addEventListener('resize', () => this.centre('auto'));
    document.addEventListener('keydown', (e) => { if (!q$('#lyricView').hidden && e.key.toLowerCase() === 'd' && !/INPUT|SELECT|TEXTAREA/.test(e.target.tagName)) this.setDebug(!this.debug); });
    this.setDebug(this.debug);
    const loop = () => { if (!q$('#lyricView').hidden) this.frame(); requestAnimationFrame(loop); };
    requestAnimationFrame(loop);
  },
  ctl(cmd, val) { if (!this.src.canCtl()) return this.src.noCtl?.(); this.src.ctl(cmd, val); },
  setDebug(on) { this.debug = on; q$('#lyDebug').hidden = !on; },
  resync() { this.clk.p = null; this.cur = -2; },
  open(on) { q$('#lyricView').hidden = !on; if (on) { this.resync(); this.frame(); this.centre('auto'); } },

  setSong(s) {
    q$('#lyTitle').textContent = s.title || ''; q$('#lyArtist').textContent = s.artist || '';
    if (s.cover === this.cover) return;
    this.cover = s.cover;
    const v = q$('#lyricView'); v.classList.toggle('nocover', !s.cover);
    this.paintBg(s.cover);
    v.style.setProperty('--cover', s.cover ? `url("${s.cover.replace(/["\\\n]/g, '')}")` : 'none');
  },
  // 背景只模糊一次：把封面缩成很小的一张、模糊好，再由 CSS 放大。
  // 不用整个屏幕的 CSS blur（每一帧都要重算，旧平板会掉到十几帧，歌词就跟不上）
  paintBg(url) {
    const draw = (img) => {
      for (const [id, flip] of [['#lyBg', false], ['#lyBg2', true]]) {
        const cv = q$(id), g = cv.getContext('2d'), W = cv.width, H = cv.height;
        g.setTransform(1, 0, 0, 1, 0, 0); g.filter = 'none'; g.fillStyle = '#0b0912'; g.fillRect(0, 0, W, H);
        if (flip) { g.translate(0, H); g.scale(1, -1); }
        if (img) { const tiny = document.createElement('canvas'); tiny.width = tiny.height = 24; const t = tiny.getContext('2d'); t.imageSmoothingQuality = 'high'; t.drawImage(img, 0, 0, 24, 24); g.filter = 'blur(9px) saturate(1.3)'; g.imageSmoothingQuality = 'high'; const S = W * 1.3; g.drawImage(tiny, (W - S) / 2, flip ? H - S * 0.85 : (H - S) / 2, S, S); }
        else for (const [x, y, r, c] of [[0.28, 0.3, 0.6, '#3b2f78'], [0.8, 0.65, 0.6, '#143d5e']]) { const gr = g.createRadialGradient(x * W, y * H, 0, x * W, y * H, r * W); gr.addColorStop(0, c); gr.addColorStop(1, 'transparent'); g.fillStyle = gr; g.fillRect(0, 0, W, H); }
      }
    };
    draw(null); if (!url) return;
    const img = new Image(); img.onload = () => { if (this.cover === url) draw(img); }; img.src = url;
  },
  // 换歌词：建立一次画面，之后只改 class 和 CSS 变量
  setLines(lines, tr, fixed) {
    this.lines = lines; this.cur = -2;
    const word = (l) => {
      let out = '', open = false;
      l.words.forEach((w, k) => {
        const nx = l.words[k + 1], glue = !w.sp && nx && /[\p{Script=Latin}'’-]$/u.test(w.text) && /^[\p{Script=Latin}'’-]/u.test(nx.text);
        if (glue && !open) { out += '<span class="wg">'; open = true; }
        out += `<span class="w">${escH(w.text)}</span>`;
        if (!glue && open) { out += '</span>'; open = false; }
        if (w.sp) out += ' ';
      });
      return out;
    };
    // 有真的字级时间才逐字；没有就整句一起亮（不假装逐字）
    q$('#lyLines').innerHTML = lines.length
      ? lines.map((l, i) => `<div class="ly${fixed ? ' fixed' : ''}${l.real ? '' : ' whole'}" data-i="${i}"><div class="lyt">${l.real ? word(l) : escH(l.text || '♪')}</div>${tr?.[i] ? `<div class="lytr">${escH(tr[i])}</div>` : ''}</div>`).join('')
      : `<div class="lystatus">${escH(this.src.empty())}</div>`;
    this.els = [...q$('#lyLines').querySelectorAll('.ly')].map((el) => ({ el, w: [...el.querySelectorAll('.w')].map((n) => ({ n, x: -1 })) }));
    q$('#lyMirror').textContent = '';
  },
  setX(o, x) { x = Math.round(x * 1000) / 1000; if (o.x === x) return; o.x = x; o.n.style.setProperty('--x', `${100 - x * 100}%`); o.n.classList.toggle('up', x > 0); },

  index(p) { let k = -1; for (let i = 0; i < this.lines.length; i++) { if (this.lines[i].show <= p) k = i; else break; } return k; },
  centre(behavior) {
    const box = q$('#lyLines'), el = this.els?.[Math.max(0, this.cur)]?.el;
    if (el && performance.now() > this.scrollHold) box.scrollTo({ top: el.offsetTop - box.clientHeight / 2 + el.clientHeight / 2, behavior });
  },
  frame() {
    const c = this.src.clock(), song = this.src.song(); if (!c) return;
    const jumped = this.clk.read(c.t, c.playing, c.rate), p = this.clk.p;
    const v = q$('#lyricView');
    if (v.classList.contains('playing') !== c.playing) { v.classList.toggle('playing', c.playing); q$('#dkPlay').textContent = c.playing ? '⏸' : '▶'; q$('#dkPlay').title = c.playing ? '暂停' : '播放'; }
    const dur = song?.dur || 0, prog = dur ? Math.max(0, Math.min(1, (song.pos ?? p) / dur)) : 0;
    if (!this.drag) this.paintBar(prog);
    this.wave(c.playing);
    if (!this.els?.length) return;

    const i = this.index(p), changed = i !== this.cur;
    if (changed) {
      const far = Math.abs(i - this.cur) > 2; this.cur = i;
      this.els.forEach((o, k) => {
        const d = Math.abs(k - i), cl = o.el.classList;
        cl.toggle('on', k === i); cl.toggle('past', k < i); cl.toggle('n1', d === 1); cl.toggle('n2', d === 2);
        if (k !== i) for (const w of o.w) this.setX(w, k < i ? 1 : 0); // 唱过的填满、没唱到的清空（往回拖也对）
      });
      this.centre(far ? 'auto' : 'smooth');
      const m = q$('#lyMirror'), txt = this.lines[i]?.text || '';
      if (m.textContent !== txt) { m.textContent = txt; m.style.animation = 'none'; m.offsetWidth; m.style.animation = ''; }
    }
    const L = this.lines[i], o = this.els[i]; let wi = -1, wp = 0;
    if (L?.real) L.words.forEach((W, k) => {
      const x = Math.max(0, Math.min(1, (p - W.t) / Math.max(0.05, W.end - W.t)));
      if (p >= W.t) { wi = k; wp = x; }
      this.setX(o.w[k], x);
    });
    this.state = { line: i, word: wi, progress: Math.round(wp * 1000) / 1000, lineProgress: L ? Math.round(Math.max(0, Math.min(1, (p - L.t) / Math.max(0.05, L.end - L.t))) * 1000) / 1000 : 0, t: Math.round(p * 1000) / 1000, level: L ? (L.real ? 'word' : 'line') : '-', playing: c.playing, rate: c.rate, jumps: this.clk.jumps };
    if (this.debug) {
      const s = this.state, key = `${i}|${wi}|${c.playing}`;
      if (key !== this.dbgKey || jumped) { this.dbgKey = key; console.log('[歌词]', JSON.stringify(s)); }
      q$('#lyDebug').textContent = `行 ${i} / ${this.lines.length - 1}   字 ${wi} / ${L?.real ? L.words.length - 1 : '-'}   ${L?.real ? '逐字' : '逐行'}\n字进度 ${s.progress.toFixed(3)}   行进度 ${s.lineProgress.toFixed(3)}\n听到 ${s.t.toFixed(3)}s   ${c.playing ? '播放' : '暂停'} ×${c.rate}   跳转 ${s.jumps} 次\n${Object.entries(this.src.info?.() || {}).map(([k, x]) => `${k} ${x}`).join('\n')}`;
    }
  },
  paintBar(f, drag) {
    const d = this.src.song()?.dur || 0, key = Math.round(f * 2000);
    if (key === this.barKey) return; this.barKey = key;
    const v = q$('#lyricView'), bar = q$('#dkBar');
    v.style.setProperty('--prog', f.toFixed(4));
    // 唱臂一小步一小步走：每帧都改会让过渡动画一直重来、到不了位
    const arm = (Math.round(f * 40) / 40).toFixed(3); if (arm !== this.armAt) { this.armAt = arm; v.style.setProperty('--arm', arm); }
    if (!drag) bar.value = Math.round(f * 1000);
    q$('#dkNow').textContent = mmss(f * d); q$('#dkDur').textContent = mmss(d);
  },
  wave(playing) {
    const cv = q$('#dkWave'), now = performance.now(); if (now - (this.waveAt || 0) < 33) return; this.waveAt = now;
    const W = cv.clientWidth, H = cv.clientHeight, r = Math.min(2, devicePixelRatio || 1); if (!W) return;
    if (cv.width !== Math.round(W * r)) { cv.width = Math.round(W * r); cv.height = Math.round(H * r); }
    const n = 48, live = this.src.bars?.(n), g = cv.getContext('2d'); this.lv ||= new Float32Array(n);
    g.setTransform(r, 0, 0, r, 0, 0); g.clearRect(0, 0, W, H);
    for (let k = 0; k < n; k++) {
      // 没有共享声音时拿不到波形：用平静的起伏代替
      const want = live ? Math.min(1, live[k] * 1.6) : playing ? 0.16 + 0.1 * Math.sin(now / 420 + k * 0.5) : 0.05;
      this.lv[k] += (want - this.lv[k]) * 0.45;
      const h = Math.max(2, this.lv[k] * H), w = W / n;
      g.fillStyle = `rgba(255,255,255,${0.25 + 0.55 * (k / n)})`; g.beginPath(); g.roundRect(k * w + w * 0.2, (H - h) / 2, w * 0.6, h, w * 0.3); g.fill();
    }
  },
};
