// SoundMesh 3 连接层
// 经验：
// 1. 公共配对服务器有时很慢：主通道（PeerJS）和备用通道（Trystero/Nostr）同时尝试，谁先通用谁。
// 2. 每台设备只建“一条”WebRTC 连线（以前 PeerJS 一台要两条，手机要成功两次才算连上）。
//    控制讯息走 PeerJS 的通道；声音走同一条连线上另开的“约定好的”通道（id 固定，不用再配对），
//    两条通道各自排队，声音塞车时对时讯息不会被卡在后面。
// 3. 通道打开 ≠ 真的连通：由 app 层的“打招呼/对时”确认，几秒收不到任何回应就整个重来。
// 4. 配对服务器只负责介绍；连上之后它断线重连都不理，绝不因此拆掉正在用的连线。
const PREFIX = 'sm3-'; // 版本前缀：旧版的网页根本找不到新版的房间，不会混在一起

// 中继（TURN）：两台设备“直接”连不好时，改成都连到网络上的中继服务器，由它转送。
// 典型情况：手机本身开热点给电脑上网——安卓的浏览器不会用“热点那张网卡”直接连，
// 绕出去又绕回来的路一开始通、几秒后就断（平板、电脑都连在热点上反而没问题）。
// 中继用的是 Open Relay（免费）的“共享密钥”登录：用户名＝到期时间，密码＝用密钥算出来的签名
const TURN_HOST = 'staticauth.openrelay.metered.ca', TURN_SECRET = 'openrelayprojectsecret';
let turnCache = null;
// 另外两个不用注册账号的免费中继（任何一个能用就行；浏览器会自己挑能通的那个）
const FREE_TURN = [
  { urls: ['turn:openrelay.metered.ca:80', 'turn:openrelay.metered.ca:443', 'turn:openrelay.metered.ca:443?transport=tcp'], username: 'openrelayproject', credential: 'openrelayproject' },
  { urls: ['turn:freeturn.net:3478', 'turn:freeturn.net:3478?transport=tcp', 'turns:freeturn.net:5349'], username: 'free', credential: 'free' },
];
async function turnServers() {
  if (turnCache && turnCache.exp - Date.now() / 1000 > 3600) return turnCache.list;
  try {
    const exp = Math.floor(Date.now() / 1000) + 24 * 3600, username = `${exp}:soundmesh`;
    const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(TURN_SECRET), { name: 'HMAC', hash: 'SHA-1' }, false, ['sign']);
    const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(username)));
    const credential = btoa(String.fromCharCode(...sig));
    const list = [{ urls: [`turn:${TURN_HOST}:80`, `turn:${TURN_HOST}:443`, `turn:${TURN_HOST}:443?transport=tcp`, `turns:${TURN_HOST}:443?transport=tcp`], username, credential }, ...FREE_TURN];
    turnCache = { exp, list };
    return list;
  } catch { return FREE_TURN; }
}
// 检查中继服务器能不能用：只准用中继、看 6 秒内能不能拿到中继地址
export async function turnCheck() {
  try {
    const t = new URLSearchParams(location.search).get('turn');
    let servers = await turnServers();
    if (!servers.length) servers = FREE_TURN;
    if (t) { const [h, p, u, c] = t.split(':'); servers = [{ urls: `turn:${h}:${p}`, username: u, credential: c }]; }
    if (!servers.length) return false;
    const pc = new RTCPeerConnection({ iceServers: servers, iceTransportPolicy: 'relay' });
    pc.createDataChannel('check');
    const ok = new Promise((res) => {
      pc.onicecandidate = (e) => { if (e.candidate && / relay /.test(e.candidate.candidate)) res(true); if (!e.candidate) res(false); };
      setTimeout(() => res(false), 6000);
    });
    await pc.setLocalDescription(await pc.createOffer());
    const r = await ok; pc.close(); return r;
  } catch { return false; }
}
const STUN = [{ urls: 'stun:stun.l.google.com:19302' }, { urls: 'stun:stun1.l.google.com:19302' }, { urls: 'stun:stun.cloudflare.com:3478' }];
function peerOptions(turn = [], relayOnly = false) {
  const q = new URLSearchParams(location.search).get('peer'); // 测试用：自架 PeerJS 服务器
  const t = new URLSearchParams(location.search).get('turn'); // 测试用：自架中继 host:port:user:pass
  if (t) { const [h, p, u, c] = t.split(':'); turn = [{ urls: `turn:${h}:${p}`, username: u, credential: c }]; }
  const base = { debug: 1, config: { iceServers: [...STUN, ...turn], ...(relayOnly ? { iceTransportPolicy: 'relay' } : {}) } };
  if (!q) return base;
  const [host, port] = q.split(':');
  return { ...base, host, port: Number(port) || 9000, path: '/', secure: location.protocol === 'https:' && host !== 'localhost' };
}
// 备用通道也带上中继：直接连得通就直连（浏览器自己会优先选直连），打不通（例如开热点的那台手机）就自动改走中继
function trysteroConfig(kind, turn = [], relayOnly = false) {
  const cfg = { appId: 'soundmesh3.alloong.github.io', rtcConfig: { iceServers: [{ urls: 'stun:stun.l.google.com:19302' }, { urls: 'stun:stun.cloudflare.com:3478' }, ...turn], ...(relayOnly ? { iceTransportPolicy: 'relay' } : {}) } };
  const relay = new URLSearchParams(location.search).get('relay'); // 测试用：指定中继
  if (relay && kind === 'nostr') cfg.relayConfig = { urls: [relay], redundancy: 1 };
  return cfg;
}
// 备用通道：三种互不相干的公共“介绍人”（任何一种能用就连得上）。
// 以前只有 PeerJS + Nostr 两种；今天平板两种都卡住，所以再加 BitTorrent 追踪服务器、MQTT 服务器两种。
export const KINDS = [['nostr', 'Nostr'], ['torrent', 'BT'], ['mqtt', 'MQTT']];
const tjoin = (kind) => window.TrysteroMulti?.[kind] || (kind === 'nostr' ? window.Trystero?.joinRoom : null);

