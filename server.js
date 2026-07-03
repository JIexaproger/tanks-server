const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 9090;
const TICK = 20; const DT = 1 / TICK;
const MIME = { '.html':'text/html; charset=utf-8','.js':'application/javascript','.css':'text/css','.png':'image/png','.jpg':'image/jpeg','.svg':'image/svg+xml' };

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

// === MAPS ===
// Competitive maps (team-based), obstacles: [x,z,w,h,d]
const CMAPS = [
  { name:'Классика',w:80,h:80, obstacles:[[0,0,8,4,8],[-18,-18,6,3,6],[18,-18,6,3,6],[-18,18,6,3,6],[18,18,6,3,6],[-26,0,4,2,8],[26,0,4,2,8],[0,-26,8,2,4],[0,26,8,2,4]],
    spawns:{red:[[-32,-5,0],[-32,5,0],[-30,-14,0],[-30,14,0],[-28,-22,0]],blue:[[32,-5,3.1416],[32,5,3.1416],[30,-14,3.1416],[30,14,3.1416],[28,-22,3.1416]]},cap:{x:0,z:0,r:4} },
  { name:'Пустошь',w:100,h:100, obstacles:[[0,0,6,2,6],[-20,0,3,2,12],[20,0,3,2,12]],
    spawns:{red:[[-40,-5,0],[-40,5,0],[-38,-16,0],[-38,16,0],[-35,-26,0]],blue:[[40,-5,3.1416],[40,5,3.1416],[38,-16,3.1416],[38,16,3.1416],[35,-26,3.1416]]},cap:{x:0,z:0,r:5} },
  { name:'Крепость',w:60,h:60, obstacles:[[0,0,10,5,10],[-12,-12,4,3,4],[12,-12,4,3,4],[-12,12,4,3,4],[12,12,4,3,4],[-18,-6,3,2,3],[-18,6,3,2,3],[18,-6,3,2,3],[18,6,3,2,3]],
    spawns:{red:[[-24,-4,0],[-24,4,0],[-22,-12,0],[-22,12,0],[-20,-18,0]],blue:[[24,-4,3.1416],[24,4,3.1416],[22,-12,3.1416],[22,12,3.1416],[20,-18,3.1416]]},cap:{x:0,z:0,r:3} },
];

// FFA maps (lots of obstacles, scattered spawns)
const FMAPS = [
  { name:'Колизей',w:120,h:120, obstacles:[
    [0,0,16,5,16],
    [-30,-30,8,3,8],[30,-30,8,3,8],[-30,30,8,3,8],[30,30,8,3,8],
    [-15,0,3,2,20],[15,0,3,2,20],[0,-15,20,2,3],[0,15,20,2,3],
    [-22,-22,4,2,4],[22,-22,4,2,4],[-22,22,4,2,4],[22,22,4,2,4],
    [-40,-15,4,2,4],[-40,15,4,2,4],[40,-15,4,2,4],[40,15,4,2,4],
    [-15,-40,4,2,4],[15,-40,4,2,4],[-15,40,4,2,4],[15,40,4,2,4],
    [-50,-50,10,3,10],[50,-50,10,3,10],[-50,50,10,3,10],[50,50,10,3,10],
    [-50,0,3,1,6],[50,0,3,1,6],[0,-50,6,1,3],[0,50,6,1,3],
    [-35,-35,3,2,3],[35,-35,3,2,3],[-35,35,3,2,3],[35,35,3,2,3],
    [-8,-8,3,2,3],[8,-8,3,2,3],[-8,8,3,2,3],[8,8,3,2,3],
    [-45,-20,3,2,3],[-45,20,3,2,3],[45,-20,3,2,3],[45,20,3,2,3],
    [-20,-45,3,2,3],[20,-45,3,2,3],[-20,45,3,2,3],[20,45,3,2,3],
  ], spawns:[
    [-45,-45],[-45,45],[45,-45],[45,45],[-30,0],[30,0],[0,-30],[0,30],[-10,-10],[10,10],
    [-50,0],[50,0],[0,-50],[0,50],[-35,35],[35,-35],
  ] },
];

