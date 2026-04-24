const express = require('express');
const http = require('http');
const path = require('path');
const os = require('os');
const { Server } = require('socket.io');

const PORT = parseInt(process.env.PORT, 10) || 5000;
const HOST = '0.0.0.0';

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*' } });

app.use((req, res, next) => {
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.set('Pragma', 'no-cache');
  res.set('Expires', '0');
  next();
});
app.use(express.static(path.join(__dirname, 'public'), { etag: false, lastModified: false, maxAge: 0 }));

// ---------- Map (must match client geometry) ----------
const MAP_HALF = 150; // 300x300
const MAP = { half: MAP_HALF };

// Static obstacle AABBs for hit detection / movement validation reference
// Boxes: { min:[x,y,z], max:[x,y,z], type:'wall'|'tree'|'crate'|'roof'|'car' }
const OBSTACLES = [];
function addBox(cx, cy, cz, sx, sy, sz, type='wall'){
  OBSTACLES.push({
    min:[cx-sx/2, cy-sy/2, cz-sz/2],
    max:[cx+sx/2, cy+sy/2, cz+sz/2],
    type
  });
}

// Houses: 6 houses with walls + roof. We expose geometry so client mirrors.
const HOUSES = [];
function makeHouse(cx, cz, w, d, h, doorSide='+x'){
  const wallT = 0.4;
  const roofY = h;
  // Floor reference (no collider for floor at y=0; ground is solid)
  // 4 walls split around door/window holes
  const walls = [];
  // Front (-z) and back (+z) walls
  for (const side of [-1, 1]){
    const z0 = cz + side * (d/2);
    // wall split into two halves around door (door = 2 wide gap centered) — only on doorSide
    const isDoor = (doorSide==='+z' && side===1) || (doorSide==='-z' && side===-1);
    if (isDoor){
      // left half
      walls.push({cx: cx - (w/4 + 1/2), cy: h/2, cz: z0, sx: w/2 - 1, sy: h, sz: wallT});
      walls.push({cx: cx + (w/4 + 1/2), cy: h/2, cz: z0, sx: w/2 - 1, sy: h, sz: wallT});
    } else {
      // window: split into bottom + top + sides (window hole 2x1.2 centered at h*0.55)
      const winW = 2.4, winH = 1.4, winY = h*0.55;
      // left
      walls.push({cx: cx - (w/4 + winW/4), cy: h/2, cz: z0, sx: w/2 - winW/2, sy: h, sz: wallT});
      // right
      walls.push({cx: cx + (w/4 + winW/4), cy: h/2, cz: z0, sx: w/2 - winW/2, sy: h, sz: wallT});
      // top of window
      walls.push({cx, cy: winY + winH/2 + (h-(winY+winH/2))/2, cz: z0, sx: winW, sy: h-(winY+winH/2), sz: wallT});
      // bottom of window
      walls.push({cx, cy: (winY-winH/2)/2, cz: z0, sx: winW, sy: winY-winH/2, sz: wallT});
    }
  }
  // Left (-x) and right (+x) walls
  for (const side of [-1, 1]){
    const x0 = cx + side * (w/2);
    const isDoor = (doorSide==='+x' && side===1) || (doorSide==='-x' && side===-1);
    if (isDoor){
      walls.push({cx: x0, cy: h/2, cz: cz - (d/4 + 1/2), sx: wallT, sy: h, sz: d/2 - 1});
      walls.push({cx: x0, cy: h/2, cz: cz + (d/4 + 1/2), sx: wallT, sy: h, sz: d/2 - 1});
    } else {
      const winW = 2.4, winH = 1.4, winY = h*0.55;
      walls.push({cx: x0, cy: h/2, cz: cz - (d/4 + winW/4), sx: wallT, sy: h, sz: d/2 - winW/2});
      walls.push({cx: x0, cy: h/2, cz: cz + (d/4 + winW/4), sx: wallT, sy: h, sz: d/2 - winW/2});
      walls.push({cx: x0, cy: winY + winH/2 + (h-(winY+winH/2))/2, cz, sx: wallT, sy: h-(winY+winH/2), sz: winW});
      walls.push({cx: x0, cy: (winY-winH/2)/2, cz, sx: wallT, sy: winY-winH/2, sz: winW});
    }
  }
  // Roof (solid collider — players cannot stand on it because it has bottom too; we make it a thin slab and also add invisible ceiling-block above)
  const roof = {cx, cy: h + 0.2, cz, sx: w, sy: 0.4, sz: d};
  // Push all to OBSTACLES
  for (const w_ of walls) addBox(w_.cx, w_.cy, w_.cz, w_.sx, w_.sy, w_.sz, 'wall');
  addBox(roof.cx, roof.cy, roof.cz, roof.sx, roof.sy, roof.sz, 'roof');
  HOUSES.push({cx, cz, w, d, h, doorSide, walls, roof});
}

