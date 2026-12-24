'use strict';

const http = require('http');
const https = require('https');
const crypto = require('crypto');
const { URL } = require('url');
const jwt = require('jsonwebtoken');
const { WebSocketServer } = require('ws');

const PORT = Number(process.env.PORT || 8080);
const SUPABASE_JWT_SECRET = process.env.SUPABASE_JWT_SECRET || '';
const SUPABASE_URL = process.env.SUPABASE_URL || 'https://focbhrqsibkjxbkbyzif.supabase.co';
const SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY || 'sb_publishable_n0pdv5d4MDIrh0VFPlRheQ_nrVo0J4P';

// Authoritative gameplay constants matching snake_world_arena.html
const TICK_HZ = 20;
const DT = 1 / TICK_HZ;
const BASE_SPEED = 188;
const BOOST_SPEED = 315;
const BOOST_MIN_MASS = 16;
const BOOST_COST_PER_SEC = 7.2;
const SPAWN_SHIELD_SEC = 5.0;
const TURN_RATE = 6.2;
const SEGMENT_SPACING = 8.5;
const MAX_LIVE_PLAYERS = Number(process.env.MAX_LIVE_PLAYERS || 24);
const MAX_LIVE_QUEUE = Number(process.env.MAX_LIVE_QUEUE || 50);
const MAX_GUESTS_PER_IP = 3;
const MAX_GUEST_JOINS_PER_MIN = 12;
const FOOD_VIEW_RADIUS = 1150;
const SNAKE_VIEW_RADIUS = 1500;
const BOT_TIERS = [
  { name: 'Bronze', color: '#cd7f32' },
  { name: 'Silver', color: '#cbd5e1' },
  { name: 'Gold', color: '#fbbf24' },
  { name: 'Platinum', color: '#38bdf8' },
  { name: 'Diamond', color: '#a78bfa' }
];

const BOT_NAMES = [
  '[BOT] Nova', '[BOT] Vex', '[BOT] Kairo', '[BOT] Lyra', '[BOT] Orion',
  '[BOT] Zephyr', '[BOT] Nyx', '[BOT] Axon', '[BOT] Echo', '[BOT] Pulse',
  '[BOT] Drift', '[BOT] Volt', '[BOT] Helix', '[BOT] Cipher'
];

const BOT_PALETTES = [
  ['#f472b6', '#db2777'], ['#fb923c', '#ea580c'], ['#a78bfa', '#7c3aed'],
  ['#facc15', '#ca8a04'], ['#60a5fa', '#2563eb'], ['#4ade80', '#16a34a']
];

const rooms = new Map();          // roomCode -> Room
const activeSessions = new Map(); // userId -> WebSocket (enforces 1 session per account)
const liveQueue = [];             // FIFO queue of { ws, userId, username, colors, onJoined }
const guestIpActive = new Map();  // ip -> count of active guest sockets
const guestIpRate = new Map();    // ip -> { count, resetAt }

function snakeRadius(mass) {
  return Math.min(24, 10.5 + Math.sqrt(mass) * 0.85);
}

function desiredSegs(mass) {
  return Math.min(180, Math.max(12, Math.floor(10 + mass * 0.82)));
}

function angleDiff(a, b) {
  let d = b - a;
  while (d > Math.PI) d -= Math.PI * 2;
  while (d < -Math.PI) d += Math.PI * 2;
  return d;
}

function sanitizeUsername(name) {
  const clean = String(name || 'Player').trim().replace(/[<>]/g, '').slice(0, 16);
  return clean.length >= 2 ? clean : 'Player';
}

function makeUniqueRoomName(room, rawName, uid) {
  const base = sanitizeUsername(rawName);
  const taken = new Set();
  for (const s of room.snakes.values()) {
    if (!s.isBot && s.id !== uid && s.name) taken.add(s.name.toLowerCase());
  }
  if (!taken.has(base.toLowerCase())) return base;
  const hashTag = crypto.createHash('sha256').update(String(uid)).digest('hex').slice(0, 4).toUpperCase();
  const tagged = `${base.slice(0, 11)}#${hashTag}`;
  if (!taken.has(tagged.toLowerCase())) return tagged;
  return `${base.slice(0, 11)}#${Math.floor(1000 + Math.random() * 9000)}`;
}

function getClientIp(req) {
  const fwd = req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.trim()) return fwd.split(',')[0].trim();
  return (req.socket && req.socket.remoteAddress) ? String(req.socket.remoteAddress) : 'unknown';
}