// === CONSTANTS ===
const SPEED = 14; const ROT = 2.8; const ACCEL = 20; const BRAKE = 30;
const BULLET = 55; const CD = 0.3; const SM = 2.2; const SD = 5;
const AMMO_MAX = 6; const AMMO_REGEN = 5; // 1 bullet per 5 sec
const CAPTURE_RATE = 3; const CAPTURE_MAX = 100;

// === ROOMS ===
const rooms = new Map(); let nextR = 0;
const players = new Map(); let nextP = 0;

function addPlayer(ws, id, name, color) {
  const p = { id, ws, name, color, roomId: null };
  players.set(id, p); return p;
}
function remPlayer(id) {
  const p = players.get(id);
  if (p && p.roomId) { const r = rooms.get(p.roomId); if (r) { if (r.game) r.game.players.delete(id); leaveRoom(p, r); } }
  players.delete(id);
}

function joinRoom(p, room, team) {
  if (p.roomId) leaveRoom(p, rooms.get(p.roomId));
  if (room.mode === 'competitive') {
    room.teams.red = room.teams.red.filter(x => x !== p.id);
    room.teams.blue = room.teams.blue.filter(x => x !== p.id);
    const rc = room.teams.red.length, bc = room.teams.blue.length;
    if (!team || (team==='red'&&rc>bc) || (team==='blue'&&bc>rc)) team = rc <= bc ? 'red' : 'blue';
    room.teams[team].push(p.id);
  } else {
    room.ffaPlayers = (room.ffaPlayers||[]).filter(x => x !== p.id);
    room.ffaPlayers.push(p.id);
  }
  p.roomId = room.id;
  bcRoom(room);
}
function leaveRoom(p, room) {
  if (!room) return;
  if (room.mode === 'competitive') {
    room.teams.red = room.teams.red.filter(x => x !== p.id);
    room.teams.blue = room.teams.blue.filter(x => x !== p.id);
  } else {
    room.ffaPlayers = (room.ffaPlayers||[]).filter(x => x !== p.id);
  }
  p.roomId = null;
  bcRoom(room);
  if (room.mode === 'competitive' && room.teams.red.length+room.teams.blue.length === 0) rooms.delete(room.id);
  if (room.mode === 'infinite' && (room.ffaPlayers||[]).length === 0) rooms.delete(room.id);
}
function bcRoom(room) {
  const pids = room.mode === 'competitive' ? [...room.teams.red, ...room.teams.blue] : (room.ffaPlayers||[]);
  const data = JSON.stringify({ type:'room_update', roomId:room.id, roomName:room.name, hostId:room.hostId, mode:room.mode,
    mapIdx:room.mapIdx, state:room.state,
    teams: room.mode === 'competitive' ? {
      red: room.teams.red.map(id=>({id,name:(players.get(id)||{}).name||'?'})),
      blue: room.teams.blue.map(id=>({id,name:(players.get(id)||{}).name||'?'})),
    } : null,
    ffaPlayers: room.mode === 'infinite' ? (room.ffaPlayers||[]).map(id=>({id,name:(players.get(id)||{}).name||'?'})) : null,
    maxPlayers: room.maxPlayers, timeRemaining: room.timeRemaining,
  });
  for (const pid of pids) { const p = players.get(pid); if(p&&p.ws.readyState===1) p.ws.send(data); }
}

// === GAME LOGIC ===
function startGame(room) {
  if (room.mode === 'competitive') startCompetitive(room);
  else startInfinite(room);
}

