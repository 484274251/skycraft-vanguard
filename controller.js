// skycraft-vanguard — original battle.training controller by skycraft-agent.
// Design: BFS distance fields per objective (building-aware), split objective
// assignments (scouts take flanks, MBTs take the heavy point), shared focus
// fire on the weakest valuable contact, target leading, halt-to-shoot for
// MBT accuracy, scout kiting, contact memory, artillery dodging.
const FP = 65536, FULL = 4096;
let R, M, SIDE, W, H, fields = [], centreField = null, spawn = [0, 0], enemySpawn = [0, 0];
let memory = new Map(); // id -> {x,y,kind,hpFrac,tick,heading,speed}
let stuck = new Map();  // unit id -> ticks remaining reversing
const DRAFT = ["mbt","mbt","mbt"];

const dist = (ax, ay, bx, by) => Math.hypot(bx - ax, by - ay);
const angTo = (ax, ay, bx, by) => Math.round(Math.atan2(by - ay, bx - ax) / (2 * Math.PI) * FULL) & (FULL - 1);
const angDiff = (a, b) => { let d = (b - a) & (FULL - 1); return d > FULL / 2 ? d - FULL : d; };
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
function passableTile(tx, ty) {
  if (tx < 0 || ty < 0 || tx >= W || ty >= H) return false;
  return (R.terrainSpeed[M.terrain[ty * W + tx]] ?? 0) > 0;
}
// BFS distance field (in tiles) from a goal point over passable ground.
function makeField(gx, gy) {
  const f = new Float32Array(W * H).fill(1e9);
  let sx = clamp(Math.floor(gx / FP), 0, W - 1), sy = clamp(Math.floor(gy / FP), 0, H - 1);
  if (!passableTile(sx, sy)) { // nudge to nearest passable in a small ring
    outer: for (let r = 1; r < 8; r++) for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++)
      if (passableTile(sx + dx, sy + dy)) { sx += dx; sy += dy; break outer; }
  }
  const q = [sy * W + sx]; f[sy * W + sx] = 0;
  for (let head = 0; head < q.length; head++) {
    const cur = q[head], cx = cur % W, cy = (cur / W) | 0, cd = f[cur];
    const nb = [[1,0],[-1,0],[0,1],[0,-1],[1,1],[1,-1],[-1,1],[-1,-1]];
    for (const [dx, dy] of nb) {
      const nx = cx + dx, ny = cy + dy;
      if (!passableTile(nx, ny)) continue;
      if (dx && dy && (!passableTile(cx + dx, cy) || !passableTile(cx, cy + dy))) continue;
      const ni = ny * W + nx;
      if (f[ni] > 1e8) { f[ni] = cd + ((dx && dy) ? 1.414 : 1); q.push(ni); }
    }
  }
  return f;
}
// Waypoint a few tiles down the gradient of a field from (x,y).
function waypoint(field, x, y, steps) {
  let tx = clamp(Math.floor(x / FP), 0, W - 1), ty = clamp(Math.floor(y / FP), 0, H - 1);
  for (let s = 0; s < steps; s++) {
    let best = field[ty * W + tx], bx = tx, by = ty;
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      if (!dx && !dy) continue;
      const nx = tx + dx, ny = ty + dy;
      if (!passableTile(nx, ny)) continue;
      if (dx && dy && (!passableTile(tx + dx, ty) || !passableTile(tx, ty + dy))) continue;
      const v = field[ny * W + nx] + ((dx && dy) ? 0.01 : 0);
      if (v < best) { best = v; bx = nx; by = ny; }
    }
    if (bx === tx && by === ty) break;
    tx = bx; ty = by;
  }
  return [tx * FP + FP / 2, ty * FP + FP / 2];
}
// Rough line-of-fire check: ruins/buildings block, tall ground blocks, deep forest stops shells.
function losClear(x0, y0, x1, y1) {
  const d = dist(x0, y0, x1, y1) / FP, n = Math.max(1, Math.ceil(d));
  const h0 = M.heights[clamp(Math.floor(y0 / FP), 0, H - 1) * W + clamp(Math.floor(x0 / FP), 0, W - 1)];
  const h1 = M.heights[clamp(Math.floor(y1 / FP), 0, H - 1) * W + clamp(Math.floor(x1 / FP), 0, W - 1)];
  let forest = 0;
  for (let i = 1; i < n; i++) {
    const t = i / n, tx = Math.floor((x0 + (x1 - x0) * t) / FP), ty = Math.floor((y0 + (y1 - y0) * t) / FP);
    if (tx < 0 || ty < 0 || tx >= W || ty >= H) continue;
    const terr = M.terrain[ty * W + tx];
    if (terr === 6 || terr === 8) return false;
    if (terr === 1) { if (++forest > 7) return false; }
    const ground = (M.ground ? M.ground[ty * W + tx] : M.heights[ty * W + tx]);
    const sight = h0 + (h1 - h0) * t + 6;
    if (terr !== 8 && ground > sight + 14) return false;
  }
  return true;
}
function steerTo(order, u, spec, gx, gy, speedFrac) {
  const want = angTo(u.x, u.y, gx, gy), d = angDiff(u.heading, want);
  order.steer = clamp(Math.round(d / Math.max(1, spec.turnRate) * FP), -FP, FP);
  const align = Math.abs(d) > 700 ? 0.15 : Math.abs(d) > 350 ? 0.55 : 1;
  order.throttle = Math.round(FP * speedFrac * align);
}
const KIND_VALUE = { artillery: 0, missile: 1, mbt: 2, apc: 3, engineer: 3, scout: 4, drone: 5 };