function verifyGuestSession(guestParam, ip) {
  const clean = String(guestParam || '').trim();
  if (!/^[a-f0-9-]{16,40}$/i.test(clean)) {
    throw new Error('Invalid guest token format');
  }
  const now = Date.now();
  let rate = guestIpRate.get(ip);
  if (!rate || now > rate.resetAt) {
    rate = { count: 0, resetAt: now + 60000 };
    guestIpRate.set(ip, rate);
  }
  rate.count += 1;
  if (rate.count > MAX_GUEST_JOINS_PER_MIN) {
    throw new Error('Guest rate limit exceeded');
  }
  const activeForIp = guestIpActive.get(ip) || 0;
  if (activeForIp >= MAX_GUESTS_PER_IP) {
    throw new Error('Too many concurrent guest connections from this IP');
  }
  const hash = crypto.createHash('sha256').update(clean).digest('hex').slice(0, 16);
  return { userId: `guest_${hash}`, isGuest: true };
}

function verifyViaSupabaseApi(token) {
  return new Promise((resolve, reject) => {
    const target = new URL('/auth/v1/user', SUPABASE_URL);
    const req = https.request(target, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        apikey: SUPABASE_ANON_KEY,
        Accept: 'application/json'
      },
      timeout: 8000
    }, res => {
      let body = '';
      res.on('data', chunk => { body += chunk; });
      res.on('end', () => {
        if (res.statusCode !== 200) {
          return reject(new Error(`Supabase auth rejected (${res.statusCode})`));
        }
        try {
          const data = JSON.parse(body);
          if (!data || !data.id) return reject(new Error('Missing user id'));
          resolve({ userId: String(data.id) });
        } catch (err) {
          reject(err);
        }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('Supabase auth timeout')));
    req.end();
  });
}

async function verifySupabaseToken(token) {
  if (!token) throw new Error('Missing access token');
  if (SUPABASE_JWT_SECRET) {
    try {
      const payload = jwt.verify(token, SUPABASE_JWT_SECRET);
      if (payload && payload.sub) return { userId: String(payload.sub) };
    } catch (_) {
      // Fall back to Supabase /auth/v1/user for asymmetric ES256/RS256 JWTs
    }
  }
  return await verifyViaSupabaseApi(token);
}

function createRoom(code, mode) {
  const isFriends = mode === 'friends';
  const arenaRadius = isFriends ? 1550 : 3200;
  const room = {
    code,
    mode: isFriends ? 'friends' : 'public',
    arenaRadius,
    targetTotalSnakes: isFriends ? 0 : 16,
    targetBots: isFriends ? 0 : 12,
    snakes: new Map(), // id -> Snake
    foods: [],
    nextFoodId: 1,
    botRespawnAccum: 0,
    tickCount: 0
  };

  // Populate initial food proportional to arena area
  const targetFood = Math.floor((arenaRadius * arenaRadius) / 16000);
  for (let i = 0; i < targetFood; i++) {
    spawnFood(room);
  }

  // Only spawn clearly labeled bots in public Bot Arena (never in Friends Arena)
  for (let i = 0; i < room.targetBots; i++) {
    spawnBot(room, i);
  }

  rooms.set(code, room);
  return room;
}

function getOrCreateRoom(code, mode) {
  const cleanCode = String(code || 'PUBLIC-1').toUpperCase().replace(/[^A-Z0-9_-]/g, '').slice(0, 20) || 'PUBLIC-1';
  if (rooms.has(cleanCode)) return rooms.get(cleanCode);
  return createRoom(cleanCode, mode);
}

function countAliveHumans(room) {
  let c = 0;
  for (const s of room.snakes.values()) {
    if (!s.isBot && s.alive) c++;
  }
  return c;
}

function removeFromQueue(userId) {
  for (let i = liveQueue.length - 1; i >= 0; i--) {
    if (liveQueue[i].userId === userId) liveQueue.splice(i, 1);
  }
}

function broadcastQueuePositions(room) {
  const activeHumans = room ? countAliveHumans(room) : 0;
  for (let i = liveQueue.length - 1; i >= 0; i--) {
    const q = liveQueue[i];
    if (!q.ws || q.ws.readyState !== 1) {
      liveQueue.splice(i, 1);
      continue;
    }
  }
  for (let i = 0; i < liveQueue.length; i++) {
    const q = liveQueue[i];
    try {
      q.ws.send(JSON.stringify({
        type: 'queued',
        position: i + 1,
        activeHumans,
        maxPlayers: MAX_LIVE_PLAYERS
      }));
    } catch (_) {}
  }
}

function getNearbyFoods(room, x, y) {
  const r2 = FOOD_VIEW_RADIUS * FOOD_VIEW_RADIUS;
  const out = [];
  for (let i = 0; i < room.foods.length; i++) {
    const f = room.foods[i];
    const dx = f.x - x;
    const dy = f.y - y;
    if (dx * dx + dy * dy <= r2) {
      out.push([f.id, f.x, f.y, f.r, f.color, f.mega ? 1 : 0]);
    }
  }
  return out;
}