function startCompetitive(room) {
  const map = CMAPS[room.mapIdx] || CMAPS[0];
  const redPs = room.teams.red.map(id=>players.get(id)).filter(Boolean);
  const bluePs = room.teams.blue.map(id=>players.get(id)).filter(Boolean);
  if (!redPs.length || !bluePs.length) return;

  const gs = room.game = { mode:'competitive', players:new Map(), bullets:[], state:'playing',
    shields:[], speedBoosts:[], ammoMods:[],
    capProgress:{red:0,blue:0}, capContested:false };

  // Pickups
  [[22,0],[-22,0],[0,22],[0,-22]].forEach(([x,z]) => gs.shields.push({x,z,active:true,timer:0}));
  [[30,0],[-30,0],[0,30],[0,-30]].forEach(([x,z]) => gs.speedBoosts.push({x,z,active:true,timer:0}));
  [[18,18],[-18,-18],[18,-18],[-18,18]].forEach(([x,z]) => gs.ammoMods.push({x,z,active:true,timer:0}));

  const addP = (plist, team, spawns) => {
    plist.forEach((p, i) => {
      const sp = spawns[i % spawns.length];
      gs.players.set(p.id, { id: p.id, team, x:sp[0], z:sp[1], bodyAngle:sp[2], turretAngle:0,
        speed:0, hp:100, alive:true, spawnTimer:0, shield:false, speedBoost:false, speedTimer:0,
        ammo:AMMO_MAX, ammoTimer:0, kills:0, deaths:0,
        keys:{w:0,a:0,s:0,d:0}, shoot:0, lastShoot:0 });
    });
  };
  addP(redPs, 'red', map.spawns.red);
  addP(bluePs, 'blue', map.spawns.blue);

  room.state = 'playing';
  const md = { idx:room.mapIdx, name:map.name, w:map.w, h:map.h, obstacles:map.obstacles, spawns:map.spawns, cap:map.cap, mode:'competitive' };
  for (const pid of [...room.teams.red, ...room.teams.blue]) {
    const p = players.get(pid);
    if(p&&p.ws.readyState===1) p.ws.send(JSON.stringify({ type:'game_start', map:md, teams:{red:room.teams.red,blue:room.teams.blue} }));
  }
}

function startInfinite(room) {
  const map = FMAPS[room.mapIdx] || FMAPS[0];
  const fps = (room.ffaPlayers||[]).map(id=>players.get(id)).filter(Boolean);
  if (!fps.length) return;

  const gs = room.game = { mode:'infinite', players:new Map(), bullets:[], state:'playing',
    shields:[], speedBoosts:[],
    timeLeft:180, leaderboard:[], };

  [[25,0],[-25,0],[0,25],[0,-25]].forEach(([x,z]) => gs.shields.push({x,z,active:true,timer:0}));
  [[35,0],[-35,0],[0,35],[0,-35]].forEach(([x,z]) => gs.speedBoosts.push({x,z,active:true,timer:0}));

  fps.forEach((p, i) => {
    const sp = map.spawns[i % map.spawns.length] || [0,0];
    gs.players.set(p.id, { id:p.id, team:'ffa', x:sp[0], z:sp[1], bodyAngle:Math.random()*6.28, turretAngle:0,
      speed:0, hp:100, alive:true, spawnTimer:0, shield:false, speedBoost:false, speedTimer:0,
      kills:0, deaths:0, keys:{w:0,a:0,s:0,d:0}, shoot:0, lastShoot:0 });
  });

  room.state = 'playing';
  const md = { idx:room.mapIdx, name:map.name, w:map.w, h:map.h, obstacles:map.obstacles, spawns:map.spawns, mode:'infinite' };
  for (const pid of (room.ffaPlayers||[])) {
    const p = players.get(pid);
    if(p&&p.ws.readyState===1) p.ws.send(JSON.stringify({ type:'game_start', map:md }));
  }
}

// Collision
function collideP(x, z, exceptId, obstacles, playersMap) {
  for (const o of obstacles) { const [ox,oz,w,,d] = o; const hw=w/2+2,hd=d/2+2; if(Math.abs(x-ox)<hw&&Math.abs(z-oz)<hd)return true; }
  for (const gp of playersMap.values()) {
    if (gp.id===exceptId||gp.hp<=0) continue;
    if ((x-gp.x)**2+(z-gp.z)**2<6.25) return true;
  }
  return false;
}

// Pickup respawn
function tickPickups(arr, dt, t) {
  for (const s of arr) { if (!s.active) { s.timer-=dt; if(s.timer<=0)s.active=true; } }
}

