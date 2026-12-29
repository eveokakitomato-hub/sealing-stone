// 封印石 オンライン対戦 中継サーバー
// 役割: 部屋の作成/参加/ロビー状態の保持と、ホスト⇔ゲスト間のメッセージ中継のみ。
// ゲームシミュレーションはホストのブラウザが実行する（ホスト権威方式）。
'use strict';
const http = require('http');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const MAX_PLAYERS = 5; // キラー1 + サバイバー4
const ROLE_IDS = ['mage','scout','healer','decoy','thief','miko','hunter','smith'];
const KILLER_IDS = ['knight','beast','wraith'];
const CPU_NAMES = ['ユキ','ソラ','レン','ハナ','カイ','ミオ','リン','タク'];
// サバイバーの見た目パーツ（クライアントの CHAR_PARTS と対応。検証用ホワイトリスト）
const PART_IDS = {
  hair: ['long','twin','pony','bob','short','spiky'],
  hairColor: ['brown','black','blond','pink','blue','green','purple','red','silver','orange'],
  eyeColor: ['teal','blue','brown','green','pink','purple','red','gold','gray'],
  skin: ['fair','cream','tan','brown'],
  outfit: ['dress','robe','shirt','hakama','apron','cloak','hoodie'],
  outfitColor: ['white','blue','pink','green','orange','purple','red','brown','navy','black'],
  accessory: ['none','ribbon','flower','cap','hat','nurse','star','headband','feather','cat']
};
function sanitizeAppearance(ap) {
  if (!ap || typeof ap !== 'object') return null;
  const out = {};
  let any = false;
  for (const k of Object.keys(PART_IDS)) {
    if (typeof ap[k] === 'string' && PART_IDS[k].includes(ap[k])) { out[k] = ap[k]; any = true; }
  }
  return any ? out : null;
}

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
const rooms = new Map(); // code -> {code, hostId, started, phase, members: Map<clientId, member>}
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

function maskedMember(member, viewer, phase) {
  const out = {
    id: member.id, name: member.name, faction: member.faction,
    roleId: member.roleId, killerId: member.killerId, inLobby: !!member.inLobby,
    appearance: member.appearance || null
  };
  if (viewer && member.id !== viewer.id) {
    if (phase === 'room') {
      // 部屋画面では陣営だけを見せ、キャラ選択は待機画面まで伏せる。
      out.roleId = null;
      out.killerId = null;
      out.appearance = null;
    } else if (viewer.faction === 'survivor') {
      // 片方向の秘匿: サバイバーにはキラーの種類を見せない。
      // キラーにはサバイバーの役職が見える（ユーザー訂正仕様）。
      out.killerId = null;
    }
  }
  return out;
}

function roomStateFor(room, viewer) {
  return {
    type: 'room',
    code: room.code,
    hostId: room.hostId,
    started: room.started,
    phase: room.phase,
    allInLobby: Array.from(room.members.values()).every(m => m.inLobby),
    allInRoom: Array.from(room.members.values()).every(m => m.inLobby),
    members: Array.from(room.members.values()).map(m => maskedMember(m, viewer, room.phase))
  };
}

function broadcastRoom(room) {
  room.members.forEach(m => send(m.ws, roomStateFor(room, m)));
}

function shuffle(arr) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function buildStartConfig(room) {
  const members = Array.from(room.members.values());
  const killerMember = members.find(m => m.faction === 'killer');
  const survivorMembers = members.filter(m => m.faction === 'survivor');
  const usedRoles = survivorMembers.map(m => m.roleId);
  const cpuRoles = shuffle(ROLE_IDS.filter(id => usedRoles.indexOf(id) < 0));
  const names = shuffle(CPU_NAMES);
  const survivors = survivorMembers.map(m => ({
    clientId: m.id, name: m.name, roleId: m.roleId, appearance: m.appearance || null
  }));
  let ci = 0;
  while (survivors.length < 4) {
    survivors.push({
      clientId: null, name: names[ci],
      roleId: cpuRoles[ci % cpuRoles.length]
    });
    ci++;
  }
  return {
    survivors,
    killer: killerMember
      ? { clientId: killerMember.id, name: killerMember.name, killerId: killerMember.killerId }
      : { clientId: null, name: null, killerId: KILLER_IDS[Math.floor(Math.random() * KILLER_IDS.length)] }
  };
}

