const express = require('express');
const http = require('http');
const path = require('path');
const os = require('os');
const { Server } = require('socket.io');

const PORT = parseInt(process.env.PORT, 10) || 5000;

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: '*' },
  pingInterval: 10000,
  pingTimeout: 5000,
});

app.use(express.static(path.join(__dirname, 'public')));

// ---------- Game constants ----------
const TICK_RATE = 60;
const TICK_MS = 1000 / TICK_RATE;
const MAP_HALF = 60;
const PLAYER_RADIUS = 0.5;
const PLAYER_HEIGHT = 1.8;
const HEAD_HEIGHT_RATIO = 0.85; // top portion treated as head
const RESPAWN_MS = 5000;
const MAX_HEALTH = 100;
const MAX_ARMOR = 100;

const WEAPONS = {
  ar: {
    id: 'ar',
    name: 'AK-47',
    damage: 18,
    headshotMultiplier: 2.0,
    magazine: 30,
    reserveStart: 90,
    reloadMs: 2200,
    fireIntervalMs: 100,
    spread: 0.012,
    pellets: 1,
    range: 200,
  },
  sniper: {
    id: 'sniper',
    name: 'AWP',
    damage: 90,
    headshotMultiplier: 2.0,
    magazine: 5,
    reserveStart: 25,
    reloadMs: 3200,
    fireIntervalMs: 1300,
    spread: 0.0,
    pellets: 1,
    range: 500,
  },
  shotgun: {
    id: 'shotgun',
    name: 'M1014',
    damage: 12,
    headshotMultiplier: 2.0,
    magazine: 6,
    reserveStart: 24,
    reloadMs: 2800,
    fireIntervalMs: 700,
    spread: 0.08,
    pellets: 8,
    range: 50,
  },
};

// Simple AABB obstacles for server-side hit detection. Mirror of client map.
// Each box: { min:{x,y,z}, max:{x,y,z} }
const OBSTACLES = [
  // Boundary walls (thin)
  { min: { x: -MAP_HALF - 1, y: 0, z: -MAP_HALF }, max: { x: -MAP_HALF, y: 6, z: MAP_HALF } },
  { min: { x: MAP_HALF, y: 0, z: -MAP_HALF }, max: { x: MAP_HALF + 1, y: 6, z: MAP_HALF } },
  { min: { x: -MAP_HALF, y: 0, z: -MAP_HALF - 1 }, max: { x: MAP_HALF, y: 6, z: -MAP_HALF } },
  { min: { x: -MAP_HALF, y: 0, z: MAP_HALF }, max: { x: MAP_HALF, y: 6, z: MAP_HALF + 1 } },

  // Cover boxes (mirrored arena layout)
  { min: { x: -25, y: 0, z: -25 }, max: { x: -19, y: 4, z: -19 } },
  { min: { x: 19, y: 0, z: 19 }, max: { x: 25, y: 4, z: 25 } },
  { min: { x: -25, y: 0, z: 19 }, max: { x: -19, y: 3, z: 25 } },
  { min: { x: 19, y: 0, z: -25 }, max: { x: 25, y: 3, z: -19 } },

  { min: { x: -10, y: 0, z: -8 }, max: { x: -6, y: 2.5, z: 8 } },
  { min: { x: 6, y: 0, z: -8 }, max: { x: 10, y: 2.5, z: 8 } },

  { min: { x: -3, y: 0, z: -30 }, max: { x: 3, y: 5, z: -24 } },
  { min: { x: -3, y: 0, z: 24 }, max: { x: 3, y: 5, z: 30 } },

  { min: { x: -40, y: 0, z: -3 }, max: { x: -34, y: 3, z: 3 } },
  { min: { x: 34, y: 0, z: -3 }, max: { x: 40, y: 3, z: 3 } },

  // Center pillar
  { min: { x: -2, y: 0, z: -2 }, max: { x: 2, y: 6, z: 2 } },
];

const SPAWN_POINTS_A = [
  { x: -50, y: 0, z: -10 },
  { x: -50, y: 0, z: 0 },
  { x: -50, y: 0, z: 10 },
  { x: -45, y: 0, z: -20 },
  { x: -45, y: 0, z: 20 },
];
const SPAWN_POINTS_B = [
  { x: 50, y: 0, z: -10 },
  { x: 50, y: 0, z: 0 },
  { x: 50, y: 0, z: 10 },
  { x: 45, y: 0, z: -20 },
  { x: 45, y: 0, z: 20 },
];

// ---------- State ----------
/**
 * players: id -> {
 *   id, name, team, pos:{x,y,z}, rot:{yaw,pitch}, vel:{x,y,z},
 *   health, armor, alive, score, kills, deaths,
 *   weapon, ammo:{ar:{mag,reserve},sniper,shotgun}, lastShotTs, reloadingUntil, crouching,
 *   respawnAt, lastInputSeq
 * }
 */