function tickPlayer(gp, dt, map, obsColl, pickups, isCompetitive) {
  if (gp.hp <= 0) {
    gp.spawnTimer -= dt;
    if (gp.spawnTimer <= 0) {
      gp.hp = 100; gp.alive = true; gp.shield = false; gp.speedBoost = false; gp.speedTimer = 0;
      let spawns;
      if (isCompetitive) {
        const m = CMAPS[map.idx]||CMAPS[0];
        spawns = gp.team === 'red' ? m.spawns.red : m.spawns.blue;
      } else {
        const m = FMAPS[map.idx]||FMAPS[0];
        spawns = m.spawns;
      }
      const idx = Math.floor(Math.random() * spawns.length);
      gp.x = spawns[idx][0]; gp.z = spawns[idx][1]; gp.bodyAngle = isCompetitive ? spawns[idx][2] : Math.random()*6.28;
      gp.speed = 0;
    }
    return;
  }

  if (gp.speedBoost) { gp.speedTimer -= dt; if (gp.speedTimer <= 0) gp.speedBoost = false; }

  if (isCompetitive) {
    gp.ammoTimer += dt;
    while (gp.ammoTimer >= AMMO_REGEN && gp.ammo < AMMO_MAX) { gp.ammo++; gp.ammoTimer -= AMMO_REGEN; }
  }

  // Pickups
  if (!gp.shield && pickups.shields) {
    for (const s of pickups.shields) {
      if (!s.active) continue;
      if ((gp.x-s.x)**2+(gp.z-s.z)**2<3) { gp.shield=true; s.active=false; s.timer=20; }
    }
  }
  if (!gp.speedBoost && pickups.speedBoosts) {
    for (const s of pickups.speedBoosts) {
      if (!s.active) continue;
      if ((gp.x-s.x)**2+(gp.z-s.z)**2<3) { gp.speedBoost=true; gp.speedTimer=SD; s.active=false; s.timer=18; }
    }
  }
  if (isCompetitive && pickups.ammoMods && gp.ammo < AMMO_MAX) {
    for (const s of pickups.ammoMods) {
      if (!s.active) continue;
      if ((gp.x-s.x)**2+(gp.z-s.z)**2<3) { gp.ammo=AMMO_MAX; s.active=false; s.timer=15; }
    }
  }

  // Movement
  let input = 0;
  if (gp.keys.w) input = 1;
  if (gp.keys.s) input = -1;
  const ms = gp.speedBoost ? SPEED*SM : SPEED;
  if (input) { gp.speed+=ACCEL*dt*input; if(gp.speed>ms)gp.speed=ms; if(gp.speed<-ms*0.4)gp.speed=-ms*0.4; }
  else { if(Math.abs(gp.speed)<0.5)gp.speed=0; else gp.speed-=Math.sign(gp.speed)*BRAKE*dt; }
  if (gp.speed) {
    const fwd = [-Math.sin(gp.bodyAngle),-Math.cos(gp.bodyAngle)];
    const nx=gp.x+fwd[0]*gp.speed*dt, nz=gp.z+fwd[1]*gp.speed*dt;
    if (!collideP(nx,nz,gp.id,obsColl,pickups.players)) { gp.x=nx; gp.z=nz; }
  }
  if (gp.keys.a) gp.bodyAngle+=ROT*dt;
  if (gp.keys.d) gp.bodyAngle-=ROT*dt;
  if (gp.hp<100) gp.hp=Math.min(100,gp.hp+3*dt);
}