// 二进制帧：[u16 头长度][头 JSON][数据]
export function packBin(hdr, payload) {
  const h = new TextEncoder().encode(JSON.stringify(hdr));
  const p = payload ? new Uint8Array(payload.buffer ? payload.buffer : payload, payload.byteOffset || 0, payload.byteLength) : new Uint8Array(0);
  const out = new Uint8Array(2 + h.length + p.length);
  new DataView(out.buffer).setUint16(0, h.length);
  out.set(h, 2); out.set(p, 2 + h.length);
  return out.buffer;
}
export function unpackBin(buf) {
  const u = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  const n = new DataView(u.buffer, u.byteOffset).getUint16(0);
  return { hdr: JSON.parse(new TextDecoder().decode(u.subarray(2, 2 + n))), payload: u.subarray(2 + n) };
}

class Emitter extends EventTarget { emit(type, detail) { this.dispatchEvent(new CustomEvent(type, { detail })); } }

// ================= 控制端：同时开两个入口 =================
const AUDIO_ID = 100; // 声音通道的固定编号：两边都直接开这个编号，不需要再交换讯息

function audioChannel(conn, onData) {
  // 在同一条 WebRTC 连线上开“约定好”的第二条通道（两边各开一次，自动接在一起）
  const pc = conn.peerConnection;
  if (!pc) return null;
  try {
    const ch = pc.createDataChannel('sm-audio', { negotiated: true, id: AUDIO_ID, ordered: true });
    ch.binaryType = 'arraybuffer';
    ch.onmessage = (e) => { try { onData(unpackBin(e.data)); } catch {} };
    return ch;
  } catch { return null; }
}
function sendCtl(conn, m) {
  if (!conn?.open) return false;
  try { conn.dataChannel ? conn.dataChannel.send(JSON.stringify(m)) : conn.send(JSON.stringify(m)); return true; } catch { return false; }
}
function parseCtl(d) {
  if (typeof d === 'string') { try { return JSON.parse(d); } catch { return null; } }
  if (d instanceof ArrayBuffer || ArrayBuffer.isView(d)) { try { return JSON.parse(new TextDecoder().decode(d)); } catch { return null; } }
  return d && typeof d === 'object' ? d : null;
}

