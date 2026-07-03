const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 9090;
const TICK = 20;
const DT = 1 / TICK;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js':   'application/javascript',
  '.css':  'text/css',
  '.png':  'image/png',
  '.jpg':  'image/jpeg',
  '.svg':  'image/svg+xml',
};

const server = http.createServer((req, res) => {
  let p = req.url === '/' ? '/index.html' : req.url;
  p = path.join(__dirname, 'public', p);
  fs.readFile(p, (err, data) => {
    if (err) { res.writeHead(404); res.end('Not found'); return; }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(p)] || 'application/octet-stream' });
    res.end(data);
  });
});
const wss = new WebSocketServer({ server });

// --- Maps ---
const MAPS = [
  {
    name: 'Классика', w: 80, h: 80,
    obstacles: [[0,0,8,4,8],[ -18,-18,6,3,6],[18,-18,6,3,6],[-18,18,6,3,6],[18,18,6,3,6],[-26,0,4,2,8],[26,0,4,2,8],[0,-26,8,2,4],[0,26,8,2,4]],
    redSpawns: [[-32,-5,0],[-32,5,0]], blueSpawns: [[32,-5,3.1416],[32,5,3.1416]],
    capPoint: { x: 0, z: 0, r: 4 },
  },
  {
    name: 'Пустошь', w: 100, h: 100,
    obstacles: [[0,0,6,2,6],[-20,0,3,2,12],[20,0,3,2,12]],
    redSpawns: [[-40,-5,0],[-40,5,0]], blueSpawns: [[40,-5,3.1416],[40,5,3.1416]],
    capPoint: { x: 0, z: 0, r: 5 },
  },
  {
    name: 'Крепость', w: 60, h: 60,
    obstacles: [[0,0,10,5,10],[-12,-12,4,3,4],[12,-12,4,3,4],[-12,12,4,3,4],[12,12,4,3,4],[-18,-6,3,2,3],[-18,6,3,2,3],[18,-6,3,2,3],[18,6,3,2,3]],
    redSpawns: [[-24,-4,0],[-24,4,0]], blueSpawns: [[24,-4,3.1416],[24,4,3.1416]],
    capPoint: { x: 0, z: 0, r: 3 },
  },
];
const CAPTURE_RATE = 3; // % per sec per player
const CAPTURE_MAX = 100;
const BASE_SPEED = 14; const ROT = 2.8; const ACCEL = 20; const BRAKE = 30;
const BULLET_SPEED = 55; const SHOOT_COOLDOWN = 0.3; const SPEED_MULT = 2.2; const SPEED_DURATION = 5;
const SHIELD_RESPAWN = 20; const SPEED_RESPAWN = 18;

// --- Rooms ---
const rooms = new Map();
let nextRoom = 0;

function createRoom(name, hostId, mapIdx) {
  const id = `r${nextRoom++}`;
  const room = {
    id, name: name || 'Комната ' + id, hostId, mapIdx: mapIdx || 0,
    state: 'lobby', // lobby | playing | finished
    teams: { red: [], blue: [] },
    game: null, // set when game starts
  };
  rooms.set(id, room);
  return room;
}

// --- Players ---
const players = new Map();
let nextPid = 0;

function addPlayer(ws, id, name, color) {
  const p = { id, ws, name, color, roomId: null };
  players.set(id, p);
  return p;
}

function remPlayer(id) {
  const p = players.get(id);
  if (p && p.roomId) {
    const room = rooms.get(p.roomId);
    if (room) leaveRoom(p, room);
  }
  players.delete(id);
}

function joinRoom(player, room, team) {
  if (player.roomId) leaveRoom(player, rooms.get(player.roomId));
  const teams = room.teams;
  // Remove from any team first
  teams.red = teams.red.filter(x => x !== player.id);
  teams.blue = teams.blue.filter(x => x !== player.id);
  // Determine team
  const redC = teams.red.length, blueC = teams.blue.length;
  if (!team || (team === 'red' && redC > blueC) || (team === 'blue' && blueC > redC))
    team = redC <= blueC ? 'red' : 'blue';
  teams[team].push(player.id);
  player.roomId = room.id;
  broadcastRoom(room);
}

