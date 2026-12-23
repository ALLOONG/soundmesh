// SoundMesh 3：把电脑的声音同步送到手机、平板、电脑一起播放。只做三件事：连得稳、声音好、对得齐。
import { Host, Node, packBin, turnCheck } from './net.js';
import { Clock } from './clock.js';
import { Player } from './player.js';
import { Capture } from './capture.js';
import { MicRecorder, makeCode, findCodes, toRate, median, measureLevels } from './calib.js';
import { lyrics } from './lyrics.js';
import { stage } from './stage.js';
import { Loudness, toneSpec } from './sound.js';

const VER = 3;
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));
const rid = (n) => Array.from(crypto.getRandomValues(new Uint8Array(n)), (b) => 'abcdefghjkmnpqrstuvwxyz23456789'[b % 31]).join('');
const store = { get: (k, d) => { try { const v = localStorage.getItem(k); return v === null ? d : JSON.parse(v); } catch { return d; } }, set: (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} } };
const r1 = (v) => Math.round(v * 10) / 10, r2 = (v) => Math.round(v * 100) / 100;
const hostNow = () => performance.now();
function toast(t, ms = 3500) { const el = $('#toast'); el.textContent = t; el.hidden = false; clearTimeout(toast.t); toast.t = setTimeout(() => (el.hidden = true), ms); }
// 手机还是平板：浏览器名字不可靠（iPad 自称 Mac、很多安卓平板被当成手机），再看触控和屏幕大小（短边 ≥ 600 算平板）
function deviceType() {
  const u = navigator.userAgent, touch = navigator.maxTouchPoints > 1, short = Math.min(screen.width, screen.height);
  if (/iPad/.test(u) || (/Macintosh/.test(u) && touch)) return 'tablet';
  if (/iPhone|iPod/.test(u)) return 'phone';
  if (/Android/.test(u)) return short >= 600 || !/Mobile/.test(u) ? 'tablet' : 'phone';
  if (touch && short >= 600 && !/Windows|CrOS|Linux x86/.test(u)) return 'tablet';
  return /Mobi/.test(u) ? 'phone' : 'computer';
}
const TYPE = { phone: '📱 手机', tablet: '📟 平板', computer: '💻 电脑' };
// 按设备类型调整连线：手机、平板的 Wi-Fi 会省电休眠、浏览器在背景会被放慢，网络比较“一阵一阵”的，
// 所以等回应的时间放宽一点（不要因为一下下没回应就整个重连，重连反而更伤）；送声音时堆积的上限也比较小（塞住时早点丢，不要越积越多）
const PROFILE = {
  computer: { choke: 512 * 1024, welcome: 7000, stall: 5000 },
  tablet: { choke: 384 * 1024, welcome: 9000, stall: 7000 },
  phone: { choke: 256 * 1024, welcome: 9000, stall: 7000 },
};
const prof = (t) => PROFILE[t] || PROFILE.phone;

// 16 位 PCM（加 TPDF 抖动，量化噪声变成听不出来的平坦底噪）。48kHz 立体声 ≈ 1.5 Mbps，Wi-Fi 绰绰有余
function encode(L, R) {
  const n = L.length, o = new Int16Array(n * 2);
  for (let i = 0; i < n; i++) {
    const d1 = Math.random() - Math.random(), d2 = Math.random() - Math.random();
    o[2 * i] = Math.max(-32768, Math.min(32767, Math.round(L[i] * 32767 + d1)));
    o[2 * i + 1] = Math.max(-32768, Math.min(32767, Math.round(R[i] * 32767 + d2)));
  }
  return o;
}
function decode(u8) {
  const pcm = new Int16Array(u8.buffer.slice(u8.byteOffset, u8.byteOffset + (u8.byteLength & ~3))), n = pcm.length >> 1;
  const L = new Float32Array(n), R = new Float32Array(n);
  for (let i = 0; i < n; i++) { L[i] = pcm[2 * i] / 32768; R[i] = pcm[2 * i + 1] / 32768; }
  return [L, R];
}