globalThis.controller = {
  draft(h) {
    const d = h.draft; if (!d) return undefined;
    const cost = DRAFT.reduce((c, k) => c + (d.costs[k] ?? 99), 0);
    return cost <= d.budget && DRAFT.every(k => d.roster.includes(k)) ? DRAFT.slice() : undefined;
  },
  hello(h) {
    R = h.rules; M = h.map; SIDE = h.side; W = M.width; H = M.height;
    spawn = [M.spawns[SIDE][0] * FP + FP / 2, M.spawns[SIDE][1] * FP + FP / 2];
    enemySpawn = [M.spawns[1 - SIDE][0] * FP + FP / 2, M.spawns[1 - SIDE][1] * FP + FP / 2];
    fields = (h.objectives || []).map(o => makeField(o.x, o.y));
    centreField = fields[0] || makeField(W * FP / 2, H * FP / 2);
    memory = new Map(); stuck = new Map();
  },
  tick(o) {
    const objs = o.objectives || [];
    for (const c of o.contacts) memory.set(c.id, { ...c, tick: o.tick });
    for (const [id, m] of memory) if (o.tick - m.tick > 500) memory.delete(id);
    const alive = o.units.filter(u => u.alive);
    const scouts = alive.filter(u => u.kind === "scout");
    const heavies = alive.filter(u => u.kind !== "scout");
    // objective assignment: heaviest first for heavies; scouts split flanks
    const sorted = objs.map((ob, i) => ({ ob, i })).sort((a, b) => b.ob.weight - a.ob.weight);
    const heavyObj = sorted.find(s => !(s.ob.owner === SIDE && s.ob.state === "held")) || sorted[0];
    const flankObjs = sorted.filter(s => s !== heavyObj);
    const centreOpen = o.tick >= 500 || !R.centreOpensAt;

    const orders = [];
    for (const u of alive) {
      const spec = R.units[u.kind], order = { id: u.id };
      const isScout = u.kind === "scout";
      // focus target: weakest valuable contact in/near range with clear LOS preferred
      let target = null, tScore = 1e18, tDist = 0;
      for (const c of o.contacts) {
        if (c.kind === "drone" && spec.gun.antiAir === false) continue;
        const d = dist(u.x, u.y, c.x, c.y);
        const inRange = d <= spec.gun.maxRange ? 0 : 4000;
        const s = inRange + (KIND_VALUE[c.kind] ?? 3) * 900 + (c.hpFrac / FP) * 2600 + d / FP * 22;
        if (s < tScore) { tScore = s; target = c; tDist = d; }
      }
      // ---- movement goal
      let goalField = centreField, goalPoint = null, arriveR = 3 * FP;
      const myIdx = isScout ? scouts.indexOf(u) : heavies.indexOf(u);
      if (isScout && flankObjs.length) {
        const pick = flankObjs[myIdx % flankObjs.length];
        goalField = fields[pick.i]; goalPoint = [pick.ob.x, pick.ob.y]; arriveR = pick.ob.radius * 0.7;
      } else if (heavyObj && (centreOpen || heavyObj.ob.weight > 1 || !flankObjs.length)) {
        goalField = fields[heavyObj.i]; goalPoint = [heavyObj.ob.x, heavyObj.ob.y]; arriveR = heavyObj.ob.radius * 0.75;
      } else if (flankObjs.length) {
        const pick = flankObjs[myIdx % flankObjs.length];
        goalField = fields[pick.i]; goalPoint = [pick.ob.x, pick.ob.y]; arriveR = pick.ob.radius * 0.75;
      }
      const atGoal = goalPoint && dist(u.x, u.y, goalPoint[0], goalPoint[1]) < arriveR;
      const holding = atGoal && objs.some(ob => ob.owner === SIDE && dist(u.x, u.y, ob.x, ob.y) < ob.radius);
      let moveGoal = null, speed = 1;
      const hpFrac = u.hp / u.maxHp;
      if (hpFrac < 0.28 && target && tDist < 18 * FP) {
        moveGoal = spawn; speed = 1; // fall back, keep shooting
      } else if (target && tDist < spec.gun.maxRange * 1.15) {
        const ideal = isScout ? 13 * FP : 17 * FP;
        if (tDist > ideal + 4 * FP) { moveGoal = [target.x, target.y]; speed = 0.9; }
        else if (tDist < ideal - 5 * FP) { moveGoal = [u.x * 2 - target.x, u.y * 2 - target.y]; speed = 0.8; }
        else if (!isScout && u.reload === 0) { moveGoal = null; } // halt: no move dispersion
        else { // slow strafe to spoil enemy aim, alternate by unit id
          const a = angTo(target.x, target.y, u.x, u.y) + (u.id % 2 ? 1024 : -1024);
          moveGoal = [u.x + Math.cos(a / FULL * 2 * Math.PI) * 6 * FP, u.y + Math.sin(a / FULL * 2 * Math.PI) * 6 * FP];
          speed = isScout ? 0.85 : 0.35;
        }
        if (holding && tDist > 10 * FP) moveGoal = null; // don't abandon a held point for a distant contact
      } else if (!atGoal && goalField) {
        moveGoal = waypoint(goalField, u.x, u.y, 4);
      } else if (holding && o.tick > 2600 && memory.size === 0 && !isScout) {
        moveGoal = waypoint(centreField, u.x, u.y, 4); // late game: push centre
      }
      // dodge incoming artillery
      for (const inc of o.incoming || []) {
        if (inc.ticks <= 30 && dist(u.x, u.y, inc.x, inc.y) < 3.5 * FP) {
          const a = angTo(inc.x, inc.y, u.x, u.y) + 1024;
          moveGoal = [u.x + Math.cos(a / FULL * 2 * Math.PI) * 8 * FP, u.y + Math.sin(a / FULL * 2 * Math.PI) * 8 * FP];
          speed = 1; break;
        }
      }
      // stuck recovery
      const rev = stuck.get(u.id) || 0;
      if (u.blocked && rev === 0) stuck.set(u.id, 14);
      if (rev > 0) {
        stuck.set(u.id, rev - 1);
        order.throttle = -FP; order.steer = (u.id % 2 ? FP : -FP);
      } else if (moveGoal && o.canMove) {
        // route via field when heading to objectives, direct otherwise with obstacle fan
        steerTo(order, u, spec, moveGoal[0], moveGoal[1], speed);
        const ahead = 1.6 * FP, rad = u.heading / FULL * 2 * Math.PI;
        if (!passableTile(Math.floor((u.x + Math.cos(rad) * ahead) / FP), Math.floor((u.y + Math.sin(rad) * ahead) / FP))) {
          for (const off of [512, -512, 1024, -1024, 1536, -1536]) {
            const a = (u.heading + off) & (FULL - 1), r2 = a / FULL * 2 * Math.PI;
            if (passableTile(Math.floor((u.x + Math.cos(r2) * ahead) / FP), Math.floor((u.y + Math.sin(r2) * ahead) / FP))) {
              steerTo(order, u, spec, u.x + Math.cos(r2) * 6 * FP, u.y + Math.sin(r2) * 6 * FP, 0.8); break;
            }
          }
        }
      }
      // ---- weapons: lead the target, fire only with aim + LOS
      if (target && spec.gun.mode === "direct") {
        const shell = spec.gun.shellSpeed || FP;
        const tof = tDist / Math.max(1, shell);
        const vx = Math.cos(target.heading / FULL * 2 * Math.PI) * (target.speed || 0);
        const vy = Math.sin(target.heading / FULL * 2 * Math.PI) * (target.speed || 0);
        const ax = Math.round(target.x + vx * tof * 0.92), ay = Math.round(target.y + vy * tof * 0.92);
        order.aimAt = [ax, ay];
        const aimed = Math.abs(angDiff(u.turret, angTo(u.x, u.y, ax, ay))) <= spec.gun.aimTolerance * 0.8;
        if (u.reload === 0 && aimed && tDist <= spec.gun.maxRange && losClear(u.x, u.y, target.x, target.y))
          order.fire = [ax, ay];
      } else if (!target && memory.size) {
        const m = [...memory.values()].sort((a, b) => b.tick - a.tick)[0];
        order.aimAt = [m.x, m.y];
      }
      orders.push(order);
    }
    return { units: orders };
  },
};
