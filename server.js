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

// --- Constants ---
const BASE_SPEED = 14, ROT = 2.8, ACCEL = 20, BRAKE = 30;
const BULLET_SPEED = 55, SHOOT_COOLDOWN = 0.3;
const SPEED_MULT = 2.2;
const SPEED_DURATION = 5;
const SHIELD_RESPAWN = 20;
const SPEED_RESPAWN = 18;

// --- Obstacles [x, z, w, h, d, color] ---
const OBS = [
  // Central
  [0, 0, 10, 4, 10, 0x8a7a6a],
  // Inner ring
  [-16, -16, 6, 3, 6, 0x7a6a5a],
  [16, -16, 6, 3, 6, 0x7a6a5a],
  [-16, 16, 6, 3, 6, 0x7a6a5a],
  [16, 16, 6, 3, 6, 0x7a6a5a],
  // Middle walls
  [-25, 0, 4, 2, 8, 0x6a5a4a],
  [25, 0, 4, 2, 8, 0x6a5a4a],
  [0, -25, 8, 2, 4, 0x6a5a4a],
  [0, 25, 8, 2, 4, 0x6a5a4a],
  // Diagonal covers
  [-20, -20, 3, 2, 7, 0x5a4a3a],
  [20, 20, 3, 2, 7, 0x5a4a3a],
  [-20, 20, 7, 2, 3, 0x5a4a3a],
  [20, -20, 7, 2, 3, 0x5a4a3a],
  // Far corners
  [-45, -45, 12, 5, 12, 0x7a6a5a],
  [45, -45, 12, 5, 12, 0x7a6a5a],
  [-45, 45, 12, 5, 12, 0x7a6a5a],
  [45, 45, 12, 5, 12, 0x7a6a5a],
  // Far axis walls
  [-50, 0, 3, 2, 14, 0x6a5a4a],
  [50, 0, 3, 2, 14, 0x6a5a4a],
  [0, -50, 14, 2, 3, 0x6a5a4a],
  [0, 50, 14, 2, 3, 0x6a5a4a],
  // Extra scattered
  [-35, -20, 5, 3, 5, 0x5a4a3a],
  [35, -20, 5, 3, 5, 0x5a4a3a],
  [-35, 20, 5, 3, 5, 0x5a4a3a],
  [35, 20, 5, 3, 5, 0x5a4a3a],
];

const OBS_COLLIDE = OBS.map(([x, z, w, , d]) => [x, z, w / 2 + 2, d / 2 + 2]);

// --- Pickups ---
const shields = [
  { x: 30, z: 0, active: true, timer: 0 },
  { x: -30, z: 0, active: true, timer: 0 },
  { x: 0, z: 30, active: true, timer: 0 },
  { x: 0, z: -30, active: true, timer: 0 },
];

const speedBoosts = [
  { x: 38, z: 0, active: true, timer: 0 },
  { x: -38, z: 0, active: true, timer: 0 },
  { x: 0, z: 38, active: true, timer: 0 },
  { x: 0, z: -38, active: true, timer: 0 },
];

// --- Game state ---
const players = new Map();
const bullets = [];
let nextId = 0;

function createPlayer(ws) {
  const id = `p${nextId++}`;
  const p = {
    id, ws,
    name: 'Танкист', color: '#4a6b3c',
    x: 0, z: 0,
    bodyAngle: 0, turretAngle: 0, speed: 0,
    hp: 100, maxHp: 100,
    alive: true, spawnTimer: 0,
    shield: false,
    speedBoost: false, speedTimer: 0,
    keys: { w: 0, a: 0, s: 0, d: 0 },
    shoot: 0, lastShoot: 0,
  };
  const sp = spawnPosition();
  p.x = sp.x; p.z = sp.z;
  players.set(id, p);
  return p;
}

function spawnPosition() {
  for (let i = 0; i < 30; i++) {
    const x = (Math.random() - 0.5) * 50;
    const z = (Math.random() - 0.5) * 50;
    if (!collide(x, z, null)) return { x, z };
  }
  return { x: 0, z: 0 };
}

function removePlayer(id) {
  players.delete(id);
  for (let i = bullets.length - 1; i >= 0; i--)
    if (bullets[i].owner === id) bullets.splice(i, 1);
}

function collide(x, z, exceptId) {
  for (const [ox, oz, hw, hd] of OBS_COLLIDE)
    if (Math.abs(x - ox) < hw && Math.abs(z - oz) < hd) return true;
  for (const p of players.values()) {
    if (p.id === exceptId || p.hp <= 0) continue;
    const dx = x - p.x, dz = z - p.z;
    if (dx * dx + dz * dz < 6.25) return true;
  }
  return false;
}