// Place houses across the map
makeHouse(-60, -40, 14, 12, 4, '+z');
makeHouse(50, -50, 18, 14, 4.5, '-z');
makeHouse(-70, 60, 10, 10, 3.5, '+x');
makeHouse(40, 55, 16, 12, 4, '-x');
makeHouse(0, -90, 20, 16, 5, '+z');
makeHouse(-110, 0, 12, 18, 4, '+x');

// Trees (positions; client uses InstancedMesh)
const TREES = [];
function rng(seed){ let s = seed >>> 0; return () => { s = (s*1664525 + 1013904223) >>> 0; return s / 4294967296; }; }
const r = rng(1337);
for (let i=0; i<24; i++){
  let x, z, ok=false, tries=0;
  while (!ok && tries<60){
    x = (r()*2-1) * (MAP_HALF-10);
    z = (r()*2-1) * (MAP_HALF-10);
    ok = true;
    for (const o of OBSTACLES){
      if (x > o.min[0]-2 && x < o.max[0]+2 && z > o.min[2]-2 && z < o.max[2]+2){ ok=false; break; }
    }
    for (const t of TREES){
      const dx=x-t.x, dz=z-t.z; if (dx*dx+dz*dz < 36){ ok=false; break; }
    }
    tries++;
  }
  if (!ok) continue;
  TREES.push({x, z});
  // Tree trunk collider (radius ~0.5)
  addBox(x, 2, z, 1.0, 4, 1.0, 'tree');
}

// Cover: barriers, crates, ruined walls, cars
const COVERS = [];
function addCover(type, cx, cz, sx, sy, sz, ry=0){
  COVERS.push({type, cx, cz, sx, sy, sz, ry});
  // Approx as AABB (ignore rotation for collision simplicity)
  addBox(cx, sy/2, cz, sx, sy, sz, type);
}
// Concrete L-barriers near house clusters
addCover('barrier', -30, -20, 6, 1.2, 1.0);
addCover('barrier', -27, -23, 1.0, 1.2, 6);
addCover('barrier', 25, 20, 6, 1.2, 1.0);
addCover('barrier', 28, 17, 1.0, 1.2, 6);
addCover('barrier', 0, 30, 8, 1.2, 1.0);
addCover('barrier', -90, -60, 6, 1.2, 1.0);
addCover('barrier', 90, 80, 6, 1.2, 1.0);
// Stacked crates
const cratePositions = [
  [10, -10], [12, -10], [10, -10, 1], // [x,z,stack]
  [-15, 40], [-15, 40, 1],
  [70, -20], [72, -20], [70, -22],
  [-40, 90], [-42, 90], [-40, 90, 1],
  [60, 100], [62, 100], [60, 102],
  [-100, 30], [-102, 30],
];
for (const [x, z, stack=0] of cratePositions){
  addCover('crate', x, z, 1.6, 1.6, 1.6);
  if (stack > 0){
    OBSTACLES.pop(); // remove duplicate; we'll add a tall one
    addCover('crate', x, z, 1.6, 3.2, 1.6);
  }
}
// Ruined walls
addCover('ruin', -50, 0, 8, 2.0, 0.5);
addCover('ruin', 80, -40, 6, 1.5, 0.5);
addCover('ruin', 20, 80, 10, 2.5, 0.5);
addCover('ruin', -120, 70, 7, 1.8, 0.5);
// Cars
addCover('car', -20, 70, 4.2, 1.5, 1.8);
addCover('car', 35, -80, 4.2, 1.5, 1.8);
addCover('car', 100, 40, 4.2, 1.5, 1.8);
addCover('car', -90, -100, 4.2, 1.5, 1.8);