function promoteNextQueuedPlayer(room) {
  if (!room || room.code !== 'PUBLIC-1' || liveQueue.length === 0) return;
  let promoted = false;
  while (liveQueue.length > 0 && countAliveHumans(room) < MAX_LIVE_PLAYERS) {
    const next = liveQueue.shift();
    if (!next || !next.ws || next.ws.readyState !== 1) continue;
    if (typeof next.spawnNow === 'function') {
      next.spawnNow(room);
      promoted = true;
    }
  }
  if (promoted || liveQueue.length > 0) {
    broadcastQueuePositions(room);
  }
}

function findSafeSpawn(room) {
  const maxR = room.arenaRadius * 0.52;
  let bestX = 0, bestY = 0, bestDist = -1;
  for (let attempt = 0; attempt < 24; attempt++) {
    const a = Math.random() * Math.PI * 2;
    const r = Math.sqrt(Math.random()) * maxR;
    const x = Math.cos(a) * r;
    const y = Math.sin(a) * r;
    let minD = Infinity;
    for (const s of room.snakes.values()) {
      if (!s.alive) continue;
      const d = Math.hypot(x - s.x, y - s.y);
      if (d < minD) minD = d;
    }
    if (minD > bestDist) {
      bestDist = minD;
      bestX = x;
      bestY = y;
    }
  }
  return { x: bestX, y: bestY };
}

function spawnFood(room, x, y, mega, fromDeath) {
  let fx = x, fy = y;
  if (fx === undefined || fy === undefined) {
    const a = Math.random() * Math.PI * 2;
    const r = Math.sqrt(Math.random()) * (room.arenaRadius - 60);
    fx = Math.cos(a) * r;
    fy = Math.sin(a) * r;
  }
  const isMega = mega !== undefined ? mega : Math.random() < 0.075;
  const colors = isMega
    ? ['#fbbf24', '#f43f5e', '#e879f9']
    : ['#00f5d4', '#38bdf8', '#a855f7', '#4ade80', '#fb923c'];
  room.foods.push({
    id: room.nextFoodId++,
    x: Math.round(fx),
    y: Math.round(fy),
    mega: isMega,
    val: fromDeath ? 2.4 : (isMega ? 4.5 : 1.25),
    scoreVal: fromDeath ? 25 : (isMega ? 45 : 10),
    r: fromDeath ? 8.5 : (isMega ? 11.5 : 5.8),
    color: colors[Math.floor(Math.random() * colors.length)]
  });
}

function createSnakeEntity(room, opts) {
  const pt = findSafeSpawn(room);
  const angle = Math.random() * Math.PI * 2;
  const startMass = opts.startMass || 18;
  const segCount = desiredSegs(startMass);
  const segments = [];
  for (let i = 0; i < segCount; i++) {
    segments.push({
      x: pt.x - Math.cos(angle) * i * SEGMENT_SPACING,
      y: pt.y - Math.sin(angle) * i * SEGMENT_SPACING
    });
  }
  return {
    id: opts.id,
    userId: opts.userId || null,
    ws: opts.ws || null,
    name: opts.name,
    isBot: !!opts.isBot,
    level: Math.max(1, Math.min(99, Number(opts.level) || 1)),
    tier: String(opts.tier || 'Bronze').replace(/[<>]/g, '').slice(0, 18),
    tierColor: /^#[0-9a-fA-F]{3,6}$/.test(opts.tierColor || '') ? opts.tierColor : '#cd7f32',
    colors: Array.isArray(opts.colors) && opts.colors.length ? opts.colors.slice(0, 4) : ['#00f5d4', '#0ea5e9'],
    x: pt.x,
    y: pt.y,
    angle,
    targetAngle: angle,
    mass: startMass,
    score: Math.floor(startMass * 10),
    kills: 0,
    alive: true,
    wantBoost: false,
    boosting: false,
    boostDropAccum: 0,
    spawnShield: SPAWN_SHIELD_SEC,
    segments,
    aiTimer: 0.5 + Math.random()
  };
}

function spawnBot(room, idx) {
  const id = 'bot_' + Math.random().toString(36).slice(2, 8);
  const name = BOT_NAMES[(idx + Math.floor(Math.random() * BOT_NAMES.length)) % BOT_NAMES.length];
  const palette = BOT_PALETTES[Math.floor(Math.random() * BOT_PALETTES.length)];
  const bTier = BOT_TIERS[Math.floor(Math.random() * BOT_TIERS.length)];
  const bot = createSnakeEntity(room, {
    id,
    name,
    isBot: true,
    level: 2 + Math.floor(Math.random() * 18),
    tier: bTier.name,
    tierColor: bTier.color,
    colors: palette,
    startMass: 16 + Math.floor(Math.random() * 20)
  });
  room.snakes.set(id, bot);
}