const players = new Map();
let nextTeamAssign = 'A';

function freshAmmo() {
  return {
    ar: { mag: WEAPONS.ar.magazine, reserve: WEAPONS.ar.reserveStart },
    sniper: { mag: WEAPONS.sniper.magazine, reserve: WEAPONS.sniper.reserveStart },
    shotgun: { mag: WEAPONS.shotgun.magazine, reserve: WEAPONS.shotgun.reserveStart },
  };
}

function pickSpawn(team) {
  const list = team === 'A' ? SPAWN_POINTS_A : SPAWN_POINTS_B;
  return { ...list[Math.floor(Math.random() * list.length)] };
}

function spawnPlayer(p) {
  const s = pickSpawn(p.team);
  p.pos = { x: s.x, y: s.y, z: s.z };
  p.vel = { x: 0, y: 0, z: 0 };
  p.health = MAX_HEALTH;
  p.armor = MAX_ARMOR;
  p.alive = true;
  p.ammo = freshAmmo();
  p.weapon = 'ar';
  p.lastShotTs = 0;
  p.reloadingUntil = 0;
  p.respawnAt = 0;
}

// ---------- Ray vs world ----------
function raySegmentVsAABB(ox, oy, oz, dx, dy, dz, tMax, box) {
  let tmin = 0;
  let tmax = tMax;
  for (let i = 0; i < 3; i++) {
    const o = i === 0 ? ox : i === 1 ? oy : oz;
    const d = i === 0 ? dx : i === 1 ? dy : dz;
    const minB = i === 0 ? box.min.x : i === 1 ? box.min.y : box.min.z;
    const maxB = i === 0 ? box.max.x : i === 1 ? box.max.y : box.max.z;
    if (Math.abs(d) < 1e-8) {
      if (o < minB || o > maxB) return Infinity;
    } else {
      let t1 = (minB - o) / d;
      let t2 = (maxB - o) / d;
      if (t1 > t2) { const tmp = t1; t1 = t2; t2 = tmp; }
      if (t1 > tmin) tmin = t1;
      if (t2 < tmax) tmax = t2;
      if (tmin > tmax) return Infinity;
    }
  }
  return tmin >= 0 ? tmin : Infinity;
}

function rayVsCapsule(ox, oy, oz, dx, dy, dz, tMax, p) {
  // Approximate player as a vertical capsule centered at player position
  // Body bottom at pos.y, top at pos.y + height
  const cx = p.pos.x;
  const cz = p.pos.z;
  const bottom = p.pos.y;
  const height = p.crouching ? PLAYER_HEIGHT * 0.6 : PLAYER_HEIGHT;
  const top = bottom + height;

  // Solve ray-cylinder (infinite) intersection in XZ
  const ax = ox - cx;
  const az = oz - cz;
  const A = dx * dx + dz * dz;
  const B = 2 * (ax * dx + az * dz);
  const C = ax * ax + az * az - PLAYER_RADIUS * PLAYER_RADIUS;
  if (A < 1e-8) return null;
  const disc = B * B - 4 * A * C;
  if (disc < 0) return null;
  const sd = Math.sqrt(disc);
  const t1 = (-B - sd) / (2 * A);
  const t2 = (-B + sd) / (2 * A);
  let t = Infinity;
  for (const tt of [t1, t2]) {
    if (tt >= 0 && tt <= tMax) {
      const yhit = oy + dy * tt;
      if (yhit >= bottom && yhit <= top) { t = Math.min(t, tt); }
    }
  }
  if (!isFinite(t)) return null;
  const yhit = oy + dy * t;
  const head = bottom + height * HEAD_HEIGHT_RATIO;
  const isHead = yhit >= head;
  return { t, head: isHead };
}

function castShot(shooter, ox, oy, oz, dx, dy, dz, range) {
  // Find earliest hit among players (excluding shooter, alive only) and obstacles
  let bestT = range;
  let hitObstacle = false;
  for (const ob of OBSTACLES) {
    const t = raySegmentVsAABB(ox, oy, oz, dx, dy, dz, bestT, ob);
    if (t < bestT) { bestT = t; hitObstacle = true; }
  }
  let victim = null;
  let head = false;
  for (const p of players.values()) {
    if (p.id === shooter.id || !p.alive) continue;
    const r = rayVsCapsule(ox, oy, oz, dx, dy, dz, bestT, p);
    if (r && r.t < bestT) {
      bestT = r.t;
      victim = p;
      head = r.head;
      hitObstacle = false;
    }
  }
  return { t: bestT, victim, head, hitObstacle };
}