function maskedStartConfig(config, viewer) {
  const copy = JSON.parse(JSON.stringify(config));
  // サバイバーのゲストにはキラー種を送らない。キラーのゲストには
  // サバイバー役職をそのまま送る。ホストだけがシミュレーション用に全情報を持つ。
  if (viewer.faction === 'survivor') copy.killer.killerId = null;
  return copy;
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
      room = { code, hostId: clientId, started: false, phase: 'room', members: new Map() };
      room.members.set(clientId, {
        id: clientId, ws, name: sanitizeName(msg.name),
        faction: 'survivor', roleId: ROLE_IDS.includes(msg.roleId) ? msg.roleId : 'mage', killerId: KILLER_IDS.includes(msg.killerId) ? msg.killerId : 'knight', inLobby: true,
        appearance: sanitizeAppearance(msg.appearance)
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
      if (target.phase === 'playing' || target.phase === 'results') { send(ws, { type: 'error', message: 'その試合はもう始まっています' }); return; }
      if (target.members.size >= MAX_PLAYERS) { send(ws, { type: 'error', message: '部屋が満員です（最大5人）' }); return; }
      room = target;
      room.members.set(clientId, {
        id: clientId, ws, name: sanitizeName(msg.name),
        faction: 'survivor', roleId: ROLE_IDS.includes(msg.roleId) ? msg.roleId : 'mage', killerId: KILLER_IDS.includes(msg.killerId) ? msg.killerId : 'knight', inLobby: true,
        appearance: sanitizeAppearance(msg.appearance)
      });
      broadcastRoom(room);
      return;
    }

    if (!room) return;
    const me = room.members.get(clientId);
    if (!me) return;

    if (msg.type === 'select') {
      if (!me.inLobby) return;
      if (room.phase !== 'room' && room.phase !== 'waiting') return;
      if (room.phase === 'waiting') {
        // 待機画面では陣営は固定し、キャラ選択だけを受け付ける。
        const faction = msg.faction === 'killer' ? 'killer' : 'survivor';
        if (faction !== me.faction) {
          send(ws, { type: 'error', message: '待機画面では陣営を変更できません' });
          broadcastRoom(room);
          return;
        }
        if (ROLE_IDS.includes(msg.roleId)) me.roleId = msg.roleId;
        if (KILLER_IDS.includes(msg.killerId)) me.killerId = msg.killerId;
        if ('appearance' in msg) me.appearance = sanitizeAppearance(msg.appearance);
        if (typeof msg.name === 'string') me.name = sanitizeName(msg.name);
        broadcastRoom(room);
        return;
      }
      // 部屋画面では陣営選択だけを受け付け、キャラはまだ変更しない。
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
          send(ws, { type: 'error', message: 'サバイバーの枠が満員です' });
          broadcastRoom(room);
          return;
        }
      }
      me.faction = faction;
      if ('appearance' in msg) me.appearance = sanitizeAppearance(msg.appearance);
      if (typeof msg.name === 'string') me.name = sanitizeName(msg.name);
      broadcastRoom(room);
      return;
    }

    if (msg.type === 'advance') {
      // 部屋画面（陣営選択）→ 待機画面（キャラ選択）。キラー枠が
      // 空いていても進んでよい（その場合はCPUキラー）。
      if (clientId !== room.hostId || room.phase !== 'room') return;
      if (!Array.from(room.members.values()).every(m => m.inLobby)) {
        send(ws, { type: 'error', message: '全員が部屋画面に戻るまで進めません' });
        broadcastRoom(room);
        return;
      }
      room.phase = 'waiting';
      broadcastRoom(room);
      return;
    }

    if (msg.type === 'backToRoom') {
      if (clientId !== room.hostId || room.phase !== 'waiting') return;
      room.phase = 'room';
      broadcastRoom(room);
      return;
    }

    if (msg.type === 'start') {
      if (clientId !== room.hostId || room.phase === 'playing') return;
      if (room.phase !== 'waiting') {
        send(ws, { type: 'error', message: '先に待機画面へ進んでください' });
        broadcastRoom(room);
        return;
      }
      if (!Array.from(room.members.values()).every(m => m.inLobby)) {
        send(ws, { type: 'error', message: '全員が部屋画面に戻るまで開始できません' });
        broadcastRoom(room);
        return;
      }
      const config = buildStartConfig(room);
      room.started = true;
      room.phase = 'playing';
      room.members.forEach(m => { m.inLobby = false; });
      // ホストにはシミュレーション用の全情報、ゲストには受信者ごとに
      // マスクした開始設定を送る。
      room.members.forEach(m => {
        send(m.ws, {
          type: 'start',
          config: m.id === room.hostId ? config : maskedStartConfig(config, m)
        });
      });
      broadcastRoom(room);
      return;
    }

    if (msg.type === 'matchEnded') {
      if (clientId !== room.hostId || room.phase !== 'playing') return;
      room.phase = 'results';
      broadcastRoom(room);
      return;
    }

    if (msg.type === 'returnLobby') {
      if (room.phase === 'room') { me.inLobby = true; broadcastRoom(room); return; }
      if (room.phase === 'waiting') { broadcastRoom(room); return; }
      // 結果画面から部屋を抜けずに部屋画面へ戻る。ホストの終了通知と
      // 前後してもよいよう、playing 中の returnLobby も結果フェーズとして扱う。
      room.phase = 'results';
      me.inLobby = true;
      if (Array.from(room.members.values()).every(m => m.inLobby)) {
        room.started = false;
        room.phase = 'room';
      }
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
      else {
        // 結果画面で切断した人は部屋画面では空き枠（CPU）として扱い、
        // 残り全員が戻っていれば待機画面へ進める状態にする。
        if (room.phase === 'results' &&
            Array.from(room.members.values()).every(m => m.inLobby)) {
          room.started = false;
          room.phase = 'room';
        }
        broadcastRoom(room);
      }
    }
    room = null;
  });

  ws.on('error', () => {});
});

server.listen(PORT, () => {
  console.log('sealing-stone relay listening on ' + PORT);
});