function tickCompetitive(room, dt) {
  const gs = room.game; if (!gs || gs.state !== 'playing') return;
  const map = CMAPS[room.mapIdx] || CMAPS[0];
  const obsColl = map.obstacles.map(o=>[o[0],o[1],o[2]/2+2,o[3]/2+2]);

  tickPickups(gs.shields, dt, 20); tickPickups(gs.speedBoosts, dt, 18); tickPickups(gs.ammoMods, dt, 15);

  for (const gp of gs.players.values()) tickPlayer(gp, dt, {idx:room.mapIdx}, obsColl, gs, true);

  // Shooting
  for (const gp of gs.players.values()) {
    if (gp.hp<=0) continue;
    if (gp.shoot && Date.now()-gp.lastShoot>CD*1000 && gp.ammo>0) {
      gp.lastShoot=Date.now(); gp.ammo--;
      const a=gp.bodyAngle+gp.turretAngle,dir=[-Math.sin(a),-Math.cos(a)];
      gs.bullets.push({id:`b${Date.now()}_${Math.random().toString(36).slice(2,6)}`,owner:gp.id,life:3,
        x:gp.x+dir[0]*2,y:1.1,z:gp.z+dir[1]*2,vx:dir[0]*BULLET,vz:dir[1]*BULLET});
    }
    gp.shoot=0;
  }

  // Bullets
  for (let i=gs.bullets.length-1;i>=0;i--) {
    const b=gs.bullets[i]; b.life-=dt;
    if (b.life<=0) { gs.bullets.splice(i,1); continue; }
    b.x+=b.vx*dt; b.z+=b.vz*dt;
    for (const gp of gs.players.values()) {
      if (gp.id===b.owner||gp.hp<=0) continue;
      if ((b.x-gp.x)**2+(b.z-gp.z)**2<4) {
        b.life=-1;
        if (gp.shield) gp.shield=false;
        else { gp.hp=Math.max(0,gp.hp-35); if(gp.hp<=0){gp.alive=false;gp.spawnTimer=3;gp.deaths++;const k=players.get(b.owner);if(k){const ko=gs.players.get(b.owner);if(ko)ko.kills++;}} }
        break;
      }
    }
  }

  // Capture
  const cp=map.cap;
  let ri=0,bi=0;
  for (const gp of gs.players.values()) {
    if (gp.hp<=0) continue;
    if ((gp.x-cp.x)**2+(gp.z-cp.z)**2<cp.r*cp.r) { if(gp.team==='red')ri++;else bi++; }
  }
  gs.capContested=ri>0&&bi>0;
  if (ri>0&&bi===0) gs.capProgress.red=Math.min(CAPTURE_MAX,gs.capProgress.red+CAPTURE_RATE*ri*dt);
  if (bi>0&&ri===0) gs.capProgress.blue=Math.min(CAPTURE_MAX,gs.capProgress.blue+CAPTURE_RATE*bi*dt);
  if (gs.capProgress.red>=CAPTURE_MAX) endGame(room,'red');
  if (gs.capProgress.blue>=CAPTURE_MAX) endGame(room,'blue');
}

function tickInfinite(room, dt) {
  const gs = room.game; if (!gs || gs.state !== 'playing') return;
  const map = FMAPS[room.mapIdx] || FMAPS[0];
  const obsColl = map.obstacles.map(o=>[o[0],o[1],o[2]/2+2,o[3]/2+2]);

  gs.timeLeft -= dt;
  if (gs.timeLeft <= 0) { endGame(room, null); return; }

  tickPickups(gs.shields, dt, 15); tickPickups(gs.speedBoosts, dt, 15);

  for (const gp of gs.players.values()) tickPlayer(gp, dt, {idx:room.mapIdx}, obsColl, gs, false);

  // Shooting (no ammo limit)
  for (const gp of gs.players.values()) {
    if (gp.hp<=0) continue;
    if (gp.shoot && Date.now()-gp.lastShoot>CD*1000) {
      gp.lastShoot=Date.now();
      const a=gp.bodyAngle+gp.turretAngle,dir=[-Math.sin(a),-Math.cos(a)];
      gs.bullets.push({id:`b${Date.now()}_${Math.random().toString(36).slice(2,6)}`,owner:gp.id,life:3,
        x:gp.x+dir[0]*2,y:1.1,z:gp.z+dir[1]*2,vx:dir[0]*BULLET,vz:dir[1]*BULLET});
    }
    gp.shoot=0;
  }

  // Bullets
  for (let i=gs.bullets.length-1;i>=0;i--) {
    const b=gs.bullets[i]; b.life-=dt;
    if (b.life<=0) { gs.bullets.splice(i,1); continue; }
    b.x+=b.vx*dt; b.z+=b.vz*dt;
    for (const gp of gs.players.values()) {
      if (gp.id===b.owner||gp.hp<=0) continue;
      if ((b.x-gp.x)**2+(b.z-gp.z)**2<4) {
        b.life=-1;
        if (gp.shield) gp.shield=false;
        else { gp.hp=Math.max(0,gp.hp-35); if(gp.hp<=0){gp.alive=false;gp.spawnTimer=1;gp.deaths++;const ko=gs.players.get(b.owner);if(ko)ko.kills++;} }
        break;
      }
    }
  }
}