function eliminateSnake(room, snake, killer, reason) {
  if (!snake.alive) return;
  snake.alive = false;

  const step = Math.max(2, Math.floor(snake.segments.length / 22));
  for (let i = 0; i < snake.segments.length; i += step) {
    const seg = snake.segments[i];
    spawnFood(room, seg.x + (Math.random() - 0.5) * 16, seg.y + (Math.random() - 0.5) * 16, i % (step * 4) === 0, true);
  }

  if (killer && killer !== snake && killer.alive) {
    killer.kills += 1;
    killer.score += 120;
  }

  if (snake.ws && snake.ws.readyState === 1) {
    const ranked = Array.from(room.snakes.values()).filter(s => s.alive || s.id === snake.id).sort((a, b) => b.mass - a.mass);
    const rank = Math.max(1, ranked.findIndex(s => s.id === snake.id) + 1);
    snake.ws.send(JSON.stringify({
      type: 'eliminated',
      reason: reason || 'Eliminated in the arena',
      score: Math.floor(snake.score),
      mass: Math.floor(snake.mass),
      kills: snake.kills,
      rank,
      total: ranked.length
    }));
  }
  if (!snake.isBot) {
    const purgePkt = JSON.stringify({ type: 'chat_purge', userId: snake.id });
    for (const other of room.snakes.values()) {
      if (!other.isBot && other.id !== snake.id && other.ws && other.ws.readyState === 1) {
        other.ws.send(purgePkt);
      }
    }
    if (room.code === 'PUBLIC-1') {
      setTimeout(() => promoteNextQueuedPlayer(room), 150);
    }
  }
}

function updateBot(room, bot) {
  bot.aiTimer -= DT;
  bot.wantBoost = false;

  // 1. Hard-mode wall avoidance
  if (Math.hypot(bot.x, bot.y) > room.arenaRadius - 230) {
    bot.targetAngle = Math.atan2(-bot.y, -bot.x);
    if (bot.mass > BOOST_MIN_MASS + 6) bot.wantBoost = true;
    return;
  }

  // 2. Hard-mode obstacle/body evasion (360-degree threat vector)
  let avoidX = 0, avoidY = 0, danger = false;
  let closestPrey = null, closestPreyDist = 250;

  for (const other of room.snakes.values()) {
    if (!other.alive || other === bot) continue;
    if (other.spawnShield <= 0 && bot.spawnShield <= 0) {
      const headD = Math.hypot(other.x - bot.x, other.y - bot.y);
      if (headD < closestPreyDist && headD > 55) {
        closestPreyDist = headD;
        closestPrey = other;
      }
    }
    for (let j = 0; j < other.segments.length; j += 2) {
      const seg = other.segments[j];
      const dx = bot.x - seg.x;
      const dy = bot.y - seg.y;
      const d2 = dx * dx + dy * dy;
      if (d2 < 145 * 145 && d2 > 1) {
        const d = Math.sqrt(d2);
        const weight = (145 - d) / 145;
        avoidX += (dx / d) * weight;
        avoidY += (dy / d) * weight;
        danger = true;
      }
    }
  }

  if (danger) {
    bot.targetAngle = Math.atan2(avoidY, avoidX);
    if (bot.mass > BOOST_MIN_MASS + 6) bot.wantBoost = true;
    return;
  }

  // 3. Tactical cut-off maneuver on nearby unprotected snakes (same fair speed rules)
  if (closestPrey && bot.mass > 26 && closestPreyDist < 220) {
    const leadX = closestPrey.x + Math.cos(closestPrey.angle) * 85;
    const leadY = closestPrey.y + Math.sin(closestPrey.angle) * 85;
    bot.targetAngle = Math.atan2(leadY - bot.y, leadX - bot.x);
    bot.wantBoost = true;
    return;
  }

  // 4. Aggressive mega-food / death-drop rush
  let bestFood = null;
  let bestVal = -Infinity;
  for (let i = 0; i < room.foods.length; i++) {
    const f = room.foods[i];
    const d = Math.hypot(f.x - bot.x, f.y - bot.y);
    if (d > 420) continue;
    const val = (f.mega ? 260 : 65) - d;
    if (val > bestVal) {
      bestVal = val;
      bestFood = f;
    }
  }
  if (bestFood) {
    bot.targetAngle = Math.atan2(bestFood.y - bot.y, bestFood.x - bot.x);
    if (bestFood.mega && bot.mass > 24 && Math.hypot(bestFood.x - bot.x, bestFood.y - bot.y) < 260) {
      bot.wantBoost = true;
    }
  } else if (bot.aiTimer <= 0) {
    bot.aiTimer = 0.6 + Math.random() * 1.1;
    bot.targetAngle = bot.angle + (Math.random() - 0.5) * 1.3;
  }
}