function leaveRoom(player, room) {
  if (!room) return;
  room.teams.red = room.teams.red.filter(x => x !== player.id);
  room.blue = room.blue.filter(x => x !== player.id);
  player.roomId = null;
  broadcastRoom(room);
  // Delete room if empty
  if (room.teams.red.length + room.teams.blue.length === 0) {
    rooms.delete(room.id);
  }
}

function broadcastRoom(room) {
  const pids = [...room.teams.red, ...room.teams.blue];
  const data = JSON.stringify({
    type: 'room_update', roomId: room.id, roomName: room.name,
    hostId: room.hostId, mapIdx: room.mapIdx,
    teams: {
      red: room.teams.red.map(id => ({ id, name: (players.get(id)||{}).name||'?' })),
      blue: room.teams.blue.map(id => ({ id, name: (players.get(id)||{}).name||'?' })),
    },
    state: room.state,
  });
  for (const pid of pids) {
    const p = players.get(pid);
    if (p && p.ws.readyState === 1) p.ws.send(data);
  }
}

// --- Game logic ---
function startGame(room) {
  const map = MAPS[room.mapIdx] || MAPS[0];
  const redPlayers = room.teams.red.map(id => players.get(id)).filter(Boolean);
  const bluePlayers = room.teams.blue.map(id => players.get(id)).filter(Boolean);
  if (redPlayers.length === 0 || bluePlayers.length === 0) return;

  // Build game state
  const gs = {
    state: 'playing',
    idCounter: 0,
    players: new Map(),
    bullets: [],
    shields: [
      { x: 22, z: 0, active: true, timer: 0 },
      { x: -22, z: 0, active: true, timer: 0 },
      { x: 0, z: 22, active: true, timer: 0 },
      { x: 0, z: -22, active: true, timer: 0 },
    ],
    speedBoosts: [
      { x: 30, z: 0, active: true, timer: 0 },
      { x: -30, z: 0, active: true, timer: 0 },
      { x: 0, z: 30, active: true, timer: 0 },
      { x: 0, z: -30, active: true, timer: 0 },
    ],
    capProgress: { red: 0, blue: 0 },
    capContested: false,
  };

  redPlayers.forEach((p, i) => {
    const sp = map.redSpawns[i % map.redSpawns.length];
    gs.players.set(p.id, {
      id: p.id, team: 'red', x: sp[0], z: sp[1], bodyAngle: sp[2],
      turretAngle: 0, speed: 0, hp: 100, alive: true, spawnTimer: 0,
      shield: false, speedBoost: false, speedTimer: 0,
      keys: { w:0, a:0, s:0, d:0 }, shoot: 0, lastShoot: 0,
    });
  });
  bluePlayers.forEach((p, i) => {
    const sp = map.blueSpawns[i % map.blueSpawns.length];
    gs.players.set(p.id, {
      id: p.id, team: 'blue', x: sp[0], z: sp[1], bodyAngle: sp[2],
      turretAngle: 0, speed: 0, hp: 100, alive: true, spawnTimer: 0,
      shield: false, speedBoost: false, speedTimer: 0,
      keys: { w:0, a:0, s:0, d:0 }, shoot: 0, lastShoot: 0,
    });
  });

  room.game = gs;
  room.state = 'playing';

  // Notify players
  const mapData = { idx: room.mapIdx, name: map.name, w: map.w, h: map.h, obstacles: map.obstacles, redSpawns: map.redSpawns, blueSpawns: map.blueSpawns, capPoint: map.capPoint };
  const allPids = [...room.teams.red, ...room.teams.blue];
  for (const pid of allPids) {
    const p = players.get(pid);
    if (p && p.ws.readyState === 1) {
      p.ws.send(JSON.stringify({ type: 'game_start', map: mapData, teams: { red: room.teams.red, blue: room.teams.blue } }));
    }
  }
}