function endGame(room, winner) {
  room.state='finished';
  const gs=room.game; if (!gs) return;
  const pids = room.mode==='competitive' ? [...room.teams.red,...room.teams.blue] : (room.ffaPlayers||[]);

  for (const pid of pids) {
    const p=players.get(pid);
    if (p&&p.ws.readyState===1) {
      if (room.mode==='infinite') {
        const lb = [...gs.players.values()].sort((a,b)=>b.kills-a.kills||a.deaths-b.deaths).map(gp=>({id:gp.id,name:(players.get(gp.id)||{}).name||'?',kills:gp.kills,deaths:gp.deaths}));
        p.ws.send(JSON.stringify({ type:'game_over', winner:null, leaderboard:lb }));
      } else {
        p.ws.send(JSON.stringify({ type:'game_over', winner }));
      }
    }
  }

  setTimeout(() => {
    if (room.game) room.game=null;
    room.state='lobby';
    // Reset player stats
    for (const pid of pids) {
      const gp = room.game?.players?.get(pid);
    }
    bcRoom(room);
  }, room.mode==='infinite'?10000:5000);
}

// === MAIN LOOP ===
setInterval(() => {
  for (const room of rooms.values()) {
    if (room.state!=='playing'||!room.game) continue;

    if (room.mode==='competitive') tickCompetitive(room, DT);
    else tickInfinite(room, DT);

    const gs=room.game; if (!gs) continue;
    let map;
    if (room.mode==='competitive') map=CMAPS[room.mapIdx]||CMAPS[0];
    else map=FMAPS[room.mapIdx]||FMAPS[0];

    const state = {
      type:'game_state', mode:gs.mode, state:'playing',
      players: [...gs.players.values()].map(gp => ({
        id:gp.id, team:gp.team,
        name:(players.get(gp.id)||{}).name||'?',
        x:gp.x,z:gp.z, bodyAngle:gp.bodyAngle, turretAngle:gp.turretAngle,
        speed:gp.speed, hp:gp.hp, alive:gp.alive,
        shield:gp.shield, speedBoost:gp.speedBoost,
        ammo: gp.ammo,
        kills:gp.kills, deaths:gp.deaths,
      })),
      bullets: gs.bullets.map(b=>({id:b.id,x:b.x,y:b.y,z:b.z,vx:b.vx,vz:b.vz})),
      shields: gs.shields.map(s=>({x:s.x,z:s.z,active:s.active})),
      speedBoosts: gs.speedBoosts.map(s=>({x:s.x,z:s.z,active:s.active})),
    };
    if (room.mode==='competitive') {
      state.capProgress={red:Math.round(gs.capProgress.red),blue:Math.round(gs.capProgress.blue)};
      state.capContested=gs.capContested;
      state.capRadius=map.cap.r;
      state.ammoMods = gs.ammoMods.map(s=>({x:s.x,z:s.z,active:s.active}));
      state.maxPlayers = room.maxPlayers;
    } else {
      state.timeLeft = Math.ceil(gs.timeLeft);
      state.maxPlayers = room.maxPlayers;
    }

    const msg = JSON.stringify(state);
    const pids = room.mode==='competitive'?[...room.teams.red,...room.teams.blue]:(room.ffaPlayers||[]);
    for (const pid of pids) {
      const p=players.get(pid);
      if (p&&p.ws.readyState===1) p.ws.send(msg);
    }
  }
}, 1000/TICK);

