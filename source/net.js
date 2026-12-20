// SoundMesh 2 连接层
// 经验：
// 1. 公共信令服务器有时很慢：主通道（PeerJS）和备用通道（Trystero/Nostr）同时尝试，谁先通用谁，另一条关掉，
//    不再“6 秒就换、换来换去永远连不好”。
// 2. 通道打开 ≠ 真的连通：节点要收到控制端的 welcome 才算连上（双向确认），由 app 层判断。
// 3. 断线/假死由 app 层的心跳判断（几秒收不到回应就 kick 重新竞赛）。

const PREFIX = 'sm2-';

function peerOptions() {
  const q = new URLSearchParams(location.search).get('peer'); // 测试用：自架 PeerJS 服务器
  const base = { debug: 1, config: { iceServers: [{ urls: 'stun:stun.l.google.com:19302' }, { urls: 'stun:stun1.l.google.com:19302' }, { urls: 'stun:stun.cloudflare.com:3478' }] } };
  if (!q) return base;
  const [host, port] = q.split(':');
  return { ...base, host, port: Number(port) || 9000, path: '/', secure: location.protocol === 'https:' && host !== 'localhost' };
}
function trysteroConfig() {
  const cfg = { appId: 'soundmesh2.alloong.github.io', rtcConfig: { iceServers: [{ urls: 'stun:stun.l.google.com:19302' }, { urls: 'stun:stun.cloudflare.com:3478' }] } };
  const relay = new URLSearchParams(location.search).get('relay'); // 测试用：指定中继
  if (relay) cfg.relayConfig = { urls: [relay], redundancy: 1 };
  return cfg;
}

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
class PeerHost extends Emitter {
  constructor(code) { super(); this.code = code; this.clients = new Map(); this.start(); }
  start() {
    const peer = (this.peer = new window.Peer(PREFIX + this.code.toLowerCase(), peerOptions()));
    peer.on('open', () => this.emit('status', 'open'));
    peer.on('disconnected', () => { this.emit('status', 'signal-lost'); setTimeout(() => { if (!peer.destroyed) try { peer.reconnect(); } catch {} }, 1500); });
    peer.on('error', (e) => {
      if (e.type === 'unavailable-id') this.emit('status', 'taken');
      else if (e.type !== 'peer-unavailable') this.emit('status', 'error:' + (e.type || e.message));
    });
    peer.on('connection', (conn) => {
      const key = 'p:' + conn.peer;
      const c = this.clients.get(key) || { key, via: '主通道', ctl: null, bin: null, did: null, link: this };
      this.clients.set(key, c);
      if (conn.label === 'bin') c.bin = conn; else c.ctl = conn;
      conn.on('data', (d) => {
        if (conn.label === 'bin') this.emit('bin', { client: c, data: unpackBin(d) });
        else this.emit('msg', { client: c, msg: d });
      });
      const gone = () => {
        // 只清掉“关掉的这一条”：同一支手机可能已经换了新的连线，不能连新的一起清掉（以前会这样，控制端就送不出回应）
        if (conn.label === 'bin') { if (c.bin === conn) c.bin = null; } else if (c.ctl === conn) c.ctl = null;
        if (!c.ctl && !c.bin) { this.clients.delete(key); this.emit('gone', c); }
      };
      conn.on('close', gone); conn.on('error', gone);
    });
  }
  send(c, m) { if (c.ctl?.open) try { c.ctl.send(m); return true; } catch {} return false; }
  sendBin(c, buf) { if (c.bin?.open) try { c.bin.send(buf); return true; } catch {} return false; }
  buffered(c) { return c.bin?.dataChannel?.bufferedAmount || 0; }
  drop(c) { try { c.ctl?.close(); c.bin?.close(); } catch {} this.clients.delete(c.key); }
}

