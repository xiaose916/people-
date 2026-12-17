const express = require('express');
const http = require('http');
const path = require('path');
const { WebSocketServer } = require('ws');

const app = express();
app.use(express.static(path.join(__dirname, 'public')));
const server = http.createServer(app);
const wss = new WebSocketServer({ server });

const rooms = new Map();
const MAX_HP = 3;

const CARDS = {
  people:      { cost: -1, atk: 0,        def: 0,        type: 'normal' },
  gun:         { cost: 1,  atk: 1,        def: 1,        type: 'normal' },
  defence:     { cost: 0,  atk: 0,        def: 1,        type: 'normal' },
  back:        { cost: 2,  atk: 0,        def: 0,        type: 'normal' },
  superkill:   { cost: 4,  atk: 5,        def: Infinity, type: 'normal' },
  unbreakable: { cost: 1,  atk: 0,        def: 5,        type: 'normal' },
  nosurvive:   { cost: 2,  atk: 0,        def: 0,        type: 'special' },
};

function genCode() {
  let code;
  do {
    code = Math.random().toString(36).slice(2, 7).toUpperCase();
  } while (rooms.has(code));
  return code;
}

function send(ws, msg) {
  if (ws.readyState === 1) ws.send(JSON.stringify(msg));
}

function resolveRound(room) {
  const [c0, c1] = room.state.picks;
  const [e0, e1] = room.state.energies;
  const [hp0, hp1] = room.state.hp;
  const card0 = CARDS[c0];
  const card1 = CARDS[c1];
  if (!card0 || !card1) return;

  let newE0 = e0 - card0.cost;
  let newE1 = e1 - card1.cost;
  let newHp0 = hp0;
  let newHp1 = hp1;
  const logs = [];

  if (c0 === 'nosurvive' || c1 === 'nosurvive') {
    if (c0 === 'nosurvive' && c1 === 'nosurvive') {
      newHp0 -= 1;
      newHp1 -= 1;
      newE0 = 0;
      newE1 = 0;
      logs.push('双方都出 no one survive：各掉 1 血，能量清零');
    } else if (c0 === 'nosurvive') {
      newHp0 -= 1;
      newE0 = 0;
      if (c1 === 'superkill') {
        newHp1 -= 2;
        logs.push('你的 no one survive 对 super kill：你掉 1 血，对手掉 2 血');
      } else {
        logs.push('你的 no one survive 对普通牌：你掉 1 血并失去所有能量');
      }
    } else {
      newHp1 -= 1;
      newE1 = 0;
      if (c0 === 'superkill') {
        newHp0 -= 2;
        logs.push('对手的 no one survive 对 super kill：对手掉 1 血，你掉 2 血');
      } else {
        logs.push('对手的 no one survive 对普通牌：对手掉 1 血并失去所有能量');
      }
    }
  } else {
    let atk0 = card0.atk;
    let def0 = card0.def;
    let atk1 = card1.atk;
    let def1 = card1.def;

    if (c0 === 'back' && c1 === 'gun') {
      atk0 = 2;
      def0 = 2;
    }
    if (c1 === 'back' && c0 === 'gun') {
      atk1 = 2;
      def1 = 2;
    }

    const hit0 = atk1 > def0;
    const hit1 = atk0 > def1;

    if (hit0) {
      newHp0 -= 1;
      logs.push('你受到 1 点伤害');
    }
    if (hit1) {
      newHp1 -= 1;
      logs.push('对手受到 1 点伤害');
    }
    if (!hit0 && !hit1) {
      logs.push('双方均未破防');
    }
  }

  newHp0 = Math.max(0, newHp0);
  newHp1 = Math.max(0, newHp1);

  room.state.energies = [newE0, newE1];
  room.state.hp = [newHp0, newHp1];
  room.state.picks = [null, null];

  const gameOver = newHp0 <= 0 || newHp1 <= 0;
  room.state.phase = gameOver ? 'gameover' : 'picking';

  const msg = {
    type: 'resolve',
    round: room.state.round,
    picks: [c0, c1],
    hp: [newHp0, newHp1],
    energies: [newE0, newE1],
    gameOver,
    logs,
  };
  room.players.forEach(p => send(p, msg));
}

wss.on('connection', (ws) => {
  ws.roomCode = null;
  ws.playerId = null;

  ws.on('message', (data) => {
    let msg;
    try {
      msg = JSON.parse(data);
    } catch {
      return;
    }

    if (msg.type === 'create') {
      const code = genCode();
      const room = {
        code,
        players: [ws],
        state: {
          phase: 'waiting',
          round: 1,
          energies: [0, 0],
          hp: [MAX_HP, MAX_HP],
          picks: [null, null],
        },
      };
      rooms.set(code, room);
      ws.roomCode = code;
      ws.playerId = 0;
      send(ws, { type: 'created', code });
      return;
    }

    if (msg.type === 'join') {
      const code = (msg.code || '').toUpperCase();
      const room = rooms.get(code);
      if (!room) return send(ws, { type: 'error', message: '房间不存在' });
      if (room.players.length >= 2) return send(ws, { type: 'error', message: '房间已满' });

      room.players.push(ws);
      ws.roomCode = code;
      ws.playerId = 1;
      room.state.phase = 'picking';

      room.players.forEach((p, i) => {
        send(p, {
          type: 'start',
          yourId: i,
          energies: room.state.energies,
          hp: room.state.hp,
          round: room.state.round,
        });
      });
      return;
    }

    if (msg.type === 'pick') {
      const room = rooms.get(ws.roomCode);
      if (!room || room.state.phase !== 'picking') return;
      const idx = ws.playerId;
      if (room.state.picks[idx] !== null) return;

      const card = CARDS[msg.card];
      if (!card) return;
      if (room.state.energies[idx] < card.cost) return;

      room.state.picks[idx] = msg.card;
      send(ws, { type: 'picked', card: msg.card });

      const other = room.players.find(p => p !== ws);
      if (other) send(other, { type: 'opponentPicked' });

      if (room.state.picks[0] && room.state.picks[1]) {
        resolveRound(room);
      }
      return;
    }

    if (msg.type === 'nextRound') {
      const room = rooms.get(ws.roomCode);
      if (!room || room.state.phase !== 'gameover') return;

      room.state.phase = 'picking';
      room.state.round++;
      room.state.energies = [0, 0];
      room.state.hp = [MAX_HP, MAX_HP];
      room.state.picks = [null, null];

      room.players.forEach(p => send(p, {
        type: 'newRound',
        round: room.state.round,
        energies: room.state.energies,
        hp: room.state.hp,
      }));
      return;
    }
  });

  ws.on('close', () => {
    if (!ws.roomCode) return;
    const room = rooms.get(ws.roomCode);
    if (!room) return;
    const other = room.players.find(p => p !== ws);
    if (other) send(other, { type: 'opponentLeft' });
    rooms.delete(ws.roomCode);
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`Server running on http://localhost:${PORT}`);
});