// Game tick for a room
function tickRoom(room, dt) {
  const gs = room.game;
  if (!gs || gs.state !== 'playing') return;
  const map = MAPS[room.mapIdx] || MAPS[0];

  // Collision obstacles
  const obsColl = map.obstacles.map(o => [o[0], o[1], o[2]/2+2, o[3]/2+2]);

  // Respawn pickups
  for (const s of gs.shields) { if (!s.active) { s.timer -= dt; if (s.timer <= 0) s.active = true; } }
  for (const s of gs.speedBoosts) { if (!s.active) { s.timer -= dt; if (s.timer <= 0) s.active = true; } }

  for (const gp of gs.players.values()) {
    if (gp.hp <= 0) {
      gp.spawnTimer -= dt;
      if (gp.spawnTimer <= 0) {
        gp.hp = 100; gp.alive = true; gp.shield = false; gp.speedBoost = false; gp.speedTimer = 0;
        const spawns = gp.team === 'red' ? map.redSpawns : map.blueSpawns;
        const idx = Math.floor(Math.random() * spawns.length);
        gp.x = spawns[idx][0]; gp.z = spawns[idx][1]; gp.bodyAngle = spawns[idx][2];
        gp.speed = 0;
      }
      continue;
    }

    if (gp.speedBoost) { gp.speedTimer -= dt; if (gp.speedTimer <= 0) gp.speedBoost = false; }

    // Pickups
    if (!gp.shield) {
      for (const s of gs.shields) {
        if (!s.active) continue;
        const dx = gp.x - s.x, dz = gp.z - s.z;
        if (dx*dx + dz*dz < 3) { gp.shield = true; s.active = false; s.timer = SHIELD_RESPAWN; }
      }
    }
    if (!gp.speedBoost) {
      for (const s of gs.speedBoosts) {
        if (!s.active) continue;
        const dx = gp.x - s.x, dz = gp.z - s.z;
        if (dx*dx + dz*dz < 3) { gp.speedBoost = true; gp.speedTimer = SPEED_DURATION; s.active = false; s.timer = SPEED_RESPAWN; }
      }
    }

    // Movement
    let input = 0;
    if (gp.keys.w) input = 1;
    if (gp.keys.s) input = -1;
    const maxSpeed = gp.speedBoost ? BASE_SPEED * SPEED_MULT : BASE_SPEED;
    if (input) {
      gp.speed += ACCEL * dt * input;
      if (gp.speed > maxSpeed) gp.speed = maxSpeed;
      if (gp.speed < -maxSpeed * 0.4) gp.speed = -maxSpeed * 0.4;
    } else {
      if (Math.abs(gp.speed) < 0.5) gp.speed = 0;
      else gp.speed -= Math.sign(gp.speed) * BRAKE * dt;
    }
    if (gp.speed) {
      const fwd = [-Math.sin(gp.bodyAngle), -Math.cos(gp.bodyAngle)];
      const nx = gp.x + fwd[0] * gp.speed * dt;
      const nz = gp.z + fwd[1] * gp.speed * dt;
      // Collision
      let blocked = false;
      for (const [ox, oz, hw, hd] of obsColl)
        if (Math.abs(nx-ox) < hw && Math.abs(nz-oz) < hd) { blocked = true; break; }
      if (!blocked) {
        for (const op of gs.players.values()) {
          if (op.id === gp.id || op.hp <= 0) continue;
          const dx = nx - op.x, dz = nz - op.z;
          if (dx*dx + dz*dz < 6.25) { blocked = true; break; }
        }
      }
      // Arena bounds
      const hw = map.w/2 - 1.5, hh = map.h/2 - 1.5;
      if (nx < -hw || nx > hw || nz < -hh || nz > hh) blocked = true;
      if (!blocked) { gp.x = nx; gp.z = nz; }
    }
    if (gp.keys.a) gp.bodyAngle += ROT * dt;
    if (gp.keys.d) gp.bodyAngle -= ROT * dt;
    if (gp.hp < 100) gp.hp = Math.min(100, gp.hp + 3 * dt);
  }

  // Shooting
  for (const gp of gs.players.values()) {
    if (gp.hp <= 0) continue;
    if (gp.shoot && Date.now() - gp.lastShoot > SHOOT_COOLDOWN * 1000) {
      gp.lastShoot = Date.now();
      const a = gp.bodyAngle + gp.turretAngle;
      const dir = [-Math.sin(a), -Math.cos(a)];
      const n = `b${Date.now()}_${Math.random().toString(36).slice(2,6)}`;
      gs.bullets.push({
        id: n, owner: gp.id, life: 3,
        x: gp.x + dir[0] * 2, y: 1.1, z: gp.z + dir[1] * 2,
        vx: dir[0] * BULLET_SPEED, vz: dir[1] * BULLET_SPEED,
      });
    }
    gp.shoot = 0;
  }

  // Bullets
  for (let i = gs.bullets.length - 1; i >= 0; i--) {
    const b = gs.bullets[i];
    b.life -= dt;
    if (b.life <= 0) { gs.bullets.splice(i, 1); continue; }
    b.x += b.vx * dt; b.z += b.vz * dt;
    for (const gp of gs.players.values()) {
      if (gp.id === b.owner || gp.hp <= 0) continue;
      const dx = b.x - gp.x, dz = b.z - gp.z;
      if (dx*dx + dz*dz < 4) {
        b.life = -1;
        if (gp.shield) { gp.shield = false; }
        else { gp.hp = Math.max(0, gp.hp - 35); if (gp.hp <= 0) { gp.alive = false; gp.spawnTimer = 3; } }
        break;
      }
    }
  }

  // Capture point
  const cp = map.capPoint;
  let redIn = 0, blueIn = 0;
  for (const gp of gs.players.values()) {
    if (gp.hp <= 0) continue;
    const dx = gp.x - cp.x, dz = gp.z - cp.z;
    if (dx*dx + dz*dz < cp.r * cp.r) {
      if (gp.team === 'red') redIn++;
      else blueIn++;
    }
  }
  if (redIn > 0 && blueIn === 0) {
    gs.capProgress.red = Math.min(gs.capProgress.red + CAPTURE_RATE * redIn * dt, CAPTURE_MAX);
  } else if (blueIn > 0 && redIn === 0) {
    gs.capProgress.blue = Math.min(gs.capProgress.blue + CAPTURE_RATE * blueIn * dt, CAPTURE_MAX);
  }
  gs.capContested = redIn > 0 && blueIn > 0;

  // Check win
  if (gs.capProgress.red >= CAPTURE_MAX) { endGame(room, 'red'); return; }
  if (gs.capProgress.blue >= CAPTURE_MAX) { endGame(room, 'blue'); return; }
}