class TrysteroHost extends Emitter {
  constructor(code) {
    super(); this.clients = new Map();
    if (!window.Trystero) return;
    try { this.room = window.Trystero.joinRoom(trysteroConfig(), 'sm2-' + code.toLowerCase()); } catch { return; }
    this.ctl = this.room.makeAction('ctl'); this.bin = this.room.makeAction('bin');
    this.room.onPeerJoin((peerId) => {
      const id = typeof peerId === 'string' ? peerId : peerId?.peerId;
      const c = { key: 't:' + id, peer: id, via: '备用通道', did: null, link: this, pending: 0 };
      this.clients.set(c.key, c);
      this.ctl.send({ t: 'iamhost' }, { target: id }).catch?.(() => {});
    });
    this.room.onPeerLeave((peerId) => {
      const id = typeof peerId === 'string' ? peerId : peerId?.peerId, c = this.clients.get('t:' + id);
      if (c) { this.clients.delete(c.key); this.emit('gone', c); }
    });
    this.ctl.onMessage((d, meta) => { const id = typeof meta === 'string' ? meta : meta?.peerId, c = this.clients.get('t:' + id); if (c) this.emit('msg', { client: c, msg: d }); });
    this.bin.onMessage((d, meta) => { const id = typeof meta === 'string' ? meta : meta?.peerId, c = this.clients.get('t:' + id); if (c) this.emit('bin', { client: c, data: unpackBin(d) }); });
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
    if (window.Trystero) this.links.push(new TrysteroHost(code));
    for (const l of this.links) for (const ev of ['msg', 'bin', 'gone']) l.addEventListener(ev, (e) => this.emit(ev, e.detail));
    this.links[0].addEventListener('status', (e) => this.emit('status', e.detail));
  }
  get clients() { const out = []; for (const l of this.links) for (const c of l.clients.values()) out.push(c); return out; }
  send(c, m) { return c.link.send(c, m); }
  sendBin(c, buf) { return c.link.sendBin(c, buf); }
  buffered(c) { return c.link.buffered(c); }
  drop(c) { c.link.drop(c); }
}

// ================= 播放节点 =================
class PeerNode extends Emitter {
  constructor(code) { super(); this.code = code; this.via = '主通道'; this.open = false; this.start(); }
  start() {
    if (this.closed) return;
    const peer = (this.peer = new window.Peer(peerOptions()));
    // 配对服务器只负责“介绍”两台设备认识；声音通道建好之后就用不到它了。
    // 手机浏览器常常跟配对服务器断线又重连（会再触发一次 open、或报 network 错误）：
    // 声音通道还开着的时候一律不理，绝对不要因此拆掉正在用的通道（以前就是这样害手机一直重连）
    peer.on('open', () => { if (!this.open && !this.connecting) this.connect(); });
    peer.on('disconnected', () => setTimeout(() => { if (!peer.destroyed && !this.closed) try { peer.reconnect(); } catch {} }, 1500));
    peer.on('error', (e) => {
      if (this.closed || this.open) return;
      if (e.type === 'peer-unavailable') { this.connecting = false; this.emit('status', 'no-host'); setTimeout(() => !this.open && !this.closed && this.connect(), 3000); }
      else if (['network', 'server-error', 'socket-error', 'socket-closed'].includes(e.type)) { this.emit('status', 'signal-error'); setTimeout(() => { if (!this.open && !this.closed) { this.connecting = false; try { peer.destroy(); } catch {} this.start(); } }, 3000); }
    });
  }
  connect() {
    if (this.closed || this.open) return;
    this.connecting = true;
    clearTimeout(this.tConn);
    // 25 秒还没打开（很慢的网络）：整个重新开始（新的身份），不要在旧的连线还没结束时又开一条
    this.tConn = setTimeout(() => { if (!this.open && !this.closed) { this.connecting = false; try { this.peer.destroy(); } catch {} this.start(); } }, 25000);
    try { this.ctl?.close(); this.bin?.close(); } catch {}
    const id = PREFIX + this.code.toLowerCase();
    const ctl = (this.ctl = this.peer.connect(id, { label: 'ctl', serialization: 'json', reliable: true }));
    const bin = (this.bin = this.peer.connect(id, { label: 'bin', serialization: 'raw', reliable: true }));
    const check = () => { if (ctl.open && bin.open && !this.open && this.ctl === ctl) { this.open = true; this.connecting = false; clearTimeout(this.tConn); this.emit('status', 'open'); } };
    ctl.on('open', check); bin.on('open', check);
    ctl.on('data', (m) => this.emit('msg', m));
    bin.on('data', (d) => this.emit('bin', unpackBin(d)));
    const lost = () => { if (this.ctl !== ctl || this.closed || !this.open) return; this.open = false; this.connecting = false; this.emit('status', 'lost'); };
    ctl.on('close', lost); bin.on('close', lost); ctl.on('error', lost); bin.on('error', lost);
  }
  send(m) { if (this.ctl?.open) try { this.ctl.send(m); } catch {} }
  sendBin(buf) { if (this.bin?.open) try { this.bin.send(buf); } catch {} }
  close() { this.closed = true; try { this.peer.destroy(); } catch {} }
}