// Boundary walls (not pushable obstacles for shooting; client handles soft push)
// We will not put them in OBSTACLES for collision because client soft-clamps.

// ---------- Weapons ----------
const WEAPONS = {
  ar:      { name:'AK-47',  dmg:28, fireMs:600/10*100/60, rpm:600, fireDelay:600, mag:30, reserve:90, spread:0.03, auto:true,  reloadMs:2200, type:'hitscan' },
  sniper:  { name:'AWP',    dmg:95, fireDelay:1500, mag:5,  reserve:15, spread:0.0,  auto:false, reloadMs:3000, type:'hitscan', zoomFov:20 },
  shotgun: { name:'M1014',  dmg:15, pellets:8, fireDelay:900, mag:6, reserve:24, spread:0.15, auto:false, reloadMs:2400, type:'hitscan' },
};
// Cleanup AK fireDelay to 600ms
WEAPONS.ar.fireDelay = 600;

const TICK_HZ = 64;
const ROUND_MS = 5 * 60 * 1000;
const RESPAWN_MS = 5000;

// ---------- Player & State ----------
const players = new Map(); // id -> player
let teamToggle = 0;
function spawnPoint(team){
  const z = team === 'A' ? -MAP_HALF + 15 : MAP_HALF - 15;
  const x = (Math.random()*2 - 1) * 30;
  return { x, y: 1.0, z };
}

function newPlayer(id, name){
  const team = (teamToggle++ % 2 === 0) ? 'A' : 'B';
  const p = {
    id, name: (name||'Operator').slice(0,16), team,
    pos: spawnPoint(team), yaw: 0, pitch: 0,
    hp: 100, armor: 50, alive: true,
    weapon: 'ar',
    ammo: { ar:30, sniper:5, shotgun:6 },
    reserve: { ar:90, sniper:15, shotgun:24 },
    reloadingUntil: 0,
    nextFireAt: 0,
    crouching: false, sprinting: false, zoom: false,
    kills: 0, deaths: 0,
    deathAt: 0, killer: null,
    history: [], // {t, pos, yaw, pitch, crouching}
    streak: 0, lastKillAt: 0,
  };
  return p;
}

function pushHistory(p){
  const t = Date.now();
  p.history.push({ t, pos:{...p.pos}, yaw:p.yaw, pitch:p.pitch, crouching:p.crouching });
  // keep 1.2s
  while (p.history.length && t - p.history[0].t > 1200) p.history.shift();
}

function rewindPos(p, atTime){
  if (!p.history.length) return { pos:p.pos, crouching:p.crouching };
  let prev = p.history[0];
  for (let i=1; i<p.history.length; i++){
    if (p.history[i].t >= atTime){
      const a = p.history[i-1], b = p.history[i];
      const t = (atTime - a.t) / Math.max(1, b.t - a.t);
      return {
        pos: { x: a.pos.x + (b.pos.x-a.pos.x)*t, y: a.pos.y + (b.pos.y-a.pos.y)*t, z: a.pos.z + (b.pos.z-a.pos.z)*t },
        crouching: b.crouching
      };
    }
    prev = p.history[i];
  }
  return { pos: prev.pos, crouching: prev.crouching };
}

// ---------- Hit detection ----------
function rayAabb(o, d, b){
  let tmin = -Infinity, tmax = Infinity;
  for (let i=0; i<3; i++){
    const od = i===0?o.x:i===1?o.y:o.z;
    const dd = i===0?d.x:i===1?d.y:d.z;
    const lo = i===0?b.min[0]:i===1?b.min[1]:b.min[2];
    const hi = i===0?b.max[0]:i===1?b.max[1]:b.max[2];
    if (Math.abs(dd) < 1e-8){
      if (od < lo || od > hi) return null;
    } else {
      let t1 = (lo - od)/dd, t2 = (hi - od)/dd;
      if (t1 > t2){ const t=t1; t1=t2; t2=t; }
      if (t1 > tmin) tmin = t1;
      if (t2 < tmax) tmax = t2;
      if (tmin > tmax) return null;
    }
  }
  if (tmax < 0) return null;
  return tmin >= 0 ? tmin : tmax;
}