function endGame(room, winner) {
  room.state = 'finished';
  const allPids = [...room.teams.red, ...room.teams.blue];
  for (const pid of allPids) {
    const p = players.get(pid);
    if (p && p.ws.readyState === 1)
      p.ws.send(JSON.stringify({ type: 'game_over', winner }));
  }
  // Return to lobby after 5 sec
  setTimeout(() => {
    if (room.game) room.game = null;
    room.state = 'lobby';
    broadcastRoom(room);
  }, 5000);
}

// --- Main game loop (ticks per room) ---
setInterval(() => {
  for (const room of rooms.values()) {
    if (room.state === 'playing' && room.game) {
      tickRoom(room, DT);

      // Build state message
      const map = MAPS[room.mapIdx] || MAPS[0];
      const gs = room.game;
      const state = {
        type: 'game_state',
        state: 'playing',
        players: [...gs.players.values()].map(gp => ({
          id: gp.id, team: gp.team,
          name: (players.get(gp.id)||{}).name || '?',
          x: gp.x, z: gp.z,
          bodyAngle: gp.bodyAngle, turretAngle: gp.turretAngle,
          speed: gp.speed, hp: gp.hp, alive: gp.alive,
          shield: gp.shield, speedBoost: gp.speedBoost,
        })),
        bullets: gs.bullets.map(b => ({ id: b.id, x: b.x, y: b.y, z: b.z, vx: b.vx, vz: b.vz })),
        shields: gs.shields.map(s => ({ x: s.x, z: s.z, active: s.active })),
        speedBoosts: gs.speedBoosts.map(s => ({ x: s.x, z: s.z, active: s.active })),
        capProgress: { red: Math.round(gs.capProgress.red), blue: Math.round(gs.capProgress.blue) },
        capContested: gs.capContested,
        capRadius: map.capPoint.r,
      };
      const msg = JSON.stringify(state);
      const allPids = [...room.teams.red, ...room.teams.blue];
      for (const pid of allPids) {
        const p = players.get(pid);
        if (p && p.ws.readyState === 1) p.ws.send(msg);
      }
    }
  }
}, 1000 / TICK);