class PeerHost extends Emitter {
  constructor(code) {
    super(); this.code = code; this.clients = new Map(); this.via = '主通道'; this.state = 'connecting'; this.since = performance.now();
    this.start();
    // 看门狗：电脑的网页开很久，PeerJS 配对服务器那边的登记可能已经掉了（平板就会一直“正在连接”）。
    // 每 5 秒检查：登记掉了、断线超过 10 秒、或 15 秒都没登记成功 → 整个重新登记（已经连上的设备不受影响）
    setInterval(() => {
      const pr = this.peer, now = performance.now();
      if (!pr) return;
      if (pr.destroyed || (this.state !== 'open' && now - this.since > 15000)) this.renew();
      else if (pr.disconnected) { try { pr.reconnect(); } catch {} }
    }, 5000);
  }
  set(st) { if (st !== this.state) { this.state = st; this.since = performance.now(); } this.emit('status', st); }
  renew() {
    const old = this.peer; this.peer = null;
    // 已经连上的设备的连线属于旧的 peer：只断开配对服务器，不拆连线
    try { old?.disconnect(); } catch {}
    this.set('connecting'); this.start(true);
  }
  async start(again) {
    const turn = await turnServers(); // 控制端也准备好中继，手机改走中继时两边才接得上
    if (this.peer) return;
    const peer = (this.peer = new window.Peer(PREFIX + this.code.toLowerCase(), peerOptions(turn)));
    peer.on('open', () => { if (this.peer === peer) this.set('open'); });
    peer.on('disconnected', () => { if (this.peer !== peer) return; this.set('signal-lost'); setTimeout(() => { if (!peer.destroyed && this.peer === peer) try { peer.reconnect(); } catch {} }, 1500); });
    peer.on('error', (e) => {
      if (this.peer !== peer) return;
      if (e.type === 'unavailable-id') this.set(again ? 'connecting' : 'taken'); // 重新登记时旧的名字可能还没释放：看门狗会再试
      else if (e.type !== 'peer-unavailable') this.set('error:' + (e.type || e.message));
    });
    peer.on('connection', (conn) => {
      // 每条连线就是一个独立的客户（不再用对方的 id 合并）：哪条讯息从哪条来，就从哪条回
      const c = { key: 'p:' + conn.peer + ':' + conn.connectionId, via: '主通道', conn, audio: null, did: null, link: this, alive: true };
      this.clients.set(c.key, c);
      const ready = () => { if (!c.audio) c.audio = audioChannel(conn, (data) => this.emit('bin', { client: c, data })); };
      conn.on('open', ready);
      if (conn.open) ready();
      conn.on('data', (d) => { const m = parseCtl(d); if (m) this.emit('msg', { client: c, msg: m }); });
      const gone = () => { if (!c.alive) return; c.alive = false; this.clients.delete(c.key); try { c.audio?.close(); } catch {} this.emit('gone', c); };
      conn.on('close', gone); conn.on('error', gone);
    });
  }
  send(c, m) { return sendCtl(c.conn, m); }
  sendBin(c, buf) { if (c.audio?.readyState === 'open') try { c.audio.send(buf); return true; } catch {} return false; }
  buffered(c) { return c.audio?.bufferedAmount || 0; }
  drop(c) { try { c.audio?.close(); } catch {} try { c.conn.close(); } catch {} }
}

