// 封印石 オンライン対戦 中継サーバー
// 役割: 部屋の作成/参加/ロビー状態の保持と、ホスト⇔ゲスト間のメッセージ中継のみ。
// ゲームシミュレーションはホストのブラウザが実行する（ホスト権威方式）。
'use strict';
const http = require('http');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const MAX_PLAYERS = 5; // キラー1 + 逃げる側4

const server = http.createServer((req, res) => {
  if (req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, rooms: rooms.size }));
  } else {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('sealing-stone relay server');
  }
});

const wss = new WebSocketServer({ server });
const rooms = new Map(); // code -> {code, hostId, started, members: Map<clientId, member>}
let nextClientId = 1;

function makeRoomCode() {
  const chars = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  for (let tries = 0; tries < 100; tries++) {
    let code = '';
    for (let i = 0; i < 5; i++) code += chars[Math.floor(Math.random() * chars.length)];
    if (!rooms.has(code)) return code;
  }
  return null;
}

function send(ws, obj) {
  if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj));
}

function roomState(room) {
  return {
    type: 'room',
    code: room.code,
    hostId: room.hostId,
    started: room.started,
    members: Array.from(room.members.values()).map(m => ({
      id: m.id, name: m.name, faction: m.faction, roleId: m.roleId, killerId: m.killerId
    }))
  };
}

function broadcastRoom(room) {
  const state = roomState(room);
  room.members.forEach(m => send(m.ws, state));
}

function sanitizeName(name) {
  const n = String(name || '').trim().slice(0, 12);
  return n || 'プレイヤー';
}

wss.on('connection', (ws) => {
  const clientId = 'c' + (nextClientId++);
  let room = null;

  send(ws, { type: 'hello', clientId });

  ws.on('message', (data) => {
    let msg;
    try { msg = JSON.parse(data.toString()); } catch (e) { return; }
    if (!msg || typeof msg.type !== 'string') return;

    if (msg.type === 'create') {
      if (room) return;
      const code = makeRoomCode();
      if (!code) { send(ws, { type: 'error', message: '部屋を作れませんでした' }); return; }
      room = { code, hostId: clientId, started: false, members: new Map() };
      room.members.set(clientId, {
        id: clientId, ws, name: sanitizeName(msg.name),
        faction: 'survivor', roleId: msg.roleId || 'mage', killerId: msg.killerId || 'knight'
      });
      rooms.set(code, room);
      broadcastRoom(room);
      return;
    }

    if (msg.type === 'join') {
      if (room) return;
      const code = String(msg.code || '').trim().toUpperCase();
      const target = rooms.get(code);
      if (!target) { send(ws, { type: 'error', message: 'その部屋コードの部屋が見つかりません' }); return; }
      if (target.started) { send(ws, { type: 'error', message: 'その試合はもう始まっています' }); return; }
      if (target.members.size >= MAX_PLAYERS) { send(ws, { type: 'error', message: '部屋が満員です（最大5人）' }); return; }
      room = target;
      room.members.set(clientId, {
        id: clientId, ws, name: sanitizeName(msg.name),
        faction: 'survivor', roleId: msg.roleId || 'mage', killerId: msg.killerId || 'knight'
      });
      broadcastRoom(room);
      return;
    }

    if (!room) return;
    const me = room.members.get(clientId);
    if (!me) return;

    if (msg.type === 'select') {
      if (room.started) return;
      const faction = msg.faction === 'killer' ? 'killer' : 'survivor';
      if (faction === 'killer') {
        // キラー枠は1人だけ
        for (const m of room.members.values()) {
          if (m.id !== clientId && m.faction === 'killer') {
            send(ws, { type: 'error', message: 'キラー枠はもう埋まっています' });
            broadcastRoom(room);
            return;
          }
        }
      } else {
        let survivors = 0;
        for (const m of room.members.values()) {
          if (m.id !== clientId && m.faction === 'survivor') survivors++;
        }
        if (survivors >= 4) {
          send(ws, { type: 'error', message: '逃げる側の枠が満員です' });
          broadcastRoom(room);
          return;
        }
      }
      me.faction = faction;
      if (typeof msg.roleId === 'string') me.roleId = msg.roleId;
      if (typeof msg.killerId === 'string') me.killerId = msg.killerId;
      if (typeof msg.name === 'string') me.name = sanitizeName(msg.name);
      broadcastRoom(room);
      return;
    }

    if (msg.type === 'start') {
      if (clientId !== room.hostId || room.started) return;
      room.started = true;
      // ホストが組み立てた開始設定を全員へ配る
      room.members.forEach(m => {
        if (m.id !== clientId) send(m.ws, { type: 'start', config: msg.config });
      });
      broadcastRoom(room);
      return;
    }

    // ゲーム中の中継: to:'host' はホストへ、to:'all' はホスト以外全員へ
    if (msg.type === 'relay') {
      const payload = { type: 'relay', from: clientId, data: msg.data };
      if (msg.to === 'host') {
        const host = room.members.get(room.hostId);
        if (host && host.id !== clientId) send(host.ws, payload);
      } else if (msg.to === 'all' && clientId === room.hostId) {
        room.members.forEach(m => { if (m.id !== clientId) send(m.ws, payload); });
      }
      return;
    }
  });

  ws.on('close', () => {
    if (!room) return;
    const wasHost = clientId === room.hostId;
    room.members.delete(clientId);
    if (wasHost) {
      // ホスト切断: 部屋を解散
      room.members.forEach(m => send(m.ws, { type: 'roomClosed', message: 'ホストが切断したため部屋が解散しました' }));
      rooms.delete(room.code);
    } else {
      // ゲスト切断: ホストに通知（その枠はCPUに切り替えて試合継続）
      const host = room.members.get(room.hostId);
      if (host) send(host.ws, { type: 'peerLeft', clientId });
      if (room.members.size === 0) rooms.delete(room.code);
      else broadcastRoom(room);
    }
    room = null;
  });

  ws.on('error', () => {});
});

server.listen(PORT, () => {
  console.log('sealing-stone relay listening on ' + PORT);
});