// --- WebSocket ---
wss.on('connection', ws => {
  const id = `p${nextPid++}`;
  let joined = false;

  ws.on('message', data => {
    try {
      const m = JSON.parse(data);

      if (m.type === 'join') {
        if (joined) return;
        joined = true;
        addPlayer(ws, id, m.name || 'Танкист', m.color || '#4a6b3c');
        ws.send(JSON.stringify({ type: 'welcome', id }));
        // Send rooms list
        const rlist = [...rooms.values()].filter(r => r.state === 'lobby').map(r => ({
          id: r.id, name: r.name, mapIdx: r.mapIdx,
          players: r.teams.red.length + r.teams.blue.length,
        }));
        ws.send(JSON.stringify({ type: 'rooms_list', rooms: rlist }));
        return;
      }

      const player = players.get(id);
      if (!player) return;

      if (m.type === 'list_rooms') {
        const rlist = [...rooms.values()].filter(r => r.state === 'lobby').map(r => ({
          id: r.id, name: r.name, mapIdx: r.mapIdx,
          players: r.teams.red.length + r.teams.blue.length,
          maxPlayers: 4,
        }));
        ws.send(JSON.stringify({ type: 'rooms_list', rooms: rlist }));
        return;
      }

      if (m.type === 'create_room') {
        const room = createRoom(m.name, id, m.mapIdx || 0);
        joinRoom(player, room, m.team || 'red');
        return;
      }

      if (m.type === 'join_room') {
        const room = rooms.get(m.roomId);
        if (!room || room.state !== 'lobby') return;
        if (room.teams.red.length + room.teams.blue.length >= 4) return;
        joinRoom(player, room, m.team);
        return;
      }

      if (m.type === 'leave_room') {
        if (player.roomId) leaveRoom(player, rooms.get(player.roomId));
        return;
      }

      if (m.type === 'select_team') {
        if (!player.roomId) return;
        const room = rooms.get(player.roomId);
        if (!room || room.state !== 'lobby') return;
        joinRoom(player, room, m.team);
        return;
      }

      if (m.type === 'start_game') {
        if (!player.roomId) return;
        const room = rooms.get(player.roomId);
        if (!room || room.state !== 'lobby' || room.hostId !== id) return;
        startGame(room);
        return;
      }

      // Game input
      if (m.type === 'input' && player.roomId) {
        const room = rooms.get(player.roomId);
        if (!room || !room.game) return;
        const gp = room.game.players.get(id);
        if (!gp) return;
        gp.keys = m.keys || { w:0, a:0, s:0, d:0 };
        gp.turretAngle = m.turretAngle || 0;
        gp.shoot = m.shoot ? 1 : 0;
      }

    } catch (_) {}
  });

  ws.on('close', () => {
    remPlayer(id);
  });
});

server.listen(PORT, () => console.log(`Tanks on :${PORT}`));