function tickRoom(room) {
  let humanCount = 0;
  let botCount = 0;

  for (const s of room.snakes.values()) {
    if (!s.alive) continue;
    if (s.isBot) botCount++; else humanCount++;

    if (s.spawnShield > 0) s.spawnShield = Math.max(0, s.spawnShield - DT);
    if (s.isBot) updateBot(room, s);

    const diff = angleDiff(s.angle, s.targetAngle);
    const turnMult = s.isBot ? 1.0 : 1.45;
    const maxTurn = TURN_RATE * turnMult * DT;
    s.angle += Math.abs(diff) <= maxTurn ? diff : Math.sign(diff) * maxTurn;

    let speed = BASE_SPEED;
    if (s.wantBoost) {
      s.boosting = true;
      speed = BOOST_SPEED;
    } else {
      s.boosting = false;
    }

    s.x += Math.cos(s.angle) * speed * DT;
    s.y += Math.sin(s.angle) * speed * DT;

    s.segments[0].x = s.x;
    s.segments[0].y = s.y;
    for (let j = 1; j < s.segments.length; j++) {
      const prev = s.segments[j - 1];
      const curr = s.segments[j];
      const dx = prev.x - curr.x;
      const dy = prev.y - curr.y;
      const dist = Math.hypot(dx, dy);
      if (dist > SEGMENT_SPACING) {
        const ratio = (dist - SEGMENT_SPACING) / dist;
        curr.x += dx * ratio;
        curr.y += dy * ratio;
      }
    }

    const want = desiredSegs(s.mass);
    while (s.segments.length < want) {
      const last = s.segments[s.segments.length - 1];
      s.segments.push({ x: last.x, y: last.y });
    }
    while (s.segments.length > want && s.segments.length > 10) {
      s.segments.pop();
    }

    const headR = snakeRadius(s.mass);
    const wallGrace = s.isBot ? 6 : 28;
    if (Math.hypot(s.x, s.y) + headR >= room.arenaRadius + wallGrace) {
      if (s.spawnShield > 0) {
        const angIn = Math.atan2(-s.y, -s.x);
        s.x = -Math.cos(angIn) * (room.arenaRadius - headR - 4);
        s.y = -Math.sin(angIn) * (room.arenaRadius - headR - 4);
        s.angle = angIn;
      } else {
        eliminateSnake(room, s, null, 'Hit the neon arena border');
        continue;
      }
    }

    const eatR = headR + 12;
    for (let i = room.foods.length - 1; i >= 0; i--) {
      const f = room.foods[i];
      const dx = s.x - f.x;
      const dy = s.y - f.y;
      const rad = eatR + f.r;
      if (dx * dx + dy * dy <= rad * rad) {
        s.mass += f.val;
        s.score += f.scoreVal;
        room.foods.splice(i, 1);
      }
    }
  }

  // Authoritative head-to-body collisions
  const list = Array.from(room.snakes.values());
  for (let i = 0; i < list.length; i++) {
    const a = list[i];
    if (!a.alive || a.spawnShield > 0) continue;
    const aR = snakeRadius(a.mass);
    for (let j = 0; j < list.length; j++) {
      if (i === j) continue;
      const b = list[j];
      if (!b.alive || b.spawnShield > 0) continue;
      const mult = a.isBot ? 0.74 : 0.48;
      const hitDist = (aR + snakeRadius(b.mass)) * mult;
      const hitDist2 = hitDist * hitDist;
      for (let k = 0; k < b.segments.length; k++) {
        const seg = b.segments[k];
        const dx = a.x - seg.x;
        const dy = a.y - seg.y;
        if (dx * dx + dy * dy < hitDist2) {
          eliminateSnake(room, a, b, `Eliminated by ${b.name}`);
          break;
        }
      }
      if (!a.alive) break;
    }
  }

  // Clean up dead snakes & respawn bots in public room
  for (const [id, s] of room.snakes.entries()) {
    if (!s.alive) room.snakes.delete(id);
  }
  if (room.mode === 'public') {
    // Dynamic bot scaling: more real humans online => fewer bots in PUBLIC-1
    const desiredBots = Math.max(0, room.targetTotalSnakes - humanCount);
    if (botCount < desiredBots) {
      room.botRespawnAccum += DT;
      if (room.botRespawnAccum >= 1.2) {
        room.botRespawnAccum = 0;
        spawnBot(room, Math.floor(Math.random() * BOT_NAMES.length));
      }
    } else if (botCount > desiredBots + 1) {
      // Trim 1 distant excess bot when more real players join
      for (const [id, s] of room.snakes.entries()) {
        if (s.isBot) { room.snakes.delete(id); break; }
      }
    }
  }

  // Replenish food
  const targetFood = Math.floor((room.arenaRadius * room.arenaRadius) / 16000);
  let spawned = 0;
  while (room.foods.length < targetFood && spawned < 5) {
    spawnFood(room);
    spawned++;
  }

  // Broadcast authoritative snapshot to all real players in this room
  if (humanCount === 0) {
    if (room.code !== 'PUBLIC-1') rooms.delete(room.code);
    return;
  }

  room.tickCount = (room.tickCount || 0) + 1;
  const includeFoods = (room.tickCount % 4 === 1);
  const allSnakes = Array.from(room.snakes.values());
  const fullById = new Map();
  const liteById = new Map();
  for (let i = 0; i < allSnakes.length; i++) {
    const s = allSnakes[i];
    const base = {
      id: s.id,
      name: s.name,
      isBot: s.isBot,
      lvl: s.level,
      tier: s.tier,
      tCol: s.tierColor,
      colors: s.colors,
      x: Math.round(s.x),
      y: Math.round(s.y),
      angle: Number(s.angle.toFixed(3)),
      mass: Number(s.mass.toFixed(1)),
      score: Math.floor(s.score),
      kills: s.kills,
      boosting: s.boosting,
      spawnShield: Number(s.spawnShield.toFixed(1))
    };
    liteById.set(s.id, { ...base, far: true, segments: [] });
    fullById.set(s.id, {
      ...base,
      segments: s.segments.filter((_, idx) => idx % 2 === 0 || idx === s.segments.length - 1).map(p => [Math.round(p.x), Math.round(p.y)])
    });
  }

  const viewR2 = SNAKE_VIEW_RADIUS * SNAKE_VIEW_RADIUS;
  for (let i = 0; i < allSnakes.length; i++) {
    const viewer = allSnakes[i];
    if (viewer.isBot || !viewer.ws || viewer.ws.readyState !== 1) continue;
    const visSnakes = [];
    for (let j = 0; j < allSnakes.length; j++) {
      const other = allSnakes[j];
      if (other === viewer) {
        visSnakes.push(fullById.get(other.id));
      } else {
        const dx = other.x - viewer.x;
        const dy = other.y - viewer.y;
        visSnakes.push((dx * dx + dy * dy <= viewR2) ? fullById.get(other.id) : liteById.get(other.id));
      }
    }
    const pkt = {
      type: 'state',
      roomCode: room.code,
      mode: room.mode,
      arenaRadius: room.arenaRadius,
      humanCount,
      maxPlayers: room.code === 'PUBLIC-1' ? MAX_LIVE_PLAYERS : 24,
      snakes: visSnakes
    };
    if (includeFoods) pkt.foods = getNearbyFoods(room, viewer.x, viewer.y);
    viewer.ws.send(JSON.stringify(pkt));
  }
}