function playerHitboxes(p, crouching){
  // Returns [{name, mult, box, isHead}]
  const cy = crouching ? 0.65 : 1.0;
  const top = p.pos.y + 1.7 * cy;
  const headR = 0.28 * (crouching?0.9:1);
  const headCY = top - 0.28*cy;
  const torsoTop = top - 0.6*cy;
  const torsoBot = p.pos.y + 0.9*cy;
  const legTop = torsoBot;
  const legBot = p.pos.y + 0.05;
  const r = 0.4;
  return [
    { name:'head',  mult:2.5, isHead:true, box:{ min:[p.pos.x-headR, headCY-headR, p.pos.z-headR], max:[p.pos.x+headR, headCY+headR, p.pos.z+headR] } },
    { name:'torso', mult:1.0, box:{ min:[p.pos.x-r, torsoBot, p.pos.z-r], max:[p.pos.x+r, torsoTop, p.pos.z+r] } },
    { name:'legs',  mult:0.6, box:{ min:[p.pos.x-r, legBot, p.pos.z-r], max:[p.pos.x+r*0.9, legTop, p.pos.z+r*0.9] } },
  ];
}

function castRay(shooter, origin, dir, atTime){
  // First: world obstacles
  let bestT = Infinity, bestKind = null, bestPlayer = null, bestPart = null;
  for (const ob of OBSTACLES){
    const t = rayAabb(origin, dir, ob);
    if (t !== null && t < bestT){ bestT = t; bestKind='world'; bestPlayer=null; bestPart=null; }
  }
  // Players (lag-compensated)
  for (const [id, p] of players){
    if (id === shooter.id) continue;
    if (!p.alive) continue;
    const r = rewindPos(p, atTime);
    const fakeP = { pos: r.pos };
    const boxes = playerHitboxes(fakeP, r.crouching);
    for (const hb of boxes){
      const t = rayAabb(origin, dir, hb.box);
      if (t !== null && t < bestT){
        bestT = t; bestKind='player'; bestPlayer = p; bestPart = hb;
      }
    }
  }
  if (bestKind === null) return null;
  const hitPoint = { x: origin.x + dir.x*bestT, y: origin.y + dir.y*bestT, z: origin.z + dir.z*bestT };
  return { kind:bestKind, t:bestT, player:bestPlayer, part:bestPart, hit: hitPoint };
}

// ---------- Damage ----------
function applyDamage(victim, attacker, dmg, isHead){
  let absorb = Math.min(victim.armor, dmg * 0.5);
  victim.armor -= absorb;
  victim.hp -= (dmg - absorb);
  let killed = false;
  if (victim.hp <= 0){
    victim.hp = 0;
    victim.alive = false;
    victim.deathAt = Date.now();
    victim.killer = attacker.id;
    victim.deaths++;
    attacker.kills++;
    // streak
    const now = Date.now();
    if (now - attacker.lastKillAt < 6000) attacker.streak++; else attacker.streak = 1;
    attacker.lastKillAt = now;
    killed = true;
    io.emit('killFeed', { killer: attacker.name, victim: victim.name, weapon: attacker.weapon, headshot: !!isHead });
    if (attacker.streak >= 2){
      io.to(attacker.id).emit('streak', { count: attacker.streak });
    }
  }
  return killed;
}