class TrysteroHost extends Emitter {
  constructor(code, kind, label) {
    super(); this.clients = new Map(); this.kind = kind; this.via = '备用通道 ' + label; this.state = 'off';
    if (!tjoin(kind)) return;
    turnServers().then((turn) => this.init(code, kind, turn));
  }
  init(code, kind, turn) {
    const join = tjoin(kind);
    try { this.room = join(trysteroConfig(kind, turn), 'sm3-' + code.toLowerCase()); } catch (e) { this.state = 'error'; console.warn(kind, e); return; }
    this.state = 'open';
    this.ctl = this.room.makeAction('ctl'); this.bin = this.room.makeAction('bin');
    const k = kind[0];
    this.room.onPeerJoin((peerId) => {
      const id = typeof peerId === 'string' ? peerId : peerId?.peerId;
      const c = { key: k + ':' + id, peer: id, via: this.via, did: null, link: this, pending: 0 };
      this.clients.set(c.key, c);
      this.ctl.send({ t: 'iamhost' }, { target: id })?.catch?.(() => {});
    });
    this.room.onPeerLeave((peerId) => {
      const id = typeof peerId === 'string' ? peerId : peerId?.peerId, c = this.clients.get(k + ':' + id);
      if (c) { this.clients.delete(c.key); this.emit('gone', c); }
    });
    this.ctl.onMessage((d, meta) => {
      const id = typeof meta === 'string' ? meta : meta?.peerId, c = this.clients.get(k + ':' + id);
      if (d?.t === 'whohost') { this.ctl.send({ t: 'iamhost' }, { target: id })?.catch?.(() => {}); return; } // 设备没收到“我是控制端”：再说一次
      if (c) this.emit('msg', { client: c, msg: d });
    });
    this.bin.onMessage((d, meta) => { const id = typeof meta === 'string' ? meta : meta?.peerId, c = this.clients.get(k + ':' + id); if (c) this.emit('bin', { client: c, data: unpackBin(d) }); });
  }
  send(c, m) { try { this.ctl?.send(m, { target: c.peer })?.catch?.(() => {}); return true; } catch { return false; } }
  sendBin(c, buf) {
    if (!this.bin) return false;
    const u = new Uint8Array(buf); c.pending += u.byteLength;
    const p = this.bin.send(u, { target: c.peer });
    const done = () => { c.pending -= u.byteLength; };
    if (p?.then) p.then(done, done); else done();
    return true;
  }
  buffered(c) { return c.pending || 0; }
  drop(c) { this.clients.delete(c.key); }
}

export class Host extends Emitter {
  constructor(code) {
    super();
    this.links = [new PeerHost(code)];
    for (const [kind, label] of KINDS) if (tjoin(kind)) this.links.push(new TrysteroHost(code, kind, label));
    for (const l of this.links) for (const ev of ['msg', 'bin', 'gone']) l.addEventListener(ev, (e) => this.emit(ev, e.detail));
    this.links[0].addEventListener('status', (e) => this.emit('status', e.detail));
  }
  // 每条入口的状态（控制端画面显示用）
  get paths() { return this.links.map((l) => ({ via: l.via, state: l.state })); }
  get clients() { const out = []; for (const l of this.links) for (const c of l.clients.values()) out.push(c); return out; }
  send(c, m) { return c.link.send(c, m); }
  sendBin(c, buf) { return c.link.sendBin(c, buf); }
  buffered(c) { return c.link.buffered(c); }
  drop(c) { c.link.drop(c); }
}