// =====================================================================
// 控制端
// =====================================================================
const host = {
  devs: new Map(), ld: 300, lagMax: 0, lagHist: [], lateAt: 0, floor: 150,
  async start(code) {
    this.code = code;
    $('#landing').hidden = true; $('#hostView').hidden = false;
    const url = `${location.origin}${location.pathname}?r=${code}${new URLSearchParams(location.search).get('peer') ? '&peer=' + new URLSearchParams(location.search).get('peer') : ''}${new URLSearchParams(location.search).get('relay') ? '&relay=' + new URLSearchParams(location.search).get('relay') : ''}`;
    $('#roomCode').textContent = code; $('#joinUrl').textContent = url; $('#joinUrl').href = url;
    try { const q = window.qrcode(0, 'M'); q.addData(url); q.make(); $('#qr').innerHTML = q.createSvgTag(4, 0); $('#qrBigImg').innerHTML = q.createSvgTag(8, 0); } catch {}
    $('#qrBigCode').textContent = code;
    const showQr = () => ($('#qrBig').hidden = false);
    $('#qrBtn').onclick = showQr; $('#qr').onclick = showQr; $('#qrBig').onclick = () => ($('#qrBig').hidden = true);
    this.settings = { selfOn: true, distComp: true, autoLevel: true, tone: 1, mode: 'room', ...store.get('sm2-settings', {}) };
    $('#selfOn').checked = this.settings.selfOn; $('#distComp').checked = this.settings.distComp; $('#autoLevel').checked = this.settings.autoLevel;
    // 这台电脑自己也是一台喇叭
    this.selfPlayer = new Player({ now: hostNow, synced: true });
    this.addDev({ did: 'self', name: '这台电脑', type: 'computer' });
    this.link = new Host(code);
    this.link.addEventListener('status', (e) => {
      const s = e.detail;
      this.hConnMsg = { open: '✅ 房间已开好，等设备加入', connecting: '⏳ 正在登记房间…', taken: '⚠️ 这个房间码已经被用了，请重新整理换一个', 'signal-lost': '⚠️ 和配对服务器断了，自动重连中（已连上的设备不受影响）' }[s] || (String(s).startsWith('error:') ? '⚠️ 主通道出错，自动重试中（备用通道照常可用）' : s);
      this.renderConn();
    });
    this.link.addEventListener('msg', (e) => this.onMsg(e.detail.client, e.detail.msg));
    this.link.addEventListener('bin', (e) => this.onBin(e.detail.client, e.detail.data));
    this.link.addEventListener('gone', (e) => { const c = e.detail; for (const d of this.devs.values()) if (d.client === c) d.client = null; this.render(); });
    this.loud = new Loudness();
    this.cap = new Capture(hostNow, (ts, L, R) => this.onChunk(ts, L, R));
    this.cap.onStop = () => this.renderSource();
    window.addEventListener('message', (e) => { const d = e.data; if (e.source === window && d?.__soundmesh === 'tabStream' && d.id) this.share(() => this.cap.startTab(d.id, d.title)); });
    document.addEventListener('pointerdown', () => this.selfPlayer.unlock().then(() => this.render()).catch(() => {}), { once: true });
    setInterval(() => this.tick(), 1000);
    this.canvas.init(this);
    this.bindUI();
    lyrics.init(this);
    this.render();
    window.smHost = this;
  },
  addDev(info) {
    let d = this.devs.get(info.did);
    if (!d) {
      const saved = store.get('sm2-dev-' + info.did, {});
      const n = this.devs.size, ang = (n * 137.5 * Math.PI) / 180;
      d = { did: info.did, name: saved.name || info.name, type: saved.type || info.type, typeSet: !!saved.type, x: saved.x ?? Math.cos(ang) * 1.5, y: saved.y ?? Math.sin(ang) * 1.5 - 0.5, vol: saved.vol ?? 1, trim: saved.trim ?? 0, calibrated: !!saved.calibrated, lvl: saved.lvl ?? 0, lvlSet: !!saved.lvlSet, lat: Number.isFinite(saved.lat) ? saved.lat : null, stats: {}, statsAt: 0, lastPing: 0, client: null };
      this.devs.set(info.did, d);
    }
    if (info.name) d.name = info.name;
    if (info.type && !d.typeSet) d.type = info.type;
    return d;
  },
  save(d) { store.set('sm2-dev-' + d.did, { name: d.name, x: d.x, y: d.y, vol: d.vol, trim: d.trim, calibrated: d.calibrated, lvl: d.lvl, lvlSet: d.lvlSet, lat: d.lat, type: d.typeSet ? d.type : undefined }); },
  online(d) { return d.did === 'self' ? this.settings.selfOn : !!d.client && hostNow() - d.lastPing < 6000; },
  active() { return [...this.devs.values()].filter((d) => this.online(d)); },

  onMsg(c, m) {
    if (!m || typeof m !== 'object') return;
    if (m.t === 'hello') {
      // 版本不一样（例如手机还开着旧的网页）：直接告诉它重新整理，不要用不对的规则硬连
      if (m.ver !== VER) { this.link.send(c, { t: 'old', ver: VER }); return; }
      // 打招呼可以重复送（手机没收到回应就每 0.4 秒再送一次）；每次都回应，不会出错
      const d = this.addDev({ did: String(m.did).slice(0, 20), name: String(m.name || '').slice(0, 24), type: m.type });
      const old = d.client;
      if (old && old !== c) {
        // 同一台设备换了新连线：旧的作废。如果是“另一个分页”（sid 不同），先告诉旧分页它被取代了，叫它别再重连来抢
        if (old.sid && m.sid && old.sid !== m.sid) this.link.send(old, { t: 'replaced' });
        setTimeout(() => { try { this.link.drop(old); } catch {} }, 300);
      }
      d.hellos = (d.hellos || 0) + 1;
      if (old !== c) { d.links = (d.links || 0) + 1; d.client = c; }
      c.did = d.did; c.sid = m.sid; d.sid = m.sid; d.build = m.build; d.lastPing = hostNow(); d.via = c.via;
      this.link.send(c, { t: 'welcome', ver: VER, build: BUILD, c: m.c, s: hostNow() });
      this.sendPlan(d);
      if (this.lySong) this.link.send(c, { t: 'song', ...this.lySong });
      if (this.lyTime) this.link.send(c, { t: 'time', ...this.lyTime });
      if (old !== c) this.render();
      return;
    }
    if (m.t === 'ping') {
      // 对时：不认识这条连线（例如控制端重新整理过）就请它重新打招呼；认识就一定回应
      if (!c.did) { this.link.send(c, { t: 'who' }); return; }
      this.link.send(c, { t: 'pong', c: m.c, s: hostNow() });
      const d = this.devs.get(c.did);
      if (d) { d.pings = (d.pings || 0) + 1; if (d.client === c) d.lastPing = hostNow(); }
      return;
    }
    const d = c.did && this.devs.get(c.did);
    if (!d || d.client !== c) return;
    if (m.t === 'stats') {
      const prevLate = d.stats?.late;
      d.stats = m.s || {}; d.statsAt = Date.now();
      if (Number.isFinite(prevLate) && d.stats.late > prevLate + 2 && !this.calibrating && Date.now() - (this.calEndAt || 0) > 5000) this.lateAt = Date.now(), this.raiseLd(`${d.name} 的声音来不及播`);
    } else if (m.t === 'micReady' || m.t === 'micErr' || m.t === 'recDone') { (this.waiters ||= {})[d.did]?.(m); }
    else if (m.t === 'ctl') { if (['prev', 'next', 'play', 'pause', 'seek'].includes(m.cmd)) lyrics.ctl(m.cmd, Number(m.val) || 0); }
    else if (m.t === 'rename') { d.name = String(m.name || '').slice(0, 24); this.save(d); this.render(); }
  },
  onBin(c, { hdr, payload }) {
    const d = c.did && this.devs.get(c.did);
    if (!d || hdr.k !== 'rec') return;
    (this.recParts ||= {})[d.did] ||= [];
    this.recParts[d.did][hdr.i] = payload.slice();
  },

  // ---------- 计划：每台设备的延迟、音量、缓冲 ----------
  distDelay(d) {
    if (!this.settings.distComp || d.calibrated) return 0;
    const all = this.active(), dist = (x) => Math.hypot(x.x, x.y);
    const far = Math.max(0, ...all.filter((x) => !x.calibrated).map(dist));
    return ((far - dist(d)) / 343) * 1000; // 近的等远的：声音同时到你耳朵
  },
  // ---------- 自动音量平衡 ----------
  // 没量过：按画布上离“你”的距离估算（声音距离每远一倍小 6 dB）：近的调小，等于最远那台的音量。
  // 量过（校准时麦克风在你的位置实际量）：用量到的结果，已经包含距离和每台喇叭本身大小声的差别。
  // 只会调小、不会放大（放大会爆音）；最小声的那台保持 100%。
  distOf(d) { return Math.max(0.15, Math.hypot(d.x, d.y)); },
  autoDb(d) {
    if (!this.settings.autoLevel) return 0;
    if (d.lvlSet) return d.lvl;
    const far = Math.max(0, ...this.active().filter((x) => !x.lvlSet).map((x) => this.distOf(x)));
    return far ? Math.min(0, Math.max(-30, 20 * Math.log10(this.distOf(d) / far))) : 0; // 只调小，绝不放大（例如不在线的设备离得更远）
  },
  // 以你为中心：每台的方向（左右），按音量（能量）加权。左右两边的能量要一样，声音才会像是从你正前方来，
  // 不会觉得大部分声音都从右边（或左边）来。只把“比较响的那一边”调小，不放大；你手动设的音量不算在里面
  centre() {
    if (!this.settings.autoLevel) return null;
    let L = 0, R = 0, sx = 0, sy = 0, n = 0;
    for (const x of this.active()) {
      const dist = this.distOf(x), ux = x.x / dist, uy = x.y / dist, g2 = 10 ** (this.autoDb(x) / 10);
      if (ux < -0.1) L += g2 * -ux; else if (ux > 0.1) R += g2 * ux;
      sx += g2 * ux; sy += g2 * uy; n++;
    }
    if (n < 2) return null;
    const k = L > 0 && R > 0 ? Math.max(-12, 10 * Math.log10(Math.min(L, R) / Math.max(L, R))) : 0;
    return { side: L > R ? -1 : 1, k, oneSide: (L === 0) !== (R === 0), sx, sy };
  },
  centreDb(d, c = this.centre()) {
    if (!c || !c.k) return 0;
    const ux = d.x / this.distOf(d);
    return (c.side > 0 ? ux > 0.1 : ux < -0.1) ? c.k : 0; // 比较响的那一边整边一起调小，左右能量刚好相等
  },
  // 最后的增益：手动音量 × 距离/实测平衡 × 左右置中
  gainOf(d) { return d.vol * 10 ** (this.levelDb(d) / 20); },
  // 低音主力：最有力的那台（电脑 > 平板 > 手机）；同类型里选被调小最少的
  mainDev() {
    const rank = { computer: 2, tablet: 1, phone: 0 };
    return this.active().filter((d) => d.vol > 0).sort((a, b) => (rank[b.type] ?? 2) - (rank[a.type] ?? 2) || this.autoDb(b) - this.autoDb(a))[0] || null;
  },
  // 自动调整的分贝。开了音效时，主力最多只调小几 dB：以前会把电脑压到跟最小声的手机一样，整体就没力了
  levelDb(d, c) {
    const a = this.autoDb(d) + this.centreDb(d, c);
    return this.settings.tone && this.mainDev() === d ? Math.max(this.settings.tone === 2 ? -2 : -4, a) : a;
  },
  centreTxt() {
    const c = this.centre(); if (!c) return '';
    if (c.oneSide) return '⚠️ 设备全在同一边，声音只能从那边来：把一台放到另一边';
    // 调整后的声音中心（能量加权方向）
    let sx = 0, sy = 0;
    for (const x of this.active()) { const dist = this.distOf(x), g2 = 10 ** (this.levelDb(x, c) / 10); sx += g2 * x.x / dist; sy += g2 * x.y / dist; }
    const deg = Math.round((Math.atan2(sx, -sy) * 180) / Math.PI);
    return Math.abs(deg) <= 5 ? '🎯 声音中心：正前方' : `🎯 声音中心：偏${deg > 0 ? '右' : '左'} ${Math.abs(deg)}°`;
  },
  // 量过的设备被拖到新位置：按距离变化修正它的量测结果（保留每台喇叭本身的差别），再让最小声的那台回到 0 dB
  moveLevel(d, oldDist) {
    if (!d.lvlSet) return;
    d.lvl += 20 * Math.log10(this.distOf(d) / oldDist);
    const set = [...this.devs.values()].filter((x) => x.lvlSet), top = Math.max(...set.map((x) => x.lvl));
    for (const x of set) { x.lvl = Math.round(Math.max(-30, x.lvl - top) * 10) / 10; this.save(x); }
  },
  planOf(d) { return { D: r2(d.trim + this.distDelay(d)), vol: Math.round(this.gainOf(d) * 1e4) / 1e4, ld: this.ld, tone: this.calGen ? null : toneSpec(d.type, this.mainDev() === d, this.settings.tone) }; },
  // 你“听到”的声音比电脑抓到的晚多少（ms）：缓冲 + 这台的延迟 + 这台实际出声的延迟（喇叭/蓝牙/距离）。
  // 校准过的设备用校准时麦克风实际量到的（最准）；没校准的用到你的距离估算。取在线设备的中位数。歌词用它对齐声音。
  extraLat(d) { return d.calibrated && Number.isFinite(d.lat) ? d.lat : (this.distOf(d) / 343) * 1000; },
  heardDelay() {
    const act = this.active().filter((d) => d.vol > 0);
    if (!act.length) return this.ld;
    return median(act.map((d) => this.ld + this.planOf(d).D + this.extraLat(d)));
  },
  // 歌词/歌名送给所有设备（平板、手机的播放画面会显示）
shareSong(o) { this.lySong = o; this.tellAll({ t: 'song', ...o }); },
  shareTime(o) { this.lyTime = o; this.tellAll({ t: 'time', ...o }); },
  tellAll(m) { for (const d of this.devs.values()) if (d.client) this.link.send(d.client, m); },
  sendPlan(d) {
    const p = this.planOf(d);
    if (d.did === 'self') this.selfPlayer.setPlan(p);
    else if (d.client) this.link.send(d.client, { t: 'plan', ...p });
  },
  publish() { for (const d of this.devs.values()) this.sendPlan(d); this.render(); },
  raiseLd(why) {
    if (this.ld >= 2000 || Date.now() - (this.ldAt || 0) < 3000) return;
    this.ld = Math.min(2000, this.ld + 50); this.ldWhy = why; this.ldAt = Date.now();
    this.publish();
  },

  // ---------- 声音来源 ----------
  async share(fn) {
    try { await this.selfPlayer.unlock(); await fn(); this.renderSource(); toast('🎵 开始送声音'); }
    catch (e) { if (e?.name !== 'NotAllowedError') toast('❌ ' + (e.message || e)); this.renderSource(); }
  },
  onChunk(ts, L, R) {
    const lag = hostNow() - (ts + 20);
    if (Date.now() - (this.calEndAt || 0) > 3000) this.lagMax = Math.max(this.lagMax, lag);
    if (this.calGen) return; // 校准中：由校准串流接管
    lyrics.level(ts, L);
    lyrics.feed(ts, L, R); // 歌词“听歌对位置”：只复制一份去听，不改声音
    // 视频太小声：整体加大（对每台都一样，不影响同步）
    const pair = this.settings.tone ? this.loud.run([L, R], this.settings.tone === 2 ? 12 : 8) : [L, R];
    this.dispatch(ts, () => pair);
  },
  // 送一段声音给每台在线设备。planesFor(d) 回传这台要播的 [左, 右]（平常大家一样；校准时每台不同）
  dispatch(ts, planesFor) {
    const cache = new Map(); // 同一份声音只编码一次，送给每台
    for (const d of this.active()) {
      const pl = planesFor(d);
      if (!pl) continue;
      if (d.did === 'self') { this.selfPlayer.push(ts, [pl[0].slice(), pl[1].slice()]); continue; }
      if (!d.client) continue;
      if (this.link.buffered(d.client) > prof(d.type).choke) { d.choked = (d.choked || 0) + 1; continue; } // 网络塞住：先丢这段（设备会补偿），不要越积越多
      let buf = cache.get(pl);
      if (!buf) { buf = packBin({ k: 'a', ts: Math.round(ts * 1000) / 1000 }, encode(pl[0], pl[1])); cache.set(pl, buf); }
      this.link.sendBin(d.client, buf);
    }
  },

  // ---------- 每秒：缓冲自动调整、画面更新 ----------
  tick() {
    // 缓冲下限：最慢那台的网络往返一半 + 抖动 + 电脑处理延迟 + 余量
    const act = this.active().filter((d) => d.did !== 'self');
    const net = Math.max(0, ...act.map((d) => (d.stats.rtt || 0) / 2 + (d.stats.jitter || 0) * 3));
    this.lagHist.push(this.lagMax); this.lagMax = 0; if (this.lagHist.length > 30) this.lagHist.shift();
    const lag = Math.max(0, [...this.lagHist].sort((a, b) => b - a)[1] ?? 0); // 第二大：电脑偶尔卡一下（单次）不算
    this.floor = Math.round(Math.max(150, net + lag + 80));
    if (!this.calibrating) {
      // 只在有问题时加大（一次到位），播放中不自动调小：每次调整都要让设备移动播放位置，调来调去反而伤音质
      if (this.ld < this.floor) { this.ld = this.floor + 20; this.ldWhy = '网络或电脑变慢'; this.ldAt = Date.now(); this.publish(); }
      // 加大之后稳定了 60 秒：一次调回合适的大小（不是一点一点调）
      else if (this.ld > Math.max(300, this.floor + 80) && Date.now() - (this.ldAt || 0) > 60000 && Date.now() - this.lateAt > 60000) { this.ld = Math.max(300, this.floor + 40); this.ldWhy = ''; this.ldAt = Date.now(); this.publish(); }
    }
    this.render();
  },

  // ---------- 校准 ----------
  // 原理：校准音直接放进声音串流（和音乐走完全同一条路），每台设备一段专属的“声音指纹”，轮流出声，
  // 同一个麦克风录下来，只比较各设备“彼此之间”谁早谁晚，按差多少调整、再量一次，直到 1ms 内。
  calStreamStart(devs) {
    this.calStreamStop();
    const gen = { next: hostNow() - 20, byDid: {}, codes: Object.fromEntries(devs.map((d, i) => [d.did, makeCode(i, 48000)])) };
    gen.set = (sc) => { gen.byDid = {}; for (const c of sc) (gen.byDid[c.did] ||= []).push(c.ts); };
    this.calGen = gen;
    this.publish(); // 校准时每台都关掉音效，量到的才是喇叭本身
    const emit = (ts) => this.dispatch(ts, (d) => {
      const L = new Float32Array(960), code = gen.codes[d.did];
      if (code) for (const c0 of gen.byDid[d.did] || []) {
        const off = Math.round(((c0 - ts) / 1000) * 48000);
        if (off >= 960 || off + code.length <= 0) continue;
        for (let i = Math.max(0, off); i < Math.min(960, off + code.length); i++) L[i] += code[i - off] * 0.5;
      }
      return [L, L.slice()];
    });
    // 提前 400ms 送出：电脑偶尔卡一下也不会断音
    gen.timer = setInterval(() => { let k = 0; while (this.calGen === gen && gen.next <= hostNow() + 400 && k++ < 40) { emit(gen.next); gen.next += 20; } }, 10);
  },
  calStreamStop() { if (this.calGen) { clearInterval(this.calGen.timer); this.calGen = null; this.calEndAt = Date.now(); this.lagHist = []; this.publish(); } },
  async waitFor(did, ms) { return new Promise((res) => { const t = setTimeout(() => { delete this.waiters[did]; res(null); }, ms); (this.waiters ||= {})[did] = (m) => { clearTimeout(t); delete this.waiters[did]; res(m); }; }); },
  async openMic(micId) {
    if (micId === 'self') { const rec = new MicRecorder(this.selfPlayer.ctx, hostNow); await rec.start(); return { rec }; }
    const d = this.devs.get(micId);
    if (!d?.client) throw new Error('选的录音设备不在线');
    this.link.send(d.client, { t: 'micPrep' });
    const r = await this.waitFor(micId, 15000);
    if (!r) throw new Error(`${d.name} 没有回应（请确认它已经更新到新版本、画面开着）`);
    if (r.t === 'micErr') throw new Error(`${d.name} 打不开麦克风：${r.msg}（在那台设备上允许麦克风权限）`);
    return { d };
  },
  async recordUntil(mic, micId, end) {
    let data;
    if (mic.rec) { await sleep(end - hostNow()); const r = mic.rec.stop(); data = { rec: r.rec, sr: r.sr, startHost: r.startHost, inLat: r.inLat || 0 }; }
    else {
      (this.recParts ||= {})[micId] = [];
      this.link.send(mic.d.client, { t: 'measure', end });
      const r = await this.waitFor(micId, end - hostNow() + 30000);
      if (!r || r.t !== 'recDone') throw new Error('录音设备没有把录音传回来，请再试一次');
      // 录音走二进制通道、“传完了”走文字通道，两条通道彼此不保证顺序：等最后几段到齐（最多 5 秒）
      const parts = this.recParts[micId] || [], full = () => { for (let i = 0; i < r.n; i++) if (!parts[i]) return false; return true; };
      for (let t = 0; t < 100 && !full(); t++) await sleep(50);
      if (!full()) throw new Error('录音没有完整传回来，请再试一次');
      const total = parts.reduce((a, p) => a + p.length, 0), u8 = new Uint8Array(total);
      { let o = 0; for (const p of parts) { u8.set(p, o); o += p.length; } }
      const pcm = new Int16Array(u8.buffer, 0, u8.length >> 1), x = new Float32Array(pcm.length);
      for (let i = 0; i < pcm.length; i++) x[i] = pcm[i] / 32768;
      data = { rec: x, sr: r.rate, startHost: r.startHost, inLat: r.inLat || 0 };
    }
    if (window.__smFakeMicAsync) data = await window.__smFakeMicAsync(data); // 自动测试用
    return data;
  },
  async measure(devs, micId, reps, out, label, gap) {
    const mic = await this.openMic(micId);
    const T0 = hostNow() + 600, sched = [];
    for (let r = 0; r < reps; r++) devs.forEach((d, i) => sched.push({ did: d.did, ts: T0 + (r * devs.length + i) * gap + Math.random() * (gap > 1000 ? 300 : 200) }));
    const gains = new Map(devs.map((d) => [d.did, this.gainOf(d)])); // 量的这段时间每台实际的音量（之后用来换算）
    const ld0 = this.ld, D0 = new Map(devs.map((d) => [d.did, this.planOf(d).D])); // 量的这段时间的缓冲和延迟（算“实际出声延迟”用）
    const cdb = new Map(devs.map((d) => [d.did, this.centreDb(d)])); // 其中“左右置中”调了多少（量音量平衡时要扣掉）
    const lo = this.ld - 300, hi = this.ld + 1800, end = Math.max(...sched.map((x) => x.ts)) + hi + 250;
    out(`🔊 ${label}：各设备轮流发出“沙沙”校准音（每台 ${reps} 次），请保持安静、不要移动设备…（约 ${Math.ceil((end - hostNow()) / 1000)} 秒）`);
    this.calGen.set(sched);
    let data;
    try { data = await this.recordUntil(mic, micId, end); } finally { this.calGen?.set([]); }
    out('🧮 分析中…'); await sleep(30);
    if (data.sr > 24000) data = { ...data, rec: toRate(data.rec, data.sr, 24000), sr: 24000 };
    const plans = devs.map((d, i) => ({ did: d.did, idx: i, ts: sched.filter((x) => x.did === d.did).map((x) => x.ts) }));
    const res = findCodes(data, plans, lo, hi);
    const lv = measureLevels(data, plans, res);
    window.__smLastStream = res; window.__smLastLevels = lv;
    return devs.map((d, i) => {
      const f = res[i], heard = f.reps.filter((x) => x.val !== null && x.ratio > 4);
      const vals = heard.map((x) => x.val), m = median(vals);
      const close = vals.filter((v) => m !== null && Math.abs(v - m) <= 2); // 真实手机每次出声本来就会差 1–2ms
      const ok = close.length >= Math.max(2, Math.ceil(reps * 0.75)) && f.clarity > 4 && f.unique < 0.8;
      const rough = !ok && heard.length >= 2 && f.clarity > 5 && f.unique < 0.8 ? m : null;
      return { d, lv: lv[i], gain: gains.get(d.did), cdb: cdb.get(d.did) || 0, ok, rough, val: ok ? median(close) : null, lat: ok ? median(close) - ld0 - D0.get(d.did) : null, heard: heard.length, of: reps, spread: close.length > 1 ? Math.max(...close) - Math.min(...close) : null, clarity: f.clarity };
    });
  },
  // 校准前检查：声音有没有被挡住、是不是在后台、连接是不是还活着、有没有在收声音
  async preflight(devs, out) {
    const why = (d) => {
      if (d.vol === 0) return '它的音量是 0：把音量调上来';
      if (d.did === 'self') return this.selfPlayer.running ? null : '电脑这边的声音还没开启：在这个网页上点一下';
      const s = d.stats || {}, age = Date.now() - (d.statsAt || 0);
      if (age > 5000) return '收不到它的回报（连接卡住了）：在那台设备上重新整理网页、重新加入';
      if (!s.unlocked) return '它的声音还没开启：在那台设备的画面上点一下';
      if (s.hidden) return '它的网页在后台或锁屏了：切回 SoundMesh、保持亮屏';
      if (!s.synced) return '它的时间还没对好：等几秒';
      return null;
    };
    for (const d of devs) if (d.client) this.link.send(d.client, { t: 'wake' });
    await sleep(1500);
    const t0 = Date.now();
    let bad = devs.map((d) => [d, why(d)]).filter((x) => x[1]);
    while (bad.length && Date.now() - t0 < 20000) {
      out(`🔎 校准前检查：这些设备现在可能发不出声音——<ul>${bad.map(([d, w]) => `<li><b>${esc(d.name)}</b>：${w}</li>`).join('')}</ul><div class="muted">修好会自动开始；${Math.ceil((20000 - (Date.now() - t0)) / 1000)} 秒后先校准其他设备。</div>`);
      await sleep(1000);
      if ((Date.now() - t0) % 4000 < 1000) for (const d of devs) if (d.client) this.link.send(d.client, { t: 'wake' });
      bad = devs.map((d) => [d, why(d)]).filter((x) => x[1]);
    }
    return { ok: devs.filter((d) => !bad.some((b) => b[0] === d)), bad };
  },
  // 一轮量测之后：算出每台“音量 100%、不调整时”在你位置的音量，最小声的那台当基准，其他调小到一样
  // 返回这一轮实际听到（已套用目前的调整）各设备之间最大差几 dB
  levelStep(rows, hist) {
    const lv = rows.filter((r) => r.lv && r.lv.db !== null && r.lv.n >= 2 && r.gain > 0);
    if (lv.length < 2) return null;
    const heard = lv.map((r) => r.lv.db - 20 * Math.log10(r.d.vol) - r.cdb); // 扣掉你手动设的音量（你的偏好）和左右置中（故意的），只看每台本身
    const spread = Math.max(...heard) - Math.min(...heard);
    for (const r of lv) (hist.get(r.d) || hist.set(r.d, []).get(r.d)).push(r.lv.db - 20 * Math.log10(r.gain));
    const est = new Map([...hist].filter(([d]) => lv.some((r) => r.d === d)).map(([d, v]) => [d, median(v)]));
    const ref = Math.min(...est.values());
    const next = new Map([...est].map(([d, v]) => [d, Math.round(Math.max(-30, ref - v) * 10) / 10]));
    return { spread, next, est, ref };
  },
  async calibrate(opt = {}) {
    if (this.calibrating) return;
    const levelOnly = !!opt.levelOnly;
    if (levelOnly && !this.settings.autoLevel) return toast('先打开“自动平衡音量”');
    const out = (h) => ($('#calOut').innerHTML = h);
    const micId = $('#calMic').value;
    let devs = this.active();
    if (micId !== 'self' && !this.online(this.devs.get(micId) || {})) return toast('选的录音设备不在线');
    this.calibrating = true; $('#calBtn').disabled = true; $('#lvlBtn').disabled = true;
    const before = new Map([...this.devs.values()].map((d) => [d, { trim: d.trim, calibrated: d.calibrated, lvl: d.lvl, lvlSet: d.lvlSet, lat: d.lat }]));
    const skipped = [], hist = [], lvHist = new Map(), lvTrend = [];
    let rows = null, first = null, done = false, lvDone = !this.settings.autoLevel, lvFail = 0, lvLast = null;
    try {
      await this.selfPlayer.unlock();
      const pre = await this.preflight(devs, out);
      skipped.push(...pre.bad); devs = pre.ok;
      if (devs.length < 2) throw new Error('至少要两台设备能出声才能对齐。' + skipped.map(([d, w]) => `${d.name}：${w}`).join('；'));
      // 校准量的是在麦克风位置实际听到的时间，已经包含距离：先把距离补偿、旧的校准结果拿掉，从零开始量
      if (!levelOnly) for (const d of devs) { d.calibrated = true; }
      this.publish();
      const got0 = new Map(devs.map((d) => [d, d.stats?.got]));
      this.calStreamStart(devs);
      await sleep(2600);
      // 确认每台真的收到了校准串流（显示已连接、但数据过不去的，先排除）
      for (const d of [...devs]) if (d.did !== 'self' && got0.get(d) !== undefined && d.stats?.got === got0.get(d)) { skipped.push([d, '它收不到声音数据（显示已连接，但数据过不去）：在那台设备上重新整理网页再加入']); devs.splice(devs.indexOf(d), 1); }
      if (devs.length < 2) throw new Error('能收到声音的设备不到两台：' + skipped.map(([d, w]) => `${d.name}：${w}`).join('；'));
      for (let it = 1; it <= (levelOnly ? 4 : 6); it++) {
        const near = levelOnly || (rows && rows.every((r) => r.ok || r.rough !== null));
        rows = await this.measure(devs, micId, 4, out, it === 1 ? (levelOnly ? '量音量' : '测量') : `调整后再量一次（第 ${it} 轮）`, near ? 700 : 1500);
        first ||= rows;
        // 音量：量到就调；调完下一轮再量一次确认（差 1 dB 内才算完成）
        if (!lvDone) {
          const st = this.levelStep(rows, lvHist);
          if (!st) { if (++lvFail >= 2) lvDone = true; }
          else {
            lvTrend.push(st.spread); lvLast = st;
            if (st.spread <= 1) lvDone = true;
            else {
              for (const [d, v] of st.next) { d.lvl = v; d.lvlSet = true; }
              if (lvTrend.length >= 4) lvDone = true; // 量了 4 轮还差 1 dB 以上：用目前最可靠的估计，不再继续
            }
          }
        }
        if (levelOnly) { if (lvDone) break; this.publish(); out('⏳ 已调整音量，等设备套用…'); await sleep(1500); continue; }
        const good = rows.filter((r) => r.ok), rough = rows.filter((r) => !r.ok && r.rough !== null);
        if (rough.length && good.length + rough.length >= 2) {
          const all = [...good.map((r) => [r, r.val]), ...rough.map((r) => [r, r.rough])], E = Math.max(...all.map((x) => x[1]));
          hist.push(E - Math.min(...all.map((x) => x[1])));
          const nl = new Map(all.map(([r, v]) => [r.d, r.d.trim + (E - v)])), mn = Math.min(...nl.values());
          for (const [d, v] of nl) d.trim = r2(Math.max(0, Math.min(1000, v - mn)));
          this.publish(); out('⏳ 先粗调，等设备套用…'); await sleep(1500); continue;
        }
        if (good.length < 2) break;
        const E = Math.max(...good.map((r) => r.val)), spread = E - Math.min(...good.map((r) => r.val));
        hist.push(spread);
        if (spread <= 1) done = true;
        else {
          done = false;
          const nl = new Map(good.map((r) => [r.d, r.d.trim + (E - r.val)])), mn = Math.min(...nl.values());
          for (const [d, v] of nl) d.trim = r2(Math.max(0, Math.min(1000, v - mn)));
        }
        if (done && lvDone) break;
        this.publish(); out('⏳ 已调整，等设备套用…'); await sleep(1500);
      }
      // 记下每台“实际出声”的延迟（喇叭、蓝牙、到你的距离）：歌词靠它对齐你听到的声音
      for (const r of rows || []) if (r.ok && Number.isFinite(r.lat) && r.lat > -50 && r.lat < 1500) r.d.lat = r2(r.lat);
      for (const d of devs) this.save(d);
      const lvHtml = this.levelReport(devs, lvTrend, lvLast, lvDone, first);
      if (levelOnly) {
        out(lvHtml || '⚠️ 没量到足够清楚的声音，音量没有改。靠近一点、安静一点再试。');
        this.undo = before; $('#calUndo').hidden = false;
        return;
      }
      const fE = Math.max(...first.filter((r) => r.ok || r.rough !== null).map((r) => (r.ok ? r.val : r.rough)), -Infinity);
      const lE = Math.max(...rows.filter((r) => r.ok).map((r) => r.val), -Infinity);
      const table = `<table><tr class="muted"><td>设备</td><td>校准前</td><td>校准后</td><td>延迟微调</td></tr>${devs.map((d) => {
        const f = first.find((r) => r.d === d), l = rows.find((r) => r.d === d), fv = f?.ok ? f.val : f?.rough;
        const pre = fv != null ? (fE - fv < 0.05 ? '最晚的那台' : `早 ${(fE - fv).toFixed(1)} ms`) : '—';
        const post = l?.ok ? `${Math.abs(lE - l.val) <= 1 ? '✅' : '🔧'} ${(lE - l.val).toFixed(2)} ms` : `<span class="bad">没听清楚</span><div class="muted">${l && l.heard ? `听到 ${l.heard}/${l.of} 次但不一致：靠近一点、安静一点再试` : '没录到它的声音：确认它在放声音、音量够大、离麦克风近一点'}</div>`;
        return `<tr><td>${esc(d.name)}</td><td>${pre}</td><td>${post}</td><td class="muted">${before.get(d).trim} → ${d.trim} ms</td></tr>`;
      }).join('')}</table>`;
      const sk = skipped.length ? `<div class="warn">⚠️ 这次没有校准：${skipped.map(([d, w]) => `<div><b>${esc(d.name)}</b>：${w}</div>`).join('')}</div>` : '';
      const trend = hist.length ? `<div class="muted">每一轮各设备之间最大差距：${hist.map((v) => v.toFixed(2) + ' ms').join(' → ')}</div>` : '';
      out(done ? `✅ 校准完成：实际量到各设备之间最多差 <b>${hist[hist.length - 1].toFixed(2)} ms</b>${table}${sk}${trend}<div class="muted">量的是麦克风位置听到的时间，请在那个位置听（声音每 1 ms 走 34 cm）。</div>${lvHtml}`
        : `⚠️ 还没对齐到 1 ms 内${hist.length ? `（目前最多差 ${hist[hist.length - 1].toFixed(2)} ms）` : ''}。${table}${sk}${trend}<div class="muted">可以再按一次继续；如果每次都差很多，请截图给我。</div>${lvHtml}`);
      this.undo = before; $('#calUndo').hidden = false;
    } catch (e) {
      for (const [d, b] of before) Object.assign(d, b);
      out('❌ ' + esc(e.message || String(e)));
    } finally {
      this.calStreamStop(); this.calibrating = false; $('#calBtn').disabled = false; $('#lvlBtn').disabled = false; this.publish();
    }
  },
  levelReport(devs, trend, last, ok, first) {
    if (!this.settings.autoLevel) return '';
    if (!last) return '<div class="warn">🔊 音量平衡：没量到足够清楚的声音，音量没有改（靠近一点、安静一点再试）。</div>';
    const clip = (first || []).filter((r) => r.lv?.clipped).map((r) => r.d.name);
    const set = devs.filter((d) => d.lvlSet), q = set.reduce((a, d) => (d.lvl > (a?.lvl ?? -99) ? d : a), null);
    const rows = set.map((d) => `<tr><td>${esc(d.name)}</td><td>${d.lvl > -0.05 ? '保持 100%（最小声）' : `调小 ${(-d.lvl).toFixed(1)} dB（${Math.round(10 ** (d.lvl / 20) * 100)}%）`}</td></tr>`).join('');
    const tr = trend.map((v) => v.toFixed(1) + ' dB').join(' → ');
    ok = last.spread <= 1;
    return `<div class="${ok ? '' : 'warn'}" style="margin-top:8px">🔊 <b>音量平衡${ok ? '完成' : '还没到 1 dB 内'}</b>：在你的位置，各设备之间音量差 ${tr}</div>
      <table><tr class="muted"><td>设备</td><td>自动调整</td></tr>${rows}</table>
      ${q ? `<div class="muted">想整体更大声：把 <b>${esc(q.name)}</b> 本身的音量键调大（其他设备也一起调大），再按“🔊 只平衡音量”。网页这边只会把大声的调小、不会放大，所以音质不会受损。</div>` : ''}
      ${clip.length ? `<div class="warn">⚠️ ${clip.map(esc).join('、')} 太大声或离麦克风太近，有几次录到爆音（那几次没采用）。</div>` : ''}`;
  },

  // ---------- 画面 ----------
  bindUI() {
    $('#shareBtn').onclick = () => this.share(() => this.cap.startShare());
    $('#stopBtn').onclick = () => { this.cap.stop(); this.renderSource(); };
    $('#selfOn').onchange = (e) => { this.settings.selfOn = e.target.checked; store.set('sm2-settings', this.settings); this.publish(); };
    $('#distComp').onchange = (e) => { this.settings.distComp = e.target.checked; store.set('sm2-settings', this.settings); this.publish(); };
    $('#calBtn').onclick = () => this.calibrate();
    $('#lvlBtn').onclick = () => this.calibrate({ levelOnly: true });
    const showTone = () => { for (const b of $('#toneSeg').children) b.classList.toggle('on', Number(b.dataset.v) === this.settings.tone); };
    $('#toneSeg').onclick = (e) => { const b = e.target.closest('[data-v]'); if (!b) return; this.settings.tone = Number(b.dataset.v); if (!this.settings.tone) this.loud = new Loudness(); store.set('sm2-settings', this.settings); showTone(); this.publish(); };
    showTone();
    $('#autoLevel').onchange = (e) => { this.settings.autoLevel = e.target.checked; store.set('sm2-settings', this.settings); this.publish(); };
    const setMode = (m) => { this.settings.mode = m; store.set('sm2-settings', this.settings); $('#modeRoom').classList.toggle('on', m === 'room'); $('#modeDesk').classList.toggle('on', m === 'desk'); this.canvas.fit(); this.canvas.draw(); };
    $('#modeRoom').onclick = () => setMode('room'); $('#modeDesk').onclick = () => setMode('desk');
    setMode(this.settings.mode || 'room');
    $('#copyLink').onclick = async () => { try { await navigator.clipboard.writeText($('#joinUrl').href); toast('已复制加入链接'); } catch { toast($('#joinUrl').href); } };
    $('#devList').addEventListener('pointerdown', (e) => { if (e.target.closest('input,button')) return; const did = e.target.closest('[data-did]')?.dataset.did; if (did) this.select(did); });
    $('#calUndo').onclick = () => { if (!this.undo) return; for (const [d, b] of this.undo) { Object.assign(d, b); this.save(d); } this.undo = null; $('#calUndo').hidden = true; $('#calOut').textContent = '已撤销校准'; this.publish(); };
    $('#calReset').onclick = () => { for (const d of this.devs.values()) { d.trim = 0; d.calibrated = false; d.lvl = 0; d.lvlSet = false; this.save(d); } $('#calOut').textContent = '已清除所有校准，延迟和音量都改用位置估算'; this.publish(); };
    $('#devList').addEventListener('input', (e) => {
      const el = e.target, d = this.devs.get(el.closest('[data-did]')?.dataset.did);
      if (!d) return;
      if (el.dataset.k === 'vol') { d.vol = Number(el.value) / 100; el.nextElementSibling.textContent = el.value + '%'; }
      if (el.dataset.k === 'trim') d.trim = Math.max(0, Math.min(1000, Number(el.value) || 0));
      this.save(d); this.sendPlan(d);
    });
    $('#devList').addEventListener('click', (e) => {
      const b = e.target.closest('button'), d = b && this.devs.get(b.closest('[data-did]')?.dataset.did);
      if (!d) return;
      if (b.dataset.k === 'type') { const order = ['phone', 'tablet', 'computer']; d.type = order[(order.indexOf(d.type) + 1) % 3]; d.typeSet = true; this.save(d); this.render(); return; }
      if (b.dataset.k === 'beep') { if (d.did === 'self') beep(this.selfPlayer.ctx); else d.client && this.link.send(d.client, { t: 'beep' }); }
      if (b.dataset.k === 'forget' && d.did !== 'self') { if (d.client) this.link.drop(d.client); this.devs.delete(d.did); this.render(); }
    });
    $('#diagBtn').onclick = () => {
      const lines = [`SoundMesh 3 诊断 ${new Date().toLocaleString()} · 版本 ${BUILD}`, `缓冲 ${this.ld} ms（下限 ${this.floor}）· 来源 ${this.cap.running ? this.cap.label : '无'} · 电脑处理延迟 ${Math.round(Math.max(0, ...this.lagHist))} ms · 歌词扣掉 ${Math.round(this.heardDelay())} ms（微调 ${lyrics.fine()} 秒）`];
      for (const d of this.devs.values()) { const s = d.stats; lines.push(`${d.name} [${d.did}] ${this.online(d) ? '在线' : '离线'} ${d.via || ''} rtt=${s.rtt} 抖动=${s.jitter} 声音=${s.unlocked} 后台=${s.hidden} 对时=${s.synced} 收到=${s.got} 迟到=${s.late} 补偿=${s.conceals} 重对齐=${s.resyncs} 误差=${s.err} 输出延迟=${s.out} 塞车=${d.choked || 0} 打招呼=${d.hellos || 0} 连线次数=${d.links || 0} 对时请求=${d.pings || 0} 版本=${d.build || '旧'} 类型=${d.type} 微调=${d.trim} 出声延迟=${d.lat ?? '—'} 自动音量=${r2(this.autoDb(d))}dB 置中=${r2(this.centreDb(d))}dB${d.lvlSet ? '(实测)' : '(距离)'} 位置=(${r2(d.x)},${r2(d.y)})`); }
      $('#diagOut').value = lines.join('\n'); $('#diagOut').hidden = false; $('#diagOut').select();
    };
  },
  // 控制端的每个入口：主通道（PeerJS）+ 三个备用通道。任何一个可用，设备就连得上
  renderConn() {
    const paths = this.link?.paths || [];
    const ok = paths.filter((x) => x.state === 'open').length;
    $('#hConn').innerHTML = `${esc(this.hConnMsg || '')}<div class="muted small">入口 ${ok}/${paths.length} 可用：${paths.map((x) => `${x.state === 'open' ? '✅' : '⏳'}${esc(x.via.replace('备用通道 ', ''))}`).join(' ')}</div>`;
  },
  renderSource() {
    const on = this.cap?.running;
    $('#srcState').innerHTML = on ? `🟢 正在送出：<b>${esc(this.cap.label)}</b>` : '⚪ 还没有声音来源';
    $('#shareBtn').hidden = on; $('#stopBtn').hidden = !on;
  },
  render() {
    if (!$('#hostView') || $('#hostView').hidden) return;
    this.renderConn();
    $('#ldInfo').textContent = `缓冲 ${this.ld} ms${this.ldWhy && Date.now() - (this.ldAt || 0) < 20000 ? `（刚因为${this.ldWhy}加大）` : ''}`;
    { const m = this.mainDev(); $('#toneInfo').textContent = this.settings.tone && m ? `低音主力：${m.name}${this.cap?.running && this.loud.db > 0.5 ? ` · 太小声，已加大 ${this.loud.db.toFixed(0)} dB` : ''}` : ''; }
    if (this.cap?.running) $('#level').style.width = Math.min(100, (this.cap.rms || 0) * 400) + '%';
    const mics = [['self', '这台电脑的麦克风']].concat([...this.devs.values()].filter((d) => d.did !== 'self' && this.online(d)).map((d) => [d.did, `${d.name} 的麦克风`]));
    const sel = $('#calMic'), cur = sel.value;
    if (sel.dataset.sig !== mics.map((m) => m.join()).join('|')) { sel.innerHTML = mics.map(([v, t]) => `<option value="${v}">${esc(t)}</option>`).join(''); sel.dataset.sig = mics.map((m) => m.join()).join('|'); if (mics.some((m) => m[0] === cur)) sel.value = cur; }
    const devs = [...this.devs.values()];
    $('#devCount').textContent = `${devs.filter((d) => this.online(d)).length} 台在线 ${this.centreTxt()}`;
    const html = devs.map((d) => {
      const s = d.stats || {}, on = this.online(d), p = this.planOf(d);
      const ready = d.did === 'self' ? on && this.selfPlayer.running : on && s.synced && s.unlocked && !s.hidden;
      const chips = d.did === 'self'
        ? [this.settings.selfOn ? (this.selfPlayer.running ? '<span class="chip ok">出声中</span>' : '<span class="chip warn">点一下网页开启电脑声音</span>') : '<span class="chip">不出声</span>']
        : !on ? ['<span class="chip bad">离线</span>']
        : [`<span class="chip">${esc(d.via || '')}</span>`,
          s.synced ? '' : '<span class="chip warn">对时中</span>',
          s.unlocked ? '' : '<span class="chip warn">等它点一下开启声音</span>',
          s.hidden ? '<span class="chip bad">在后台/锁屏</span>' : s.awake === false ? '<span class="chip warn">可能会自动熄屏</span>' : '',
          d.choked > 20 ? '<span class="chip bad">网络太慢</span>' : '',
          ready ? '<span class="chip ok">正常</span>' : ''];
      const net = d.did === 'self' || !on ? '' : `往返 ${s.rtt ?? '—'} ms · 迟到 ${s.late ?? 0} · 补偿 ${s.conceals ?? 0} · `;
      return `<div class="dev${this.sel === d.did ? ' sel' : ''}" data-did="${d.did}">
        <div class="top"><span class="dot ${ready ? 'on' : on ? 'warn' : ''}"></span><button class="typebtn" data-k="type" title="点一下更改类型（手机/平板/电脑）">${TYPE[d.type] || '❔'}</button><span class="name">${esc(d.name)}</span>${chips.join('')}</div>
        <div class="muted small">${net}延迟 ${p.D} ms${d.calibrated ? '（已校准）' : this.settings.distComp ? '（按位置估算）' : ''}</div>
        <div class="ctl"><span>音量</span><input type="range" min="0" max="100" value="${Math.round(d.vol * 100)}" data-k="vol"><span>${Math.round(d.vol * 100)}%</span>
          ${this.settings.autoLevel ? `<span class="muted" title="自动平衡音量：${d.lvlSet ? '校准时在你的位置实际量到的' : '按离你的距离估算'}">自动</span><span class="muted">${(() => { const a = this.levelDb(d); return a > -0.05 ? '0 dB' : a.toFixed(1) + ' dB'; })()}${d.lvlSet ? ' ✓' : ''}</span>` : ''}
          <span>微调</span><span><input type="number" step="0.1" min="0" max="1000" value="${d.trim}" data-k="trim"> ms</span>
          <span class="acts"><button data-k="beep">🔔 响一下</button>${d.did !== 'self' && !on ? '<button data-k="forget">移除</button>' : ''}</span></div></div>`;
    }).join('');
    if (!$('#devList').contains(document.activeElement) && $('#devList').dataset.h !== html) { $('#devList').innerHTML = html; $('#devList').dataset.h = html; }
    this.canvas.draw();
  },

  // ---------- 画布：拖动设备位置（“你”在原点；房间模式 1 格 = 1 米，桌面模式 1 格 = 10 公分） ----------
  canvas: {
    VIEWS: { room: { cx: 0, cy: 0, hw: 5, hh: 3.5, grid: 1 }, desk: { cx: 0, cy: -0.3, hw: 0.8, hh: 0.5, grid: 0.1 } },
    init(h) {
      this.h = h; this.cv = $('#room'); this.drag = null;
      const pos = (e) => { const r = this.cv.getBoundingClientRect(), k = this.cv.width / r.width; return [(e.clientX - r.left) * k, (e.clientY - r.top) * k]; };
      this.cv.addEventListener('pointerdown', (e) => {
        const [px, py] = pos(e);
        for (const d of [...h.devs.values()].reverse()) { const [x, y] = this.toPx(d); if (Math.hypot(px - x, py - y) < 30 * this.dpr) { this.drag = d; this.dragDist = h.distOf(d); this.moved = false; this.cv.setPointerCapture(e.pointerId); this.cv.style.cursor = 'grabbing'; e.preventDefault(); return; } }
        h.select(null);
      });
      this.cv.addEventListener('pointermove', (e) => {
        if (!this.drag) return;
        const [px, py] = pos(e), [x, y] = this.fromPx(px, py), v = this.view();
        this.drag.x = Math.max(v.cx - v.hw, Math.min(v.cx + v.hw, x)); this.drag.y = Math.max(v.cy - v.hh, Math.min(v.cy + v.hh, y));
        this.moved = true; this.draw();
        // 拖的时候就即时套用：每 0.15 秒把新的音量、延迟送给各设备，边拖边听得到变化
        if (performance.now() - (this.livePub || 0) > 150) { this.livePub = performance.now(); h.publish(); }
      });
      const end = () => { if (!this.drag) return; const d = this.drag; this.drag = null; this.cv.style.cursor = ''; if (this.moved) { h.moveLevel(d, this.dragDist); h.save(d); h.publish(); } h.select(d.did); };
      this.cv.addEventListener('pointerup', end); this.cv.addEventListener('pointercancel', end);
      new ResizeObserver(() => this.draw()).observe(this.cv);
    },
    view() { return this.VIEWS[this.h.settings.mode] || this.VIEWS.room; },
    // 切到桌面：在桌面范围外的设备排到桌子上
    fit() {
      const v = this.view(), out = [...this.h.devs.values()].filter((d) => Math.abs(d.x - v.cx) > v.hw || Math.abs(d.y - v.cy) > v.hh);
      out.forEach((d, i) => {
        if (this.h.settings.mode === 'desk') { const n = out.length; d.x = n === 1 ? 0 : -0.55 + (1.1 * i) / (n - 1); d.y = -0.42 + (i % 2) * 0.08; }
        else { const ang = (i * 137.5 * Math.PI) / 180; d.x = Math.cos(ang) * 1.5; d.y = Math.sin(ang) * 1.5 - 0.5; }
        this.h.save(d);
      });
      if (out.length) this.h.publish();
    },
    scale() { const v = this.view(); return Math.min(this.cv.width / (2 * v.hw), this.cv.height / (2 * v.hh)); },
    toPx(d) { const v = this.view(), s = this.scale(); return [this.cv.width / 2 + (d.x - v.cx) * s, this.cv.height / 2 + (d.y - v.cy) * s]; },
    fromPx(px, py) { const v = this.view(), s = this.scale(); return [(px - this.cv.width / 2) / s + v.cx, (py - this.cv.height / 2) / s + v.cy]; },
    draw() {
      const cv = this.cv; if (!cv) return;
      this.dpr = Math.min(2, window.devicePixelRatio || 1);
      const W = Math.round(cv.clientWidth * this.dpr), H = Math.round(cv.clientHeight * this.dpr);
      if (!W || !H) return;
      if (cv.width !== W || cv.height !== H) { cv.width = W; cv.height = H; }
      const g = cv.getContext('2d'), s = this.scale(), v = this.view(), desk = this.h.settings.mode === 'desk', D = this.dpr;
      g.clearRect(0, 0, W, H);
      // 格线
      const [x0] = this.fromPx(0, 0), [x1] = this.fromPx(W, 0), [, y0] = this.fromPx(0, 0), [, y1] = this.fromPx(0, H);
      for (let gx = Math.ceil(x0 / v.grid) * v.grid; gx <= x1; gx += v.grid) { const [px] = this.toPx({ x: gx, y: 0 }); g.strokeStyle = Math.abs(gx) < 1e-6 ? 'rgba(255,255,255,.12)' : 'rgba(255,255,255,.05)'; g.beginPath(); g.moveTo(px, 0); g.lineTo(px, H); g.stroke(); }
      for (let gy = Math.ceil(y0 / v.grid) * v.grid; gy <= y1; gy += v.grid) { const [, py] = this.toPx({ x: 0, y: gy }); g.strokeStyle = Math.abs(gy) < 1e-6 ? 'rgba(255,255,255,.12)' : 'rgba(255,255,255,.05)'; g.beginPath(); g.moveTo(0, py); g.lineTo(W, py); g.stroke(); }
      // 桌子
      if (desk) {
        const [ax, ay] = this.toPx({ x: -0.7, y: -0.6 }), [bx, by] = this.toPx({ x: 0.7, y: -0.06 });
        g.fillStyle = 'rgba(160,120,80,.16)'; g.strokeStyle = 'rgba(200,160,110,.45)'; g.lineWidth = 2 * D;
        g.beginPath(); g.roundRect(ax, ay, bx - ax, by - ay, 10 * D); g.fill(); g.stroke();
        g.fillStyle = 'rgba(200,160,110,.6)'; g.font = `${12 * D}px system-ui`; g.textAlign = 'left'; g.fillText('桌子', ax + 8 * D, ay + 16 * D);
      }
      // 每台设备到你的连线 + 你
      const [lx, ly] = this.toPx({ x: 0, y: 0 });
      for (const d of this.h.devs.values()) { const [x, y] = this.toPx(d); g.strokeStyle = 'rgba(139,108,255,.18)'; g.lineWidth = 1.5 * D; g.setLineDash([4 * D, 5 * D]); g.beginPath(); g.moveTo(lx, ly); g.lineTo(x, y); g.stroke(); }
      g.setLineDash([]);
      const grad = g.createRadialGradient(lx, ly, 0, lx, ly, 26 * D); grad.addColorStop(0, 'rgba(255,212,59,.35)'); grad.addColorStop(1, 'rgba(255,212,59,0)');
      g.fillStyle = grad; g.beginPath(); g.arc(lx, ly, 26 * D, 0, 7); g.fill();
      g.fillStyle = '#ffd43b'; g.beginPath(); g.arc(lx, ly, 8 * D, 0, 7); g.fill();
      g.font = `600 ${13 * D}px system-ui`; g.textAlign = 'center'; g.fillText('你', lx, ly + 24 * D);
      // 设备
      for (const d of this.h.devs.values()) {
        const [x, y] = this.toPx(d), on = this.h.online(d), sel = this.h.sel === d.did, r = 15 * D;
        if (sel) { g.strokeStyle = 'rgba(139,108,255,.6)'; g.lineWidth = 3 * D; g.beginPath(); g.arc(x, y, r + 6 * D, 0, 7); g.stroke(); }
        const gr = g.createLinearGradient(x - r, y - r, x + r, y + r); gr.addColorStop(0, on ? '#8b6cff' : '#4a4560'); gr.addColorStop(1, on ? '#5b8cff' : '#3a3650');
        g.fillStyle = gr; g.beginPath(); g.arc(x, y, r, 0, 7); g.fill();
        g.font = `${14 * D}px system-ui`; g.fillText(d.type === 'phone' ? '📱' : d.type === 'tablet' ? '📟' : '💻', x, y + 5 * D);
        g.fillStyle = '#fff'; g.font = `600 ${12.5 * D}px system-ui`; g.fillText(d.name, x, y - r - 7 * D);
        const dist = Math.hypot(d.x, d.y);
        // 距离 + 这个位置算出来的自动音量（以你为中心：距离补偿 + 左右置中），拖的时候即时变化
        const a = on && this.h.settings.autoLevel ? this.h.autoDb(d) + this.h.centreDb(d) : null;
        const lv = a === null ? '' : ` · ${a > -0.05 ? '100%' : Math.round(10 ** (a / 20) * 100) + '%'}`;
        g.fillStyle = 'rgba(255,255,255,.5)'; g.font = `${11.5 * D}px system-ui`; g.fillText((desk ? `${Math.round(dist * 100)} cm` : `${r1(dist)} m`) + lv, x, y + r + 15 * D);
      }
      $('#cvHint').textContent = desk ? '桌面模式：一格 10 公分 · 拖动设备到它在桌上的位置' : '房间模式：一格 1 米 · 拖动设备到它在房间里的位置';
    },
  },
  select(did) {
    this.sel = did; this.canvas.draw();
    for (const el of document.querySelectorAll('.dev')) el.classList.toggle('sel', el.dataset.did === did);
    if (did) document.querySelector(`.dev[data-did="${did}"]`)?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  },
};