// ---------- Sockets ----------
io.on('connection', (socket) => {
  const team = nextTeamAssign;
  nextTeamAssign = nextTeamAssign === 'A' ? 'B' : 'A';
  const player = {
    id: socket.id,
    name: 'Player-' + socket.id.slice(0, 4),
    team,
    pos: { x: 0, y: 0, z: 0 },
    rot: { yaw: 0, pitch: 0 },
    vel: { x: 0, y: 0, z: 0 },
    health: MAX_HEALTH,
    armor: MAX_ARMOR,
    alive: true,
    score: 0,
    kills: 0,
    deaths: 0,
    weapon: 'ar',
    ammo: freshAmmo(),
    lastShotTs: 0,
    reloadingUntil: 0,
    crouching: false,
    respawnAt: 0,
    moving: false,
  };
  spawnPlayer(player);
  players.set(socket.id, player);

  socket.emit('init', {
    selfId: socket.id,
    weapons: WEAPONS,
    map: { halfSize: MAP_HALF, obstacles: OBSTACLES },
    spawn: { team: player.team, pos: player.pos },
    self: publicPlayer(player),
    players: Array.from(players.values()).map(publicPlayer),
  });

  socket.broadcast.emit('player:join', publicPlayer(player));

  socket.on('setName', (name) => {
    if (typeof name !== 'string') return;
    const trimmed = name.trim().slice(0, 16);
    if (trimmed.length === 0) return;
    player.name = trimmed;
  });

  socket.on('state', (data) => {
    if (!player.alive) return;
    if (!data || typeof data !== 'object') return;
    const { pos, rot, crouching, moving } = data;
    if (pos && Number.isFinite(pos.x) && Number.isFinite(pos.y) && Number.isFinite(pos.z)) {
      // Light validation: clamp inside boundaries
      player.pos.x = Math.max(-MAP_HALF, Math.min(MAP_HALF, pos.x));
      player.pos.y = Math.max(0, Math.min(50, pos.y));
      player.pos.z = Math.max(-MAP_HALF, Math.min(MAP_HALF, pos.z));
    }
    if (rot && Number.isFinite(rot.yaw) && Number.isFinite(rot.pitch)) {
      player.rot.yaw = rot.yaw;
      player.rot.pitch = rot.pitch;
    }
    player.crouching = !!crouching;
    player.moving = !!moving;
  });

  socket.on('switchWeapon', (id) => {
    if (!WEAPONS[id]) return;
    if (player.reloadingUntil > Date.now()) player.reloadingUntil = 0;
    player.weapon = id;
    socket.emit('ammo', player.ammo);
  });

  socket.on('reload', () => {
    if (!player.alive) return;
    const w = WEAPONS[player.weapon];
    const a = player.ammo[player.weapon];
    if (!w || !a) return;
    if (a.mag >= w.magazine) return;
    if (a.reserve <= 0) return;
    if (player.reloadingUntil > Date.now()) return;
    player.reloadingUntil = Date.now() + w.reloadMs;
    socket.emit('reload:start', { ms: w.reloadMs });
    setTimeout(() => {
      if (!players.has(socket.id)) return;
      if (player.reloadingUntil === 0) return;
      const need = w.magazine - a.mag;
      const give = Math.min(need, a.reserve);
      a.mag += give;
      a.reserve -= give;
      player.reloadingUntil = 0;
      socket.emit('ammo', player.ammo);
    }, w.reloadMs);
  });

  socket.on('shoot', (data) => {
    if (!player.alive) return;
    const w = WEAPONS[player.weapon];
    const a = player.ammo[player.weapon];
    if (!w || !a) return;
    const now = Date.now();
    if (now - player.lastShotTs < w.fireIntervalMs) return;
    if (player.reloadingUntil > now) return;
    if (a.mag <= 0) {
      socket.emit('sfx', { type: 'empty' });
      return;
    }
    if (!data || !data.origin || !data.dir) return;
    const { origin, dir } = data;
    if (![origin.x, origin.y, origin.z, dir.x, dir.y, dir.z].every(Number.isFinite)) return;
    const len = Math.hypot(dir.x, dir.y, dir.z) || 1;
    const ndx = dir.x / len, ndy = dir.y / len, ndz = dir.z / len;

    a.mag -= 1;
    player.lastShotTs = now;

    const hits = [];
    for (let i = 0; i < w.pellets; i++) {
      // apply spread per pellet
      const sx = (Math.random() - 0.5) * 2 * w.spread;
      const sy = (Math.random() - 0.5) * 2 * w.spread;
      const sz = (Math.random() - 0.5) * 2 * w.spread;
      const dx = ndx + sx, dy = ndy + sy, dz = ndz + sz;
      const dl = Math.hypot(dx, dy, dz) || 1;
      const result = castShot(player, origin.x, origin.y, origin.z, dx / dl, dy / dl, dz / dl, w.range);
      const hitPoint = {
        x: origin.x + (dx / dl) * result.t,
        y: origin.y + (dy / dl) * result.t,
        z: origin.z + (dz / dl) * result.t,
      };
      hits.push({ point: hitPoint, victim: result.victim ? result.victim.id : null, head: result.head });

      if (result.victim) {
        let dmg = w.damage * (result.head ? w.headshotMultiplier : 1);
        const v = result.victim;
        // Armor absorbs 40%
        if (v.armor > 0) {
          const absorbed = Math.min(v.armor, dmg * 0.4);
          v.armor -= absorbed;
          dmg -= absorbed;
        }
        v.health -= dmg;
        io.to(v.id).emit('damage', { from: player.id, dmg, head: result.head, health: Math.max(0, v.health), armor: v.armor });
        if (v.health <= 0 && v.alive) {
          v.alive = false;
          v.deaths += 1;
          player.kills += 1;
          player.score += result.head ? 150 : 100;
          v.respawnAt = Date.now() + RESPAWN_MS;
          io.emit('kill', {
            killerId: player.id,
            killerName: player.name,
            killerTeam: player.team,
            victimId: v.id,
            victimName: v.name,
            victimTeam: v.team,
            weapon: player.weapon,
            head: result.head,
          });
        }
      }
    }

    io.emit('shot', {
      shooterId: player.id,
      origin,
      dir: { x: ndx, y: ndy, z: ndz },
      weapon: player.weapon,
      hits,
    });
    socket.emit('ammo', player.ammo);
  });

  socket.on('chat', (msg) => {
    if (typeof msg !== 'string') return;
    const text = msg.trim().slice(0, 200);
    if (!text) return;
    io.emit('chat', { from: player.name, team: player.team, text });
  });

  socket.on('disconnect', () => {
    players.delete(socket.id);
    io.emit('player:leave', socket.id);
  });
});