// ================= 播放节点 =================
class PeerNode extends Emitter {
  constructor(code, relay) {
    super(); this.code = code; this.relay = relay; this.via = relay ? '中继' : '主通道'; this.open = false; this.state = 'signal';
    this.start();
    // 自己的重试：配对服务器 10 秒都没回应、或找到电脑但 12 秒都没连通 → 换一个新身份重来（不用等整个重来）
    this.watch = setInterval(() => {
      if (this.closed || this.open) return;
      const now = performance.now();
      if ((this.state === 'signal' || this.state === 'signal-error') && now - this.t0 > 10000) this.renew();
      else if (this.state === 'dialing' && now - this.tDial > 12000) this.renew();
    }, 1000);
  }
  set(st) { this.state = st; this.emit('status', st); }
  renew() { try { this.peer?.destroy(); } catch {} this.peer = null; this.conn = null; this.start(); }
  async start() {
    this.t0 = performance.now(); this.set('signal');
    const turn = await turnServers();
    if (this.closed || this.peer) return;
    const peer = (this.peer = new window.Peer(peerOptions(turn, this.relay)));
    // 配对服务器只负责“介绍”。手机常常跟它断线又重连：连线已经开着的时候一律不理
    peer.on('open', () => { if (this.peer === peer && !this.conn && !this.open) this.connect(); });
    peer.on('disconnected', () => setTimeout(() => { if (!peer.destroyed && !this.closed && this.peer === peer) try { peer.reconnect(); } catch {} }, 1500));
    peer.on('error', (e) => {
      if (this.closed || this.open || this.peer !== peer) return;
      if (e.type === 'peer-unavailable') { this.conn = null; this.set('no-host'); setTimeout(() => this.peer === peer && !this.open && !this.closed && this.connect(), 3000); }
      else if (['network', 'server-error', 'socket-error', 'socket-closed', 'browser-incompatible'].includes(e.type)) this.set('signal-error');
    });
  }
  connect() {
    if (this.closed || this.open || !this.peer || this.peer.destroyed) return;
    this.tDial = performance.now(); this.set('dialing');
    const conn = (this.conn = this.peer.connect(PREFIX + this.code.toLowerCase(), { label: 'sm', serialization: 'raw', reliable: true }));
    conn.on('open', () => {
      if (this.conn !== conn || this.closed) return;
      this.audio = audioChannel(conn, (d) => this.emit('bin', d));
      this.open = true; this.set('open');
    });
    conn.on('data', (d) => { if (this.conn === conn) { const m = parseCtl(d); if (m) this.emit('msg', m); } });
    const lost = () => { if (this.conn !== conn || this.closed) return; const was = this.open; this.open = false; this.conn = null; if (was) this.set('lost'); };
    conn.on('close', lost); conn.on('error', lost);
  }
  send(m) { sendCtl(this.conn, m); }
  sendBin(buf) { if (this.audio?.readyState === 'open') try { this.audio.send(buf); } catch {} }
  close() { this.closed = true; clearInterval(this.watch); try { this.conn?.close(); } catch {} try { this.peer?.destroy(); } catch {} }
}

class TrysteroNode extends Emitter {
  constructor(code, kind, label, relay) {
    super(); this.via = (relay ? '中继 ' : '备用通道 ') + label; this.kind = kind; this.open = false; this.host = null; this.state = 'signal';
    turnServers().then((turn) => {
      const join = tjoin(kind);
      if (!join || this.closed) return;
      try { this.room = join(trysteroConfig(kind, turn, relay), 'sm3-' + code.toLowerCase()); } catch { this.state = 'signal-error'; this.emit('status', 'signal-error'); return; }
      this.ctl = this.room.makeAction('ctl'); this.bin = this.room.makeAction('bin');
      const pid = (m) => (typeof m === 'string' ? m : m?.peerId);
      // 找到房间里的另一台（直连已通）：问它是不是控制端（控制端的“我是控制端”可能在我们准备好之前就送出了）
      this.room.onPeerJoin((meta) => {
        const id = pid(meta); if (this.host || this.closed) return;
        this.state = 'dialing'; this.emit('status', 'dialing');
        let n = 0; const ask = () => { if (this.host || this.closed || n++ > 6) return; try { this.ctl.send({ t: 'whohost' }, { target: id })?.catch?.(() => {}); } catch {} setTimeout(ask, 700); };
        ask();
      });
      this.ctl.onMessage((d, meta) => {
        const id = pid(meta);
        if (d?.t === 'iamhost') { if (this.host !== id) { this.host = id; this.open = true; this.state = 'open'; this.emit('status', 'open'); } return; }
        if (id === this.host) this.emit('msg', d);
      });
      this.bin.onMessage((d, meta) => { if (pid(meta) === this.host) this.emit('bin', unpackBin(d)); });
      this.room.onPeerLeave((meta) => { if (pid(meta) === this.host) { this.host = null; this.open = false; this.state = 'lost'; this.emit('status', 'lost'); } });
    });
  }
  send(m) { if (this.host) try { this.ctl.send(m, { target: this.host })?.catch?.(() => {}); } catch {} }
  sendBin(buf) { if (this.host) try { this.bin.send(new Uint8Array(buf), { target: this.host })?.catch?.(() => {}); } catch {} }
  close() { this.closed = true; try { this.room?.leave(); } catch {} }
}