class TrysteroNode extends Emitter {
  constructor(code) {
    super(); this.via = '备用通道'; this.open = false; this.host = null;
    queueMicrotask(() => {
      if (!window.Trystero) return;
      try { this.room = window.Trystero.joinRoom(trysteroConfig(), 'sm2-' + code.toLowerCase()); } catch { this.emit('status', 'signal-error'); return; }
      this.ctl = this.room.makeAction('ctl'); this.bin = this.room.makeAction('bin');
      const pid = (m) => (typeof m === 'string' ? m : m?.peerId);
      this.ctl.onMessage((d, meta) => {
        const id = pid(meta);
        if (d?.t === 'iamhost') { if (this.host !== id) { this.host = id; this.open = true; this.emit('status', 'open'); } return; }
        if (id === this.host) this.emit('msg', d);
      });
      this.bin.onMessage((d, meta) => { if (pid(meta) === this.host) this.emit('bin', unpackBin(d)); });
      this.room.onPeerLeave((meta) => { if (pid(meta) === this.host) { this.host = null; this.open = false; this.emit('status', 'lost'); } });
    });
  }
  send(m) { if (this.host) try { this.ctl.send(m, { target: this.host })?.catch?.(() => {}); } catch {} }
  sendBin(buf) { if (this.host) try { this.bin.send(new Uint8Array(buf), { target: this.host })?.catch?.(() => {}); } catch {} }
  close() { this.closed = true; try { this.room?.leave(); } catch {} }
}

// 节点：两条同时试，谁先打开用谁。“真的连上”（收到控制端回应）由 app 层确认，没确认就 app 层调用 restart()
export class Node extends Emitter {
  constructor(code) { super(); this.code = code; this.cur = null; this.cands = []; this.restart(); }
  get via() { return this.cur?.via || ''; }
  get open() { return !!this.cur?.open; }
  restart() {
    clearTimeout(this.t2); clearTimeout(this.tAll);
    for (const c of this.cands) try { c.close(); } catch {}
    this.cands = []; this.cur = null;
    this.emit('status', 'connecting');
    this.add(new PeerNode(this.code));
    if (window.Trystero) this.t2 = setTimeout(() => { if (!this.cur) this.add(new TrysteroNode(this.code)); }, 2000);
    this.tAll = setTimeout(() => { if (!this.cur) this.restart(); }, 40000);
  }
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
      } else if (this.cur === link) this.emit('status', st);
      else if (!this.cur && link === this.cands[0] && st !== 'open') this.emit('status', st);
    });
  }
  send(m) { this.cur?.send(m); }
  sendBin(buf) { this.cur?.sendBin(buf); }
}