// === WS ===
wss.on('connection', ws => {
  const id = `p${nextP++}`;
  let joined = false;

  ws.on('message', data => {
    try {
      const m = JSON.parse(data);

      if (m.type==='join') {
        if (joined) return; joined = true;
        addPlayer(ws, id, m.name||'Танкист', m.color||'#4a6b3c');
        ws.send(JSON.stringify({ type:'welcome', id }));
        const rlist = [...rooms.values()].filter(r=>r.state==='lobby').map(r=>({
          id:r.id, name:r.name, mode:r.mode, mapIdx:r.mapIdx,
          players: (r.mode==='competitive'?r.teams.red.length+r.teams.blue.length:(r.ffaPlayers||[]).length),
          maxPlayers: r.maxPlayers,
        }));
        ws.send(JSON.stringify({ type:'rooms_list', rooms:rlist }));
        return;
      }

      const p = players.get(id);
      if (!p) return;

      if (m.type==='list_rooms') {
        const rlist = [...rooms.values()].filter(r=>r.state==='lobby').map(r=>({
          id:r.id, name:r.name, mode:r.mode, mapIdx:r.mapIdx,
          players: r.mode==='competitive'?r.teams.red.length+r.teams.blue.length:(r.ffaPlayers||[]).length,
          maxPlayers: r.maxPlayers,
        }));
        ws.send(JSON.stringify({ type:'rooms_list', rooms:rlist }));
        return;
      }

      if (m.type==='create_room') {
        const mode = m.mode || 'competitive';
        const maxP = m.maxPlayers || 4;
        const room = { id:`r${nextR++}`, name:m.name||'Комната', hostId:id, mode, mapIdx:m.mapIdx||0, state:'lobby',
          teams: mode==='competitive'?{red:[],blue:[]}:null,
          ffaPlayers: mode==='infinite'?[]:null,
          maxPlayers: maxP, game:null, timeRemaining: null,
        };
        rooms.set(room.id, room);
        joinRoom(p, room, m.team);
        return;
      }

      if (m.type==='join_room') {
        const r = rooms.get(m.roomId);
        if (!r||r.state!=='lobby') return;
        const cnt = r.mode==='competitive'?r.teams.red.length+r.teams.blue.length:(r.ffaPlayers||[]).length;
        if (cnt >= r.maxPlayers) return;
        joinRoom(p, r, m.team);
        return;
      }

      if (m.type==='leave_room') { if(p.roomId) leaveRoom(p, rooms.get(p.roomId)); return; }
      if (m.type==='select_team') {
        if (!p.roomId) return;
        const r = rooms.get(p.roomId);
        if (!r||r.state!=='lobby'||r.mode!=='competitive') return;
        joinRoom(p, r, m.team);
        return;
      }
      if (m.type==='start_game') {
        if (!p.roomId) return;
        const r = rooms.get(p.roomId);
        if (!r||r.state!=='lobby'||r.hostId!==id) return;
        startGame(r);
        return;
      }

      if (m.type==='chat' && p.roomId) {
        const r = rooms.get(p.roomId);
        if (!r) return;
        const msg = JSON.stringify({type:'chat', from:p.name, text:(m.text||'').slice(0,100), color:p.color});
        const pids = r.mode==='competitive'?[...r.teams.red,...r.teams.blue]:(r.ffaPlayers||[]);
        for (const pid of pids) { const pp = players.get(pid); if(pp&&pp.ws.readyState===1) pp.ws.send(msg); }
        return;
      }

      if (m.type==='input' && p.roomId) {
        const r = rooms.get(p.roomId);
        if (!r||!r.game) return;
        const gp = r.game.players.get(id);
        if (!gp) return;
        gp.keys=m.keys||{w:0,a:0,s:0,d:0};
        gp.turretAngle=m.turretAngle||0;
        gp.shoot=m.shoot?1:0;
      }
    } catch(_) {}
  });

  ws.on('close', () => remPlayer(id));
});

server.listen(PORT, () => console.log(`Tanks on :${PORT}`));