// 节点：两条同时试，谁先打开用谁。“真的连上”（收到控制端回应）由 app 层确认，没确认就 app 层调用 restart()
export class Node extends Emitter {
  constructor(code) { super(); this.code = code; this.cur = null; this.cands = []; queueMicrotask(() => this.restart()); } // 等 app 接好监听再开始（以前第一个“正在连接”会漏掉）
  get via() { return this.cur?.via || ''; }
  get pc() { return this.cur?.conn?.peerConnection || null; }
  get open() { return !!this.cur?.open; }
  stop() { this.stopped = true; clearTimeout(this.t2); clearTimeout(this.tAll); clearTimeout(this.tLost); for (const c of this.cands) try { c.close(); } catch {} this.cands = []; this.cur = null; }
  // relay＝true：这一次只走中继（直接连已经失败过）
  restart(relay = this.relay) {
    if (this.stopped) return;
    this.relay = relay;
    clearTimeout(this.t2); clearTimeout(this.tAll); clearTimeout(this.tLost);
    for (const c of this.cands) try { c.close(); } catch {}
    this.cands = []; this.cur = null;
    this.emit('status', 'connecting');
    // 所有入口同时试（以前备用通道要等 2 秒才开始）：主通道（PeerJS）+ 三种备用介绍人，谁先连通用谁
    this.add(new PeerNode(this.code, this.relay));
    for (const [kind, label] of KINDS) if (tjoin(kind)) this.add(new TrysteroNode(this.code, kind, label, this.relay));
    this.tAll = setTimeout(() => { if (!this.cur) this.restart(); }, 60000);
  }
  // 每条路目前的状况（设备画面显示用）
  get paths() { return this.cands.map((c) => ({ via: c.via, state: c.state })); }
  add(link) {
    this.cands.push(link);
    link.addEventListener('msg', (e) => { if (this.cur === link) this.emit('msg', e.detail); });
    link.addEventListener('bin', (e) => { if (this.cur === link) this.emit('bin', e.detail); });
    link.addEventListener('status', (e) => {
      const st = e.detail;
      if (st === 'open' && !this.cur) {
        this.cur = link; clearTimeout(this.t2); clearTimeout(this.tAll);
        for (const o of this.cands) if (o !== link) try { o.close(); } catch {}
        this.cands = [link];
        this.emit('status', 'open');
      } else if (this.cur === link) {
        this.emit('status', st);
        if (st === 'lost' && !this.stopped) { clearTimeout(this.tLost); this.tLost = setTimeout(() => !this.stopped && this.restart(), 300); } // 断了：马上整个重来
      }
      else if (!this.cur && st !== 'open') this.emit('status', 'paths'); // 还没连上：让画面更新每条路的状况
    });
  }
  send(m) { this.cur?.send(m); }
  sendBin(buf) { this.cur?.sendBin(buf); }
}