function update() {
  // Respawn pickups
  for (const s of shields) {
    if (!s.active) { s.timer -= DT; if (s.timer <= 0) s.active = true; }
  }
  for (const s of speedBoosts) {
    if (!s.active) { s.timer -= DT; if (s.timer <= 0) s.active = true; }
  }

  for (const p of players.values()) {
    if (p.hp <= 0) {
      p.spawnTimer -= DT;
      if (p.spawnTimer <= 0) {
        p.hp = p.maxHp; p.alive = true;
        p.shield = false; p.speedBoost = false; p.speedTimer = 0;
        const sp = spawnPosition();
        p.x = sp.x; p.z = sp.z; p.speed = 0;
      }
      continue;
    }

    // Speed boost timer
    if (p.speedBoost) {
      p.speedTimer -= DT;
      if (p.speedTimer <= 0) p.speedBoost = false;
    }

    // Pickups
    if (!p.shield) {
      for (const s of shields) {
        if (!s.active) continue;
        const dx = p.x - s.x, dz = p.z - s.z;
        if (dx * dx + dz * dz < 3) { p.shield = true; s.active = false; s.timer = SHIELD_RESPAWN; }
      }
    }
    if (!p.speedBoost) {
      for (const s of speedBoosts) {
        if (!s.active) continue;
        const dx = p.x - s.x, dz = p.z - s.z;
        if (dx * dx + dz * dz < 3) { p.speedBoost = true; p.speedTimer = SPEED_DURATION; s.active = false; s.timer = SPEED_RESPAWN; }
      }
    }

    // Movement
    let input = 0;
    if (p.keys.w) input = 1;
    if (p.keys.s) input = -1;

    const maxSpeed = p.speedBoost ? BASE_SPEED * SPEED_MULT : BASE_SPEED;

    if (input) {
      p.speed += ACCEL * DT * input;
      if (p.speed > maxSpeed) p.speed = maxSpeed;
      if (p.speed < -maxSpeed * 0.4) p.speed = -maxSpeed * 0.4;
    } else {
      if (Math.abs(p.speed) < 0.5) p.speed = 0;
      else p.speed -= Math.sign(p.speed) * BRAKE * DT;
    }

    if (p.speed) {
      const fwd = [-Math.sin(p.bodyAngle), -Math.cos(p.bodyAngle)];
      const nx = p.x + fwd[0] * p.speed * DT;
      const nz = p.z + fwd[1] * p.speed * DT;
      if (!collide(nx, nz, p.id)) { p.x = nx; p.z = nz; }
    }
    if (p.keys.a) p.bodyAngle += ROT * DT;
    if (p.keys.d) p.bodyAngle -= ROT * DT;

    if (p.hp < p.maxHp) p.hp = Math.min(p.maxHp, p.hp + 3 * DT);
  }

  // Shooting
  for (const p of players.values()) {
    if (p.hp <= 0) continue;
    if (p.shoot && Date.now() - p.lastShoot > SHOOT_COOLDOWN * 1000) {
      p.lastShoot = Date.now();
      const a = p.bodyAngle + p.turretAngle;
      const dir = [-Math.sin(a), -Math.cos(a)];
      const n = `b${Date.now()}_${Math.random().toString(36).slice(2,6)}`;
      bullets.push({
        id: n, owner: p.id, life: 3,
        x: p.x + dir[0] * 2, y: 1.1, z: p.z + dir[1] * 2,
        vx: dir[0] * BULLET_SPEED, vz: dir[1] * BULLET_SPEED,
      });
    }
    p.shoot = 0;
  }

  // Bullets
  for (let i = bullets.length - 1; i >= 0; i--) {
    const b = bullets[i];
    b.life -= DT;
    if (b.life <= 0) { bullets.splice(i, 1); continue; }
    b.x += b.vx * DT;
    b.z += b.vz * DT;

    for (const p of players.values()) {
      if (p.id === b.owner || p.hp <= 0) continue;
      const dx = b.x - p.x, dz = b.z - p.z;
      if (dx * dx + dz * dz < 4) {
        b.life = -1;
        if (p.shield) { p.shield = false; }
        else { p.hp = Math.max(0, p.hp - 35); if (p.hp <= 0) { p.alive = false; p.spawnTimer = 3; } }
        break;
      }
    }
  }
}

function getState() {
  return {
    players: [...players.values()].map(p => ({
      id: p.id, name: p.name, color: p.color,
      x: p.x, z: p.z,
      bodyAngle: p.bodyAngle, turretAngle: p.turretAngle,
      speed: p.speed, hp: p.hp, alive: p.alive,
      shield: p.shield, speedBoost: p.speedBoost,
    })),
    bullets: bullets.map(b => ({
      id: b.id, x: b.x, y: b.y, z: b.z,
      vx: b.vx, vz: b.vz, owner: b.owner,
    })),
    shields: shields.map(s => ({ x: s.x, z: s.z, active: s.active })),
    speedBoosts: speedBoosts.map(s => ({ x: s.x, z: s.z, active: s.active })),
  };
}

setInterval(() => {
  update();
  const state = getState();
  const msg = JSON.stringify({ type: 'state', ...state });
  for (const p of players.values())
    if (p.ws.readyState === 1) p.ws.send(msg);
}, 1000 / TICK);

wss.on('connection', ws => {
  const player = createPlayer(ws);
  ws.send(JSON.stringify({ type: 'welcome', id: player.id }));

  ws.on('message', data => {
    try {
      const m = JSON.parse(data);
      if (m.type === 'join') {
        player.name = m.name || 'Танкист';
        if (m.color) player.color = m.color;
        return;
      }
      if (m.type === 'input') {
        player.keys = m.keys || { w: 0, a: 0, s: 0, d: 0 };
        player.turretAngle = m.turretAngle || 0;
        player.shoot = m.shoot ? 1 : 0;
      }
    } catch (_) {}
  });

  ws.on('close', () => {
    console.log(`- ${player.id} (${player.name})`);
    removePlayer(player.id);
  });
});

server.listen(PORT, () => console.log(`Tanks on :${PORT}`));