function publicPlayer(p) {
  return {
    id: p.id,
    name: p.name,
    team: p.team,
    pos: p.pos,
    rot: p.rot,
    health: p.health,
    armor: p.armor,
    alive: p.alive,
    score: p.score,
    kills: p.kills,
    deaths: p.deaths,
    weapon: p.weapon,
    crouching: p.crouching,
    moving: p.moving,
  };
}

// ---------- Tick: broadcast snapshots ----------
setInterval(() => {
  const now = Date.now();
  // respawns
  for (const p of players.values()) {
    if (!p.alive && p.respawnAt && now >= p.respawnAt) {
      spawnPlayer(p);
      io.to(p.id).emit('respawn', { pos: p.pos });
      io.to(p.id).emit('ammo', p.ammo);
    }
  }
  const snapshot = {
    t: now,
    players: Array.from(players.values()).map(publicPlayer),
  };
  io.emit('snapshot', snapshot);
}, TICK_MS);

// ---------- Print URLs ----------
function isPrivateLanIPv4(ip) {
  // Real home/office LAN ranges — exclude Docker/cloud-internal 172.16-31.x.x
  if (ip.startsWith('192.168.')) return true;
  if (ip.startsWith('10.')) return true;
  return false;
}
function getLanIPs() {
  const nets = os.networkInterfaces();
  const ips = [];
  for (const name of Object.keys(nets)) {
    for (const net of nets[name] || []) {
      if (net.family === 'IPv4' && !net.internal && isPrivateLanIPv4(net.address)) {
        ips.push(net.address);
      }
    }
  }
  return ips;
}

server.listen(PORT, '0.0.0.0', () => {
  const ips = getLanIPs();
  const replitDomain = process.env.REPLIT_DEV_DOMAIN;
  const replitProd = (process.env.REPLIT_DOMAINS || '').split(',').map(s => s.trim()).filter(Boolean);

  console.log('==========================================');
  console.log(`  FPS Game server running on port ${PORT}`);
  console.log('');
  console.log('  On this machine:');
  console.log(`    http://localhost:${PORT}`);

  if (ips.length) {
    console.log('');
    console.log('  Share with players on your LAN:');
    for (const ip of ips) {
      console.log(`    http://${ip}:${PORT}`);
    }
  }

  if (replitDomain) {
    console.log('');
    console.log('  Running on Replit. Share this public URL with friends');
    console.log('  (works over the internet, not just LAN):');
    console.log(`    https://${replitDomain}`);
  }

  for (const d of replitProd) {
    console.log(`    https://${d}   (deployed)`);
  }

  if (!ips.length && !replitDomain && !replitProd.length) {
    console.log('');
    console.log('  No LAN address detected. To play with others on your');
    console.log('  network, run this on a machine connected to the same');
    console.log('  Wi-Fi/router and find its 192.168.x.x or 10.x.x.x IP.');
  }
  console.log('==========================================');
});