function beep(ctx) {
  const o = ctx.createOscillator(), g = ctx.createGain(), t = ctx.currentTime;
  o.frequency.value = 880; g.gain.setValueAtTime(0, t); g.gain.linearRampToValueAtTime(0.3, t + 0.01); g.gain.exponentialRampToValueAtTime(0.001, t + 0.4);
  o.connect(g).connect(ctx.destination); o.start(t); o.stop(t + 0.45);
}

// =====================================================================
// 播放节点（手机、平板、其他电脑）
// =====================================================================
const node = {
  clock: new Clock(), stage: 'idle',
  async join(code) {
    this.code = code;
    // 身份存在“这个分页”里（重新整理还是同一台；另开一个分页就是另一台，两个分页不会互相抢连线）
    // 设备身份存在这个浏览器里（重新加入还是同一台，位置和校准都记得）；sid 是“这一次打开的网页”。
    // 同一个浏览器开了两个分页：新的那个接手，旧的那个会收到“被取代”，自己停下来，不会两个互相抢
    this.did = store.get('sm2-did', null) || rid(8); store.set('sm2-did', this.did);
    this.sid = rid(6); this.tx = 0; this.rxPong = 0; this.links = 0; this.type = deviceType();
    this.name = $('#nodeName').value.trim() || `${TYPE[deviceType()].slice(3)} ${String.fromCharCode(65 + Math.floor(Math.random() * 26))}`;
    store.set('sm2-name', this.name);
    // 这一下“点击”就把声音开启（手机浏览器规定一定要用户碰过才能出声）
    this.player = new Player(this.clock);
    try { await this.player.unlock(); } catch {}
    $('#joinBox').hidden = true; $('#nodeMain').hidden = false; $('#nodeTitle').textContent = this.name;
    window.smNode = this;
    this.visual(); this.lyricStage();
    $('#awakeChk').checked = store.get('sm2-awake', true) !== false;
    $('#awakeChk').onchange = (e) => { store.set('sm2-awake', e.target.checked); this.keepAwake().then(() => this.render()); };
    this.keepAwake();
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') { this.keepAwake(); this.player.ctx.resume().catch(() => {}); } this.sendStats(); });
    document.addEventListener('pointerdown', () => { this.player.unlock().catch(() => {}); this.keepAwake(); });
    this.link = new Node(code);
    this.link.addEventListener('status', (e) => this.onStatus(e.detail));
    this.link.addEventListener('msg', (e) => this.onMsg(e.detail));
    this.link.addEventListener('bin', (e) => this.onBin(e.detail));
    this.connSince = performance.now();
    setInterval(() => this.heartbeat(), 100);
    setInterval(() => this.render(), 500);
    setInterval(() => { if (!this.awakeOk()) this.keepAwake(); }, 10000);
  },
  onStatus(s) {
    if (s === 'paths') { this.render(); return; } // 只是某条路的状况变了
    this.linkMsg = { connecting: '正在连接控制端…', lost: '连接断了，重新连接中…' }[s] || '';
    const now = performance.now();
    if (s === 'open') {
      this.links++; this.stage = 'hello'; this.welcomed = false; this.openAt = now; this.lastRx = now; this.lastHi = 0;
    } else if (s === 'lost' || s === 'connecting') { this.stage = 'connect'; this.welcomed = false; this.connSince = now; }
    this.log(s);
    this.render();
  },
  restart(why) {
    // 失败一次之后改走中继；中继连两次都不行，再试一次直接连（轮流）
    this.fails = (this.fails || 0) + 1;
    const relay = this.fails % 3 !== 0;
    this.log(why); this.welcomed = false; this.stage = 'connect'; this.connSince = performance.now();
    if (relay) { this.log('改走中继'); if (this.turnOk === undefined) { this.turnOk = null; turnCheck().then((ok) => { this.turnOk = ok; this.log(ok ? '中继服务器可用' : '中继服务器连不上'); }); } }
    this.link.restart(relay);
  },
  // 实际用的是哪一条路（出问题时看得出来：本机直连 / 经过外网绕回来 / 中继）
  async route() {
    try {
      const pc = this.link.pc; if (!pc) return '';
      const st = await pc.getStats(); let pair = null; const all = new Map();
      st.forEach((r) => { all.set(r.id, r); });
      st.forEach((r) => { if (r.type === 'transport' && r.selectedCandidatePairId) pair = all.get(r.selectedCandidatePairId); });
      if (!pair) st.forEach((r) => { if (r.type === 'candidate-pair' && r.nominated && r.state === 'succeeded') pair = r; });
      if (!pair) return '';
      const L = all.get(pair.localCandidateId) || {}, R = all.get(pair.remoteCandidateId) || {};
      const fam = (c) => (String(c.address || c.ip || '').includes(':') ? 'v6' : 'v4');
      const name = { host: '本机', srflx: '外网', prflx: '外网', relay: '中继' };
      return `路径 ${name[L.candidateType] || L.candidateType}${fam(L)}${L.networkType ? '/' + L.networkType : ''}→${name[R.candidateType] || R.candidateType}${fam(R)} ${L.protocol || ''}`;
    } catch { return ''; }
  },
  // 每 0.1 秒检查一次。整个连线只有三种状态，规则很单纯：
  // 1. 还没打开：30 秒都打不开就整个重来
  // 2. 打开了、还没被确认：每 0.4 秒打一次招呼（重复送没关系），7 秒都没回应就整个重来
  // 3. 确认了：对时请求一开始密集送（0.15 秒一次）直到对好，之后每秒一次；5 秒什么都没收到＝卡住，整个重来
  heartbeat() {
    if (this.replaced) return;
    const now = performance.now();
    // 四条路同时在试，各自会重试。25 秒都不通：整个重来，改走中继（开热点的那台手机常常直连打不通，走中继就通）
    if (!this.link.open) { if (now - this.connSince > (this.fails ? 40000 : 25000)) this.restart('timeout'); return; }
    if (!this.welcomed) {
      if (now - this.lastHi > 400) this.sayHello();
      if (now - this.openAt > prof(this.type).welcome) this.restart('no-welcome');
      return;
    }
    const every = this.clock.samples.length >= 8 ? 1000 : 150;
    if (now - (this.lastPingTx || 0) >= every) { this.lastPingTx = now; this.tx++; this.link.send({ t: 'ping', c: now }); }
    if (now - this.lastRx > prof(this.type).stall) { this.linkMsg = '连接卡住了，重新连接中…'; this.restart('stall'); return; }
    if (now - (this.lastStats || 0) >= 1000) { this.lastStats = now; this.sendStats(); }
  },
  sayHello() { this.lastHi = performance.now(); this.link.send({ t: 'hello', did: this.did, sid: this.sid, name: this.name, type: this.type, ver: VER, build: BUILD, c: performance.now() }); },
  // 手机画面上的连线纪录（最近 8 件事），出问题时看得到发生了什么
  log(ev) {
    const txt = { open: '通道打开', lost: '通道断了', connecting: '开始连线', 'no-host': '找不到房间', 'signal-error': '配对服务器连不上', welcome: '控制端回应了', 'no-welcome': '控制端没回应', stall: '连线卡住', timeout: '太久连不上', who: '控制端要求重新打招呼', replaced: '被另一个分页取代' }[ev] || ev;
    (this.events ||= []).push(`${new Date().toLocaleTimeString()} ${txt}${this.link?.via ? '（' + this.link.via + '）' : ''} · 对时 ${this.rxPong}/${this.tx}`);
    if (this.events.length > 12) this.events.shift();
  },
  onMsg(m) {
    this.lastRx = performance.now();
    if (m.t === 'welcome') {
      this.hostBuild = m.build || '';
      if (this.welcomed) return;
      this.welcomed = true; this.stage = 'sync'; this.clock.reset(); this.player.reset(); this.lastPingTx = 0;
      if (Number.isFinite(m.c)) this.clock.add(m.c, m.s); // 招呼的回应本身就是一次对时
      this.log('welcome');
      setTimeout(async () => { const r = await this.route(); if (r) { this.routeTxt = r; this.log(r); } }, 600);
    }
    else if (m.t === 'pong') { this.rxPong++; const was = this.clock.synced; this.clock.add(m.c, m.s); if (!was && this.clock.synced) { this.player.reset(); this.fails = 0; this.log('对好时间'); } }
    else if (m.t === 'old') { this.replaced = true; this.oldVer = true; this.log('版本不一样'); this.link.stop(); this.render(); }
    else if (m.t === 'who') { this.welcomed = false; this.openAt = performance.now(); this.log('who'); }
    else if (m.t === 'replaced') { this.replaced = true; this.log('replaced'); this.link.stop(); this.render(); }
    else if (m.t === 'plan') this.player.setPlan(m);
    else if (m.t === 'song') this.onSong(m);
    else if (m.t === 'time') this.songTime = m;
    else if (m.t === 'beep') { this.player.unlock().catch(() => {}); beep(this.player.ctx); }
    else if (m.t === 'wake') { this.player.ctx.resume().catch(() => {}); this.keepAwake(); this.sendStats(); setTimeout(() => this.sendStats(), 600); }
    else if (m.t === 'micPrep') (async () => {
      try { this.rec = new MicRecorder(this.player.ctx, () => this.clock.now()); await this.rec.start(); this.link.send({ t: 'micReady' }); }
      catch (e) { this.rec = null; this.link.send({ t: 'micErr', msg: e.message || String(e) }); }
    })();
    else if (m.t === 'measure' && this.rec) (async () => {
      await sleep(m.end - this.clock.now());
      const rec = this.rec; this.rec = null;
      const data = rec.stop(), x = toRate(data.rec, data.sr, 24000), pcm = new Int16Array(x.length);
      for (let i = 0; i < x.length; i++) pcm[i] = Math.max(-32768, Math.min(32767, Math.round(x[i] * 32767)));
      const bytes = new Uint8Array(pcm.buffer), PART = 16000, n = Math.ceil(bytes.length / PART);
      for (let i = 0; i < n; i++) { this.link.sendBin(packBin({ k: 'rec', i }, bytes.subarray(i * PART, (i + 1) * PART))); if (i % 8 === 7) await sleep(5); }
      this.link.send({ t: 'recDone', n, startHost: data.startHost, inLat: data.inLat || 0, rate: 24000 });
    })();
  },
  onBin({ hdr, payload }) {
    this.lastRx = performance.now();
    if (hdr.k !== 'a') return;
    if (this.stage !== 'play' && this.clock.synced) this.stage = 'play';
    this.player.push(hdr.ts, decode(payload));
  },
  sendStats() {
    if (!this.welcomed) return;
    const p = this.player, s = p.stats;
    this.link.send({ t: 'stats', s: {
      rtt: this.clock.rtt === null ? null : r1(this.clock.rtt), jitter: this.clock.jitter === null ? null : r1(this.clock.jitter), synced: this.clock.synced,
      unlocked: p.running, hidden: document.visibilityState !== 'visible', awake: this.awakeOk(), got: s.got, late: s.late, resyncs: s.resyncs, conceals: s.conceals,
      err: s.err === null ? null : r2(s.err), out: Math.round((p.ctx.outputLatency || p.ctx.baseLatency || 0) * 1000),
    } });
  },
  // 保持屏幕亮着：熄屏后浏览器会暂停网页的声音（这台就没声音了，亮回来还要重新对齐）。
  // 1. 浏览器的“屏幕常亮”功能（新的手机、平板都有）；被系统收回就重新要
  // 2. 后备：循环播放一段看不见、没声音的小影片（旧 iPad、部分平板不支持第 1 种时，系统看到在播影片就不会熄屏）
  // 画面上有一个“保持屏幕常亮”的勾选（预设打勾）。打勾时两种方法“同时”用（有些平板只认其中一种）
  async keepAwake() {
    if (store.get('sm2-awake', true) === false) { try { await this.wake?.release(); } catch {} this.wake = null; this.nosleep?.pause(); return; }
    if (document.visibilityState !== 'visible') return;
    if ('wakeLock' in navigator && !this.wake) {
      try { this.wake = await navigator.wakeLock.request('screen'); this.wakeErr = ''; this.wake.addEventListener('release', () => { this.wake = null; }); }
      catch (e) { this.wake = null; this.wakeErr = e?.name === 'NotAllowedError' ? '系统不允许（可能开了省电模式）' : e?.name || '失败'; }
    } else if (!('wakeLock' in navigator)) this.wakeErr = '这个浏览器不支持';
    {
      if (!this.nosleep) {
        const v = (this.nosleep = document.createElement('video'));
        v.src = 'data:video/mp4;base64,AAAAIGZ0eXBpc29tAAACAGlzb21pc28yYXZjMW1wNDEAAAMpbW9vdgAAAGxtdmhkAAAAAAAAAAAAAAAAAAAD6AAAB9AAAQAAAQAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAgAAAlN0cmFrAAAAXHRraGQAAAADAAAAAAAAAAAAAAABAAAAAAAAB9AAAAAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAABAAAAAQAAAAAAAkZWR0cwAAABxlbHN0AAAAAAAAAAEAAAfQAAAAAAABAAAAAAHLbWRpYQAAACBtZGhkAAAAAAAAAAAAAAAAAABAAAAAgABVxAAAAAAALWhkbHIAAAAAAAAAAHZpZGUAAAAAAAAAAAAAAABWaWRlb0hhbmRsZXIAAAABdm1pbmYAAAAUdm1oZAAAAAEAAAAAAAAAAAAAACRkaW5mAAAAHGRyZWYAAAAAAAAAAQAAAAx1cmwgAAAAAQAAATZzdGJsAAAAtnN0c2QAAAAAAAAAAQAAAKZhdmMxAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAABAAEABIAAAASAAAAAAAAAABFUxhdmM2MC4zMS4xMDIgbGlieDI2NAAAAAAAAAAAAAAAGP//AAAALGF2Y0MBQsAK/+EAFWdCwAraewEQAAADABAAAAMAIPEiagEABGjOD8gAAAAQcGFzcAAAAAEAAAABAAAAFGJ0cnQAAAAAAAAKMAAACjAAAAAYc3R0cwAAAAAAAAABAAAAAgAAQAAAAAAUc3RzcwAAAAAAAAABAAAAAQAAABxzdHNjAAAAAAAAAAEAAAABAAAAAgAAAAEAAAAcc3RzegAAAAAAAAAAAAAAAgAAAoMAAAAJAAAAFHN0Y28AAAAAAAAAAQAAA1kAAABidWR0YQAAAFptZXRhAAAAAAAAACFoZGxyAAAAAAAAAABtZGlyYXBwbAAAAAAAAAAAAAAAAC1pbHN0AAAAJal0b28AAAAdZGF0YQAAAAEAAAAATGF2ZjYwLjE2LjEwMAAAAAhmcmVlAAAClG1kYXQAAAJtBgX//2ncRem95tlIt5Ys2CDZI+7veDI2NCAtIGNvcmUgMTY0IHIzMTA4IDMxZTE5ZjkgLSBILjI2NC9NUEVHLTQgQVZDIGNvZGVjIC0gQ29weWxlZnQgMjAwMy0yMDIzIC0gaHR0cDovL3d3dy52aWRlb2xhbi5vcmcveDI2NC5odG1sIC0gb3B0aW9uczogY2FiYWM9MCByZWY9MSBkZWJsb2NrPTE6MDowIGFuYWx5c2U9MHgxOjB4MSBtZT1oZXggc3VibWU9MiBwc3k9MSBwc3lfcmQ9MS4wMDowLjAwIG1peGVkX3JlZj0wIG1lX3JhbmdlPTE2IGNocm9tYV9tZT0xIHRyZWxsaXM9MCA4eDhkY3Q9MCBjcW09MCBkZWFkem9uZT0yMSwxMSBmYXN0X3Bza2lwPTEgY2hyb21hX3FwX29mZnNldD0wIHRocmVhZHM9MSBsb29rYWhlYWRfdGhyZWFkcz0xIHNsaWNlZF90aHJlYWRzPTAgbnI9MCBkZWNpbWF0ZT0xIGludGVybGFjZWQ9MCBibHVyYXlfY29tcGF0PTAgY29uc3RyYWluZWRfaW50cmE9MCBiZnJhbWVzPTAgd2VpZ2h0cD0wIGtleWludD0yNTAga2V5aW50X21pbj0xIHNjZW5lY3V0PTQwIGludHJhX3JlZnJlc2g9MCByY19sb29rYWhlYWQ9MTAgcmM9Y3JmIG1idHJlZT0xIGNyZj0yMy4wIHFjb21wPTAuNjAgcXBtaW49MCBxcG1heD02OSBxcHN0ZXA9NCBpcF9yYXRpbz0xLjQwIGFxPTE6MS4wMACAAAAADmWIhAW///8PRQABT3+AAAAABUGaIBX1';
        v.muted = true; v.loop = true; v.playsInline = true; v.setAttribute('playsinline', ''); v.setAttribute('muted', '');
        v.style.cssText = 'position:fixed;width:4px;height:4px;opacity:0.02;pointer-events:none;bottom:0;left:0';
        document.body.appendChild(v);
      }
      this.nosleep.play().catch(() => {});
      this.visVideo?.play().catch(() => {});
    }
  },
  // ---------- 歌词 ----------
  onSong(m) {
    const L = (m.lines || []).map(([t, end, show, text, w]) => ({ t, end, show, text, real: !!w, words: w ? w.map(([t, end, text, sp]) => ({ t, end, text, sp: !!sp })) : null }));
    this.song = { ...m, lines: L };
    stage.setSong(m); stage.setLines(L, m.tr, true); $('#lyMode').textContent = m.mode || '';
  },
  // 这首歌“现在听到第几秒”：控制端给一个对照点，用对好的时钟往前推
  songPos() { const s = this.songTime; if (!s || !this.clock.synced) return null; return s.p + (s.on ? ((this.clock.now() - s.at) / 1000) * (s.rate || 1) : 0); },
  lyricNow() {
    const s = this.song, p = this.songPos(); if (!s) return {};
    if (p === null || !s.lines.length) return { title: s.title, artist: s.artist };
    let i = -1; for (let k = 0; k < s.lines.length; k++) { if (s.lines[k].show <= p) i = k; else break; }
    const l = s.lines[i];
    return { title: s.title, artist: s.artist, line: l ? l.text || '♪' : '', tr: s.tr?.[i] || '', next: s.lines[i + 1]?.text || '', w: l?.words?.map((w) => [w.text + (w.sp ? ' ' : ''), w.t, w.end]), q: p };
  },
  lyricStage() {
    const env = [], buf = this.an ? new Float32Array(this.an.fftSize) : null;
    if (buf) setInterval(() => { if ($('#lyricView').hidden) return; this.an.getFloatTimeDomainData(buf); let m = 0; for (const v of buf) m = Math.max(m, Math.abs(v)); env.push(m); if (env.length > 48) env.shift(); }, 40);
    stage.init({
      clock: () => { const t = this.songPos(); return t === null ? null : { t, playing: !!this.songTime.on, rate: this.songTime.rate || 1 }; },
      song: () => this.songTime && { dur: this.songTime.dur, pos: (this.songPos() ?? 0) - (this.songTime.off || 0) },
      ctl: (cmd, val) => this.link.send({ t: 'ctl', cmd, val }), canCtl: () => !!this.songTime?.can,
      noCtl: () => toast('电脑上的 SoundMesh 扩展要 1.5 版以上，才能从这里切歌'),
      bars: (n) => { const o = new Float32Array(n); env.forEach((v, k) => { o[n - env.length + k] = v; }); return o; },
      empty: () => this.song?.status || '电脑在 YouTube Music 放歌就会显示歌词',
      info: () => ({ 设备: this.name, 往返: `${this.clock.rtt === null ? '-' : Math.round(this.clock.rtt)} ms` }),
    });
    $('#lyricView').classList.add('node');
    $('#lyStage').onclick = () => { stage.open(true); const el = document.documentElement; if (innerWidth < 1100) el.requestFullscreen?.().catch(() => {}); this.keepAwake(); };
    $('#lyClose').onclick = () => { stage.open(false); if (document.fullscreenElement) document.exitFullscreen().catch(() => {}); };
    stage.setSong({ title: this.name, artist: '等待播放…' }); stage.setLines([], null, true);
  },
  // 播放画面：会动的声音波形＋歌名＋歌词，画在 canvas 上，再变成一段“正在播放的影片”显示出来。
  // 平板、手机看到画面上一直在播影片，就比较不会自动熄屏；全屏时更有效。
  visual() {
    const cv = document.createElement('canvas'); cv.width = 960; cv.height = 540;
    const g = cv.getContext('2d'), vid = $('#visVideo');
    try { this.an = this.player.ctx.createAnalyser(); this.an.fftSize = 256; this.an.smoothingTimeConstant = 0.8; this.player.out.connect(this.an); } catch {}
    const bins = new Uint8Array(128);
    const wrap = (txt, max) => { const out = []; let cur = ''; for (const ch of String(txt)) { if (g.measureText(cur + ch).width > max && cur) { out.push(cur); cur = ''; } cur += ch; } if (cur) out.push(cur); return out.slice(0, 2); };
    const draw = (t) => {
      const W = cv.width, H = cv.height, h = (t / 80) % 360;
      const bg = g.createLinearGradient(0, 0, W, H); bg.addColorStop(0, `hsl(${h},55%,16%)`); bg.addColorStop(1, `hsl(${(h + 60) % 360},55%,10%)`);
      g.fillStyle = bg; g.fillRect(0, 0, W, H);
      if (this.an) this.an.getByteFrequencyData(bins);
      const n = 48, bw = W / n;
      for (let k = 0; k < n; k++) {
        const v = (bins[Math.floor(k * 1.6) + 1] || 0) / 255, bh = Math.max(4, v * H * 0.45);
        g.fillStyle = `hsla(${(h + k * 4) % 360},80%,65%,0.55)`; g.fillRect(k * bw + 2, H - bh, bw - 4, bh);
      }
      const ly = this.lyricNow();
      g.textAlign = 'center'; g.fillStyle = 'rgba(255,255,255,.6)'; g.font = '28px system-ui, sans-serif';
      g.fillText(ly.title ? `${ly.title}${ly.artist ? ' · ' + ly.artist : ''}` : this.name || 'SoundMesh', W / 2, 60);
      g.fillStyle = '#fff'; g.font = 'bold 56px system-ui, sans-serif';
      const main = ly.line || (ly.title ? '♪' : this.stage === 'play' ? '♪' : '等待播放…');
      let y = 0;
      if (ly.w?.length && this.clock.synced) {
        // 逐字：用对好的时钟算出现在唱到哪里，每个字从左到右填亮（跟电脑同一个时间）
        const q = ly.q;
        const rows = [[]]; let x = 0;
        for (const [s, a, b] of ly.w) { const ww = g.measureText(s).width; if (x + ww > W - 80 && x) { rows.push([]); x = 0; } rows[rows.length - 1].push([s, a, b, x, ww]); x += ww; }
        const show = rows.slice(0, 3), y0 = H / 2 - 20 - (show.length > 2 ? 40 : 0);
        g.textAlign = 'left';
        show.forEach((row, k) => {
          const last = row[row.length - 1], x0 = (W - last[3] - last[4]) / 2, yy = y0 + k * 66;
          for (const [s, a, b, xx, ww] of row) {
            const f = Math.max(0, Math.min(1, (q - a) / Math.max(0.06, b - a)));
            if (f <= 0 || f >= 1) g.fillStyle = f ? '#fff' : 'rgba(255,255,255,.35)';
            else { const e = 0.1, gr = g.createLinearGradient(x0 + xx, 0, x0 + xx + ww, 0), m = f * (1 + 2 * e) - e; gr.addColorStop(Math.max(0, m - e), '#fff'); gr.addColorStop(Math.min(1, m + e), 'rgba(255,255,255,.35)'); g.fillStyle = gr; }
            g.fillText(s, x0 + xx, yy);
          }
        });
        g.textAlign = 'center'; y = y0 + show.length * 66;
      } else { const rows = wrap(main, W - 80).slice(0, 3); rows.forEach((s, k) => g.fillText(s, W / 2, H / 2 - 20 + k * 66)); y = H / 2 - 20 + rows.length * 66; }
      if (ly.tr) { g.fillStyle = '#c9b8ff'; g.font = '38px system-ui, sans-serif'; wrap(ly.tr, W - 100).slice(0, 2).forEach((s, k) => g.fillText(s, W / 2, y + k * 46)); y += 104; }
      else y += 54;
      g.fillStyle = 'rgba(255,255,255,.55)'; g.font = '34px system-ui, sans-serif';
      if (ly.next) g.fillText(wrap(ly.next, W - 120)[0], W / 2, y);
      requestAnimationFrame(draw);
    };
    requestAnimationFrame(draw);
    try { vid.srcObject = cv.captureStream(20); vid.muted = true; vid.play().catch(() => {}); } catch {}
    this.visVideo = vid;
    $('#visFull').onclick = () => { const el = $('#visWrap'); (el.requestFullscreen || el.webkitRequestFullscreen)?.call(el)?.catch?.(() => {}); vid.play().catch(() => {}); this.keepAwake(); };
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') vid.play().catch(() => {}); });
  },
  awakeOk() { return !!this.wake || (this.nosleep && !this.nosleep.paused); },
  awakeTxt() {
    if (store.get('sm2-awake', true) === false) return '没开（屏幕可能会自动熄掉）';
    const v = (this.nosleep && !this.nosleep.paused) || (this.visVideo && !this.visVideo.paused);
    if (this.wake) return v ? '✅ 已开启（两种方法都在用）' : '✅ 已开启';
    if (v) return `✅ 已开启（后备方式；系统常亮：${this.wakeErr || '没拿到'}）`;
    return `❌ 没成功（${this.wakeErr || '未知'}）：点一下画面再试，或在设定里把自动熄屏时间调长`;
  },
  // 还没连上时：显示每条路走到哪一步，卡住时知道是哪里的问题
  connWait() {
    const name = { signal: '连配对服务器中', 'signal-error': '配对服务器连不上，重试中', 'no-host': '找不到这个房间', dialing: '找到电脑，正在接通', lost: '断了，重试中', open: '已连通' };
    const paths = this.link?.paths || [];
    const secs = Math.round((performance.now() - (this.connSince || performance.now())) / 1000);
    const lines = paths.map((x) => `${x.via}：${name[x.state] || x.state || '准备中'}`).join('<br>');
    const allNoHost = paths.length && paths.filter((x) => x.via === '主通道' || x.via === '中继').every((x) => x.state === 'no-host');
    const tip = allNoHost ? '<br>⚠️ 电脑上找不到这个房间：电脑的 SoundMesh 网页要开着、房间码要一样（电脑重新整理过的话，要重新扫新的 QR 码）'
      : secs > 20 ? '<br>💡 超过 20 秒：确认电脑那边的 SoundMesh 网页开着；两边都要能上网（手机热点要有流量）；还不行就按电脑的“📋 诊断资料”和这里的连线纪录截图给我' : '';
    return `${this.linkMsg || '正在连接…'}（${secs} 秒）<br>${lines}${tip}`;
  },
  render() {
    const st = this.stage, w = this.welcomed, sy = this.clock.synced, un = this.player?.running, pl = st === 'play' && performance.now() - (this.lastRx || 0) < 3000;
    const step = (ok, txt, wait) => `<div class="step ${ok ? 'ok' : ''}">${ok ? '✅' : '⏳'} ${txt}${!ok && wait ? `<div class="muted small">${wait}</div>` : ''}</div>`;
    $('#steps').innerHTML = [
      ...(this.replaced ? [`<div class="step">⚠️ ${this.oldVer ? '这个网页跟电脑上的版本不一样，请重新整理' : '这台设备在另一个分页打开了，这个分页已经停下来。'}<div><button class="btn" onclick="location.reload()">${this.oldVer ? '重新整理' : '改用这个分页'}</button></div></div>`] : []),
      ...(this.welcomed && (this.hostBuild || '') < BUILD ? [`<div class="step">⚠️ 电脑上的 SoundMesh 是旧版（${esc(this.hostBuild || '更早')}），这台是 ${BUILD}：请在电脑上按 Ctrl+F5 重新整理，再重新加入</div>`] : []),
      step(this.link?.open, `连上控制端${this.link?.open ? `（${this.link.via}）` : ''}`, this.connWait()),
      step(w, '控制端确认收到', '等控制端回应…'),
      step(sy, '对好时间', '正在对时…'),
      step(un, '声音已开启', '👆 点一下画面任何地方开启声音'),
      step(pl, '正在接收声音', '等控制端开始送声音（电脑那边按“共享电脑声音”）'),
    ].join('');
    $('#tapToFix').hidden = !!un;
    $('#nodeLog').textContent = (this.events || []).join('\n');
    const s = this.player?.stats || {};
    $('#nodeVer').textContent = `版本 ${BUILD} · ${this.routeTxt || ''}${this.turnOk === true ? ' · 中继✅' : this.turnOk === false ? ' · 中继❌' : ''} · 连线 ${this.links} 次 · 对时 收到 ${this.rxPong} / 送出 ${this.tx}`;
    $('#nodeInfo').textContent = w ? `往返 ${this.clock.rtt === null ? '—' : r1(this.clock.rtt)} ms · 收到 ${s.got} 段 · 迟到 ${s.late} · 补偿 ${s.conceals} · 时间误差 ${s.err === null ? '—' : r2(s.err)} ms ` : '';
    $('#awakeState').textContent = this.awakeTxt();
  },
};

// =====================================================================
// 入口
// =====================================================================
const qs = new URLSearchParams(location.search), room = (qs.get('r') || '').toUpperCase();
if (!window.Peer) $('#libErr').hidden = false;
if (room) {
  $('#landing').hidden = true; $('#nodeView').hidden = false; $('#joinRoom').textContent = room;
  $('#nodeName').value = store.get('sm2-name', '');
  $('#joinBtn').onclick = () => node.join(room);
  $('#tapToFix').onclick = () => node.player?.unlock().catch(() => {});
} else {
  $('#createBtn').onclick = () => host.start(rid(4).toUpperCase());
  $('#goJoin').onclick = () => { const c = $('#codeIn').value.trim().toUpperCase(); if (c) location.search = '?r=' + c + (qs.get('peer') ? '&peer=' + qs.get('peer') : '') + (qs.get('relay') ? '&relay=' + qs.get('relay') : ''); };
}
window.smH = host;
if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(() => {});