// ---------- Sockets ----------
io.on('connection', (socket) => {
  const p = newPlayer(socket.id, 'Operator');
  players.set(socket.id, p);

  socket.emit('init', {
    id: socket.id,
    map: { half: MAP_HALF, houses: HOUSES, trees: TREES, covers: COVERS },
    weapons: WEAPONS,
    you: serializePlayer(p),
    roundEndsAt: roundEndsAt,
  });
  io.emit('playerJoined', serializePlayer(p));

  socket.on('setName', (name) => {
    p.name = String(name||'').slice(0,16) || 'Operator';
    io.emit('playerUpdated', serializePlayer(p));
  });

  socket.on('input', (msg) => {
    if (!p.alive) return;
    // msg: { pos:{x,y,z}, yaw, pitch, crouching, sprinting, zoom, weapon, t }
    if (msg && msg.pos){
      // light validation: clamp to map
      msg.pos.x = Math.max(-MAP_HALF, Math.min(MAP_HALF, +msg.pos.x||0));
      msg.pos.z = Math.max(-MAP_HALF, Math.min(MAP_HALF, +msg.pos.z||0));
      msg.pos.y = Math.max(0, Math.min(50, +msg.pos.y||1));
      p.pos = msg.pos;
    }
    if (typeof msg.yaw === 'number') p.yaw = msg.yaw;
    if (typeof msg.pitch === 'number') p.pitch = msg.pitch;
    p.crouching = !!msg.crouching;
    p.sprinting = !!msg.sprinting;
    p.zoom = !!msg.zoom;
    if (msg.weapon && WEAPONS[msg.weapon]) p.weapon = msg.weapon;
    pushHistory(p);
  });

  socket.on('shoot', (msg) => {
    if (!p.alive) return;
    const w = WEAPONS[p.weapon];
    if (!w) return;
    const now = Date.now();
    if (now < p.nextFireAt) return;
    if (now < p.reloadingUntil) return;
    if (p.ammo[p.weapon] <= 0) return;
    p.nextFireAt = now + w.fireDelay;
    p.ammo[p.weapon]--;
    const origin = msg.origin || { x:p.pos.x, y:p.pos.y+1.5, z:p.pos.z };
    const dirs = msg.dirs || [msg.dir];
    const atTime = Math.min(now, Math.max(now-300, msg.t||now)); // 300ms cap
    const results = [];
    for (const d of dirs){
      if (!d) continue;
      const dn = normalize(d);
      const r = castRay(p, origin, dn, atTime);
      if (r){
        if (r.kind === 'player'){
          const dmg = w.dmg * r.part.mult;
          const killed = applyDamage(r.player, p, dmg, r.part.isHead);
          io.to(p.id).emit('hitConfirm', { victim: r.player.id, dmg: Math.round(dmg), part: r.part.name, headshot: r.part.isHead, killed, point: r.hit });
          io.to(r.player.id).emit('youGotHit', { from: p.id, point: r.hit, dmg: Math.round(dmg) });
          io.emit('playerVitals', { id: r.player.id, hp: r.player.hp, armor: r.player.armor, alive: r.player.alive });
        }
        results.push({ kind: r.kind, point: r.hit, part: r.part?.name, victim: r.player?.id });
      } else {
        // miss — point at far distance
        const far = { x: origin.x + dn.x*200, y: origin.y + dn.y*200, z: origin.z + dn.z*200 };
        results.push({ kind:'miss', point: far });
      }
    }
    io.emit('shotFired', { id: p.id, weapon: p.weapon, origin, results, ammo: p.ammo[p.weapon] });
    socket.emit('youAmmo', { weapon: p.weapon, ammo: p.ammo[p.weapon], reserve: p.reserve[p.weapon] });
  });

  socket.on('reload', () => {
    if (!p.alive) return;
    const w = WEAPONS[p.weapon]; if (!w) return;
    if (p.ammo[p.weapon] >= w.mag) return;
    if (p.reserve[p.weapon] <= 0) return;
    if (Date.now() < p.reloadingUntil) return;
    p.reloadingUntil = Date.now() + w.reloadMs;
    socket.emit('reloadStart', { weapon: p.weapon, ms: w.reloadMs });
    setTimeout(() => {
      if (!players.has(socket.id)) return;
      const need = w.mag - p.ammo[p.weapon];
      const take = Math.min(need, p.reserve[p.weapon]);
      p.ammo[p.weapon] += take;
      p.reserve[p.weapon] -= take;
      socket.emit('youAmmo', { weapon: p.weapon, ammo: p.ammo[p.weapon], reserve: p.reserve[p.weapon] });
    }, w.reloadMs);
  });

  socket.on('switchWeapon', (w) => {
    if (WEAPONS[w]){ p.weapon = w; p.nextFireAt = Math.max(p.nextFireAt, Date.now()+150); }
  });

  socket.on('chat', (text) => {
    text = String(text||'').slice(0, 140);
    if (!text) return;
    io.emit('chat', { from: p.name, team: p.team, text });
  });

  socket.on('disconnect', () => {
    players.delete(socket.id);
    io.emit('playerLeft', socket.id);
  });
});

