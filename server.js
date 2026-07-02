const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 8080;
const TICK_RATE = 20;
const TICK_MS = 1000 / TICK_RATE;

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
  const ext = path.extname(p);
  fs.readFile(p, (err, data) => {
    if (err) { res.writeHead(404); res.end('Not found'); return; }
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
    res.end(data);
  });
});

const wss = new WebSocketServer({ server });

// --- Game state ---
const players = new Map();
const bullets = [];
let nextId = 0;

const COLORS = ['#4a6b3c', '#cc3333', '#3366cc', '#cc8833'];

function createPlayer(ws) {
  const id = `p${nextId++}`;
  const p = {
    id, ws,
    x: (Math.random() - 0.5) * 20,
    z: (Math.random() - 0.5) * 20,
    bodyAngle: 0,
    turretAngle: 0,
    speed: 0,
    hp: 100, maxHp: 100,
    alive: true, spawnTimer: 0,
    color: COLORS[nextId % COLORS.length],
    keys: { w:0, a:0, s:0, d:0 },
    shoot: 0, lastShoot: 0,
  };
  players.set(id, p);
  return p;
}

function removePlayer(id) {
  players.delete(id);
  for (let i = bullets.length - 1; i >= 0; i--)
    if (bullets[i].owner === id) bullets.splice(i, 1);
}

// --- Physics constants ---
const SPEED = 14, ROT = 2.8, ACCEL = 20, BRAKE = 30;
const BULLET_SPEED = 55, SHOOT_COOLDOWN = 0.3;

const OBS = [
  [-30, -30, 6, 6], [25, -20, 4, 4], [-20, 25, 5, 5],
  [30, 30, 7, 7], [0, -45, 3, 3], [-45, 0, 4, 4],
];

function collide(x, z) {
  for (const [ox, oz, hw, hd] of OBS)
    if (Math.abs(x - ox) < hw + 2 && Math.abs(z - oz) < hd + 2) return true;
  for (const p of players.values()) {
    if (p.hp <= 0) continue;
    const dx = x - p.x, dz = z - p.z;
    if (dx * dx + dz * dz < 6.25) return true;
  }
  return false;
}

function update(dt) {
  for (const p of players.values()) {
    if (p.hp <= 0) {
      p.spawnTimer -= dt;
      if (p.spawnTimer <= 0) {
        p.hp = p.maxHp; p.alive = true;
        p.x = (Math.random() - 0.5) * 30;
        p.z = (Math.random() - 0.5) * 30;
        p.speed = 0;
      }
      continue;
    }

    let input = 0;
    if (p.keys.w) input = 1;
    if (p.keys.s) input = -1;

    if (input) {
      p.speed += ACCEL * dt * input;
      if (p.speed > SPEED) p.speed = SPEED;
      if (p.speed < -SPEED * 0.4) p.speed = -SPEED * 0.4;
    } else {
      if (Math.abs(p.speed) < 0.5) p.speed = 0;
      else p.speed -= Math.sign(p.speed) * BRAKE * dt;
    }

    if (p.speed) {
      const fwd = [-Math.sin(p.bodyAngle), -Math.cos(p.bodyAngle)];
      const nx = p.x + fwd[0] * p.speed * dt;
      const nz = p.z + fwd[1] * p.speed * dt;
      if (!collide(nx, nz)) { p.x = nx; p.z = nz; }
    }
    if (p.keys.a) p.bodyAngle += ROT * dt;
    if (p.keys.d) p.bodyAngle -= ROT * dt;

    if (p.hp < p.maxHp) p.hp = Math.min(p.maxHp, p.hp + 3 * dt);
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
    b.life -= dt;
    if (b.life <= 0) { bullets.splice(i, 1); continue; }
    b.x += b.vx * dt;
    b.z += b.vz * dt;

    for (const p of players.values()) {
      if (p.id === b.owner || p.hp <= 0) continue;
      const dx = b.x - p.x, dz = b.z - p.z;
      if (dx * dx + dz * dz < 4) {
        p.hp = Math.max(0, p.hp - 35);
        b.life = -1;
        if (p.hp <= 0) { p.alive = false; p.spawnTimer = 3; }
        break;
      }
    }
  }
}

function getState() {
  return {
    players: [...players.values()].map(p => ({
      id: p.id, color: p.color,
      x: p.x, z: p.z,
      bodyAngle: p.bodyAngle, turretAngle: p.turretAngle,
      speed: p.speed, hp: p.hp, alive: p.alive,
    })),
    bullets: bullets.map(b => ({
      id: b.id, x: b.x, y: b.y, z: b.z,
      vx: b.vx, vz: b.vz, owner: b.owner,
    })),
  };
}

const events = [];
function trackEvents() {
  // We track events by diffing state - for now skip, just send full state
}

setInterval(() => {
  update(1 / TICK_RATE);
  const state = getState();
  const msg = JSON.stringify({ type: 'state', ...state });
  for (const p of players.values())
    if (p.ws.readyState === 1) p.ws.send(msg);
}, TICK_MS);

wss.on('connection', ws => {
  const player = createPlayer(ws);
  console.log(`+ ${player.id}`);
  ws.send(JSON.stringify({ type: 'welcome', id: player.id, color: player.color }));

  ws.on('message', data => {
    try {
      const m = JSON.parse(data);
      if (m.type === 'input') {
        player.keys = m.keys || { w:0, a:0, s:0, d:0 };
        player.turretAngle = m.turretAngle || 0;
        player.shoot = m.shoot ? 1 : 0;
      }
      if (m.type === 'chat') {
        // broadcast chat
        for (const p of players.values())
          if (p.ws.readyState === 1)
            p.ws.send(JSON.stringify({ type: 'chat', id: player.id, msg: m.msg }));
      }
    } catch (_) {}
  });

  ws.on('close', () => {
    console.log(`- ${player.id}`);
    removePlayer(player.id);
  });
});

server.listen(PORT, () => console.log(`Tanks server on :${PORT}`));