setInterval(() => {
  for (const room of rooms.values()) {
    tickRoom(room);
  }
}, 1000 / TICK_HZ);

// HTTP server with /health endpoint for Render
const server = http.createServer((req, res) => {
  if (req.url && req.url.startsWith('/reset-password')) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>Reset Password - Snake World</title>
<script src="https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.49.1/dist/umd/supabase.min.js"></script>
<style>
  body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:16px;background:#050814;color:#f1f5f9;font-family:system-ui,-apple-system,sans-serif}
  .card{width:100%;max-width:380px;background:#0d142c;border:1px solid rgba(56,189,248,.35);border-radius:20px;padding:22px;box-shadow:0 20px 50px rgba(0,0,0,.6)}
  h2{margin:0 0 8px;color:#00f5d4}
  p{margin:0 0 14px;font-size:.88rem;color:#94a3b8;line-height:1.4}
  input{width:100%;box-sizing:border-box;padding:12px;border-radius:12px;border:1px solid rgba(148,163,184,.3);background:#050814;color:#fff;font-size:1rem;margin-bottom:12px}
  button{width:100%;padding:13px;border:none;border-radius:14px;background:linear-gradient(135deg,#00f5d4,#0ea5e9);color:#04101d;font-weight:800;font-size:1rem;cursor:pointer}
  .msg{margin-top:12px;font-size:.86rem;min-height:20px}
</style>
</head>
<body>
  <div class="card">
    <h2>Set New Password</h2>
    <p>Enter a new password (6+ characters) for your Snake World account.</p>
    <input id="pw" type="password" maxlength="48" placeholder="New password (6+ chars)" />
    <button id="btn" type="button">Update Password</button>
    <div id="msg" class="msg"></div>
  </div>
<script>
  const sb = window.supabase.createClient('https://focbhrqsibkjxbkbyzif.supabase.co', 'sb_publishable_n0pdv5d4MDIrh0VFPlRheQ_nrVo0J4P');
  const msg = document.getElementById('msg');
  let sessionReady = false;

  async function initRecoverySession() {
    const hashParams = new URLSearchParams(window.location.hash.replace(/^#/, ''));
    const queryParams = new URLSearchParams(window.location.search);
    const errDesc = hashParams.get('error_description') || queryParams.get('error_description');
    if (errDesc) {
      msg.style.color = '#fda4af';
      msg.textContent = errDesc.replace(/\+/g, ' ') + ' — Request a new Forgot Password link in the game.';
      return;
    }
    const accessToken = hashParams.get('access_token');
    const refreshToken = hashParams.get('refresh_token');
    const code = queryParams.get('code');
    const tokenHash = queryParams.get('token_hash');
    try {
      if (accessToken && refreshToken) {
        const { error } = await sb.auth.setSession({ access_token: accessToken, refresh_token: refreshToken });
        if (!error) sessionReady = true;
      } else if (code) {
        const { error } = await sb.auth.exchangeCodeForSession(code);
        if (!error) sessionReady = true;
      } else if (tokenHash) {
        const { error } = await sb.auth.verifyOtp({ token_hash: tokenHash, type: 'recovery' });
        if (!error) sessionReady = true;
      } else {
        const { data } = await sb.auth.getSession();
        if (data && data.session) sessionReady = true;
      }
    } catch (_) {}
    if (!sessionReady) {
      msg.style.color = '#fbbf24';
      msg.textContent = 'Open this page from the latest Reset Password email link (each link works once).';
    }
  }
  initRecoverySession();

  document.getElementById('btn').addEventListener('click', async () => {
    const pw = document.getElementById('pw').value;
    if (pw.length < 6) { msg.style.color = '#fda4af'; msg.textContent = 'Password must be at least 6 characters.'; return; }
    msg.style.color = '#94a3b8'; msg.textContent = 'Updating...';
    const { error } = await sb.auth.updateUser({ password: pw });
    if (error) {
      msg.style.color = '#fda4af';
      msg.textContent = error.message;
    } else {
      msg.style.color = '#00f5d4';
      msg.textContent = 'Password updated! Now go back to Snake World and Sign In with your new password.';
    }
  });
</script>
</body>
</html>`);
    return;
  }
  if (req.url === '/health' || req.url === '/') {
    let humans = 0;
    for (const r of rooms.values()) {
      for (const s of r.snakes.values()) if (!s.isBot && s.alive) humans++;
    }
    res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
    res.end(JSON.stringify({ ok: true, rooms: rooms.size, onlinePlayers: humans }));
    return;
  }
  res.writeHead(404);
  res.end('Not found');
});

const wss = new WebSocketServer({ server });

wss.on('connection', (ws, req) => {
  const queuedMessages = [];
  let authReady = false;
  let userId = null;
  let isGuestConn = false;
  const clientIp = getClientIp(req);
  let currentRoom = null;
  let playerSnake = null;

  function handleClientMessage(raw) {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }

    function spawnIntoRoom(room, joinMsg) {
      currentRoom = room;
      playerSnake = createSnakeEntity(currentRoom, {
        id: userId,
        userId,
        ws,
        name: makeUniqueRoomName(currentRoom, joinMsg.username, userId),
        isBot: false,
        level: joinMsg.level,
        tier: joinMsg.tier,
        tierColor: joinMsg.tierColor,
        colors: joinMsg.colors
      });
      currentRoom.snakes.set(userId, playerSnake);
      ws.send(JSON.stringify({
        type: 'joined',
        roomCode: currentRoom.code,
        mode: currentRoom.mode,
        arenaRadius: currentRoom.arenaRadius,
        playerId: userId,
        x: Math.round(playerSnake.x),
        y: Math.round(playerSnake.y),
        maxPlayers: currentRoom.code === 'PUBLIC-1' ? MAX_LIVE_PLAYERS : 24,
        foods: getNearbyFoods(currentRoom, playerSnake.x, playerSnake.y)
      }));
    }

    if (msg.type === 'join') {
      removeFromQueue(userId);
      if (currentRoom && playerSnake) {
        currentRoom.snakes.delete(playerSnake.id);
        if (currentRoom.code === 'PUBLIC-1') promoteNextQueuedPlayer(currentRoom);
      }
      const mode = msg.mode === 'friends' ? 'friends' : 'public';
      const roomCode = mode === 'friends' ? (msg.roomCode || `FRIENDS-${userId.slice(0, 6).toUpperCase()}`) : 'PUBLIC-1';
      const targetRoom = getOrCreateRoom(roomCode, mode);

      // Capacity limit for PUBLIC-1: queue excess players while they play Warmup Bots (with hard queue cap)
      if (targetRoom.code === 'PUBLIC-1' && countAliveHumans(targetRoom) >= MAX_LIVE_PLAYERS) {
        if (liveQueue.length >= MAX_LIVE_QUEUE) {
          ws.send(JSON.stringify({ type: 'error', message: 'Live Arena and queue are currently full. Please retry shortly.' }));
          return;
        }
        liveQueue.push({
          ws,
          userId,
          username: msg.username,
          colors: msg.colors,
          spawnNow: room => spawnIntoRoom(room, msg)
        });
        broadcastQueuePositions(targetRoom);
        return;
      }

      spawnIntoRoom(targetRoom, msg);
      return;
    }

    if (msg.type === 'chat' && currentRoom && playerSnake) {
      const now = Date.now();
      if (now - (playerSnake.lastChatAt || 0) < 900) return;
      const body = String(msg.body || '').replace(/[<>]/g, '').trim().slice(0, 160);
      if (!body) return;
      playerSnake.lastChatAt = now;
      const chatPacket = JSON.stringify({
        type: 'chat',
        id: 'ws_' + now + '_' + Math.random().toString(36).slice(2, 6),
        senderId: userId,
        senderName: playerSnake.name,
        body,
        ts: now
      });
      for (const s of currentRoom.snakes.values()) {
        if (!s.isBot && s.ws && s.ws.readyState === 1) {
          s.ws.send(chatPacket);
        }
      }
      return;
    }

    if (msg.type === 'client_hit' && currentRoom && playerSnake && playerSnake.alive && playerSnake.spawnShield <= 0) {
      const kind = msg.kind === 'border' ? 'border' : 'snake';
      if (kind === 'border') {
        const distWall = currentRoom.arenaRadius - Math.hypot(playerSnake.x, playerSnake.y);
        if (distWall < 95) {
          eliminateSnake(currentRoom, playerSnake, null, 'Hit the neon arena border');
        }
      } else if (msg.killerId) {
        const killer = currentRoom.snakes.get(String(msg.killerId));
        if (killer && killer !== playerSnake && killer.alive && killer.spawnShield <= 0) {
          eliminateSnake(currentRoom, playerSnake, killer, `Eliminated by ${killer.name}`);
        }
      }
      return;
    }

    if (msg.type === 'input' && playerSnake && playerSnake.alive) {
      const ang = Number(msg.angle);
      if (Number.isFinite(ang)) playerSnake.targetAngle = ang;
      playerSnake.wantBoost = !!msg.boost;
    }
  }

  ws.on('message', raw => {
    if (!authReady) {
      if (queuedMessages.length < 10) queuedMessages.push(raw);
      return;
    }
    handleClientMessage(raw);
  });

  ws.on('close', () => {
    if (isGuestConn) {
      const cur = (guestIpActive.get(clientIp) || 1) - 1;
      if (cur <= 0) guestIpActive.delete(clientIp);
      else guestIpActive.set(clientIp, cur);
    }
    if (userId) {
      removeFromQueue(userId);
      if (activeSessions.get(userId) === ws) activeSessions.delete(userId);
    }
    if (currentRoom && playerSnake) {
      const leftRoom = currentRoom;
      const leftId = playerSnake.id;
      // Only remove if this exact snake instance is still the active one (prevents old socket deleting a Replay snake!)
      if (leftRoom.snakes.get(leftId) === playerSnake) {
        leftRoom.snakes.delete(leftId);
        const purgePkt = JSON.stringify({ type: 'chat_purge', userId: leftId });
        for (const other of leftRoom.snakes.values()) {
          if (!other.isBot && other.ws && other.ws.readyState === 1) other.ws.send(purgePkt);
        }
        if (leftRoom.code === 'PUBLIC-1') promoteNextQueuedPlayer(leftRoom);
      }
    } else if (rooms.has('PUBLIC-1')) {
      broadcastQueuePositions(rooms.get('PUBLIC-1'));
    }
  });

  (async () => {
    try {
      const u = new URL(req.url, `http://${req.headers.host}`);
      const token = u.searchParams.get('token') || '';
      const guest = u.searchParams.get('guest') || '';
      let auth;
      if (token) {
        auth = await verifySupabaseToken(token);
      } else if (guest) {
        auth = verifyGuestSession(guest, clientIp);
        isGuestConn = true;
        guestIpActive.set(clientIp, (guestIpActive.get(clientIp) || 0) + 1);
      } else {
        throw new Error('Missing access token or guest id');
      }
      if (ws.readyState !== 1) return;
      userId = auth.userId;
      authReady = true;

      // Enforce single active session per authenticated account
      const existing = activeSessions.get(userId);
      if (existing && existing !== ws && existing.readyState === 1) {
        existing.close(4009, 'Signed in from another tab or device');
      }
      activeSessions.set(userId, ws);

      ws.send(JSON.stringify({ type: 'connected', userId }));
      while (queuedMessages.length) {
        handleClientMessage(queuedMessages.shift());
      }
    } catch (err) {
      console.warn('[WS Auth Failed]', err && err.message ? err.message : err);
      setTimeout(() => {
        if (ws.readyState === 1) ws.close(4001, 'Unauthorized: valid Supabase session required');
      }, 50);
    }
  })();
});

server.listen(PORT, () => {
  console.log(`Snake World authoritative WebSocket server listening on port ${PORT}`);
});