function serializePlayer(p){
  return {
    id: p.id, name: p.name, team: p.team,
    pos: p.pos, yaw: p.yaw, pitch: p.pitch,
    hp: p.hp, armor: p.armor, alive: p.alive,
    weapon: p.weapon, crouching: p.crouching, sprinting: p.sprinting, zoom: p.zoom,
    kills: p.kills, deaths: p.deaths,
  };
}

function normalize(v){
  const m = Math.hypot(v.x,v.y,v.z) || 1;
  return { x:v.x/m, y:v.y/m, z:v.z/m };
}

// ---------- Game tick ----------
let roundEndsAt = Date.now() + ROUND_MS;
setInterval(() => {
  // Respawn dead
  const now = Date.now();
  for (const [id, p] of players){
    if (!p.alive && now - p.deathAt >= RESPAWN_MS){
      p.alive = true; p.hp = 100; p.armor = 50;
      p.pos = spawnPoint(p.team);
      p.ammo = { ar:30, sniper:5, shotgun:6 };
      p.reserve = { ar:90, sniper:15, shotgun:24 };
      p.killer = null; p.deathAt = 0; p.history = [];
      io.to(id).emit('respawn', { pos:p.pos, hp:p.hp, armor:p.armor, ammo:p.ammo, reserve:p.reserve });
      io.emit('playerVitals', { id:p.id, hp:p.hp, armor:p.armor, alive:true });
    }
  }
  // Round timer
  if (now >= roundEndsAt){
    roundEndsAt = now + ROUND_MS;
    // reset scores
    for (const [, p] of players){ p.kills = 0; p.deaths = 0; p.streak = 0; }
    io.emit('roundReset', { roundEndsAt });
  }
  // Snapshot
  const snap = [];
  for (const [, p] of players){
    snap.push({
      id:p.id, name:p.name, team:p.team,
      pos:p.pos, yaw:p.yaw, pitch:p.pitch,
      hp:p.hp, armor:p.armor, alive:p.alive,
      weapon:p.weapon, crouching:p.crouching, sprinting:p.sprinting, zoom:p.zoom,
      kills:p.kills, deaths:p.deaths,
    });
  }
  io.emit('snapshot', { t: now, players: snap, roundEndsAt });
}, 1000 / TICK_HZ);

// ---------- LAN IPs ----------
function lanIPs(){
  const out = [];
  const ifs = os.networkInterfaces();
  for (const name of Object.keys(ifs)){
    for (const a of ifs[name] || []){
      if (a.family !== 'IPv4' || a.internal) continue;
      // Filter Docker-ish 172.16-31
      const m = a.address.match(/^172\.(\d+)\./);
      if (m){ const n = parseInt(m[1],10); if (n >= 16 && n <= 31) continue; }
      out.push(a.address);
    }
  }
  return out;
}

server.listen(PORT, HOST, () => {
  console.log(`\n  FPS Game server listening on http://${HOST}:${PORT}`);
  console.log(`  Local:   http://localhost:${PORT}`);
  for (const ip of lanIPs()) console.log(`  LAN:     http://${ip}:${PORT}`);
  if (process.env.REPLIT_DEV_DOMAIN){
    console.log(`  Replit:  https://${process.env.REPLIT_DEV_DOMAIN}`);
  }
  console.log(`  Tick:    ${TICK_HZ} Hz  Round: ${ROUND_MS/1000}s\n`);
});
