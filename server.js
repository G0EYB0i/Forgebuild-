const express = require("express");
const http = require("http");
const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
const { Server } = require("socket.io");

const app = express();
const server = http.createServer(app);
const io = new Server(server, { pingInterval: 25000, pingTimeout: 20000 });
app.use(express.json({ limit: "100kb" }));
app.use(express.static(path.join(__dirname, "public")));

const W = 180, H = 90, TILE = 32, TREE_REGROW_TIME = 60000;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "data");
const ACCOUNTS_FILE = path.join(DATA_DIR, "accounts.json");
fs.mkdirSync(DATA_DIR, { recursive: true });
let accounts = {};
try { accounts = JSON.parse(fs.readFileSync(ACCOUNTS_FILE, "utf8")); } catch (_) {}
const sessions = new Map();
function saveAccounts() {
  const tmp = ACCOUNTS_FILE + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(accounts));
  fs.renameSync(tmp, ACCOUNTS_FILE);
}
function cleanName(value) { return String(value || "").trim().slice(0, 16); }
function passwordHash(password, salt) {
  return crypto.scryptSync(password, salt, 64).toString("hex");
}
function validCredentials(username, password) {
  return typeof username === "string" && /^[a-zA-Z0-9_]{3,16}$/.test(username) &&
    typeof password === "string" && password.length >= 8 && password.length <= 128;
}
app.post("/api/register", (req, res) => {
  const { username, password } = req.body || {};
  if (!validCredentials(username, password)) return res.status(400).json({ error: "Use a 3–16 character username (letters, numbers, underscores) and a password of at least 8 characters." });
  const key = username.toLowerCase();
  if (accounts[key]) return res.status(409).json({ error: "That username is already taken." });
  const salt = crypto.randomBytes(16).toString("hex");
  accounts[key] = { username: cleanName(username), salt, passwordHash: passwordHash(password, salt), state: null };
  saveAccounts();
  const token = crypto.randomBytes(32).toString("hex");
  sessions.set(token, key);
  res.json({ token, username: accounts[key].username, state: accounts[key].state });
});
app.post("/api/login", (req, res) => {
  const { username, password } = req.body || {};
  if (typeof username !== "string" || typeof password !== "string") return res.status(400).json({ error: "Enter your username and password." });
  const key = username.toLowerCase();
  const account = accounts[key];
  if (!account) return res.status(401).json({ error: "Username or password is incorrect." });
  const actual = Buffer.from(passwordHash(password, account.salt), "hex");
  const expected = Buffer.from(account.passwordHash, "hex");
  if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) return res.status(401).json({ error: "Username or password is incorrect." });
  const token = crypto.randomBytes(32).toString("hex");
  sessions.set(token, key);
  res.json({ token, username: account.username, state: account.state || null });
});

function generateWorld() {
  return Array.from({ length: H }, (_, y) => Array.from({ length: W }, (_, x) => {
    const surface = 27 + Math.floor(Math.sin(x * 0.11) * 3 + Math.sin(x * 0.037) * 5);
    if (y < surface) return 0;
    if (y === surface) return 1;
    if (y < surface + 5) return Math.random() < 0.12 ? 3 : 2;
    if (y > H - 5) return 5;
    const r = Math.random();
    return r < 0.035 ? 4 : r < 0.10 ? 3 : 2;
  }));
}
const world = generateWorld();
const trees = [];
let nextTreeId = 1;
function createTree(x, y, height) { return { id: nextTreeId++, x, y, height }; }
function generateTrees() {
  for (let x = 5; x < W - 5; x++) {
    if (Math.random() > 0.075) continue;
    let surfaceY = -1;
    for (let y = 1; y < H; y++) if (world[y][x] === 1) { surfaceY = y; break; }
    if (surfaceY > 0 && !trees.some(t => Math.abs(t.x - x) < 4)) trees.push(createTree(x, surfaceY, 3 + Math.floor(Math.random() * 3)));
  }
}
generateTrees();
const players = Object.create(null), drops = [], structures = Object.create(null);
const clamp = (n, a, b) => Math.max(a, Math.min(b, n));
function validTile(x, y) { return Number.isInteger(x) && Number.isInteger(y) && x >= 0 && x < W && y >= 0 && y < H; }
function closeEnough(player, x, y, distance = 180) { return Math.hypot(x * TILE + 16 - (player.x + 12), y * TILE + 16 - (player.y + 15)) <= distance; }
function scheduleTreeRegrowth(x, y, height) {
  setTimeout(() => {
    if (world[y]?.[x] !== 1 || trees.some(t => Math.abs(t.x - x) < 4)) return;
    const tree = createTree(x, y, height); trees.push(tree); io.emit("treeGrow", tree);
  }, TREE_REGROW_TIME);
}

io.on("connection", socket => {
  socket.on("join", payload => {
    if (players[socket.id]) return;
    const token = typeof payload === "object" ? payload.token : "";
    const key = sessions.get(token);
    if (!key || !accounts[key]) { socket.emit("auth:error", "Please log in again."); return; }
    const account = accounts[key];
    const saved = account.state || {};
    const look = payload.look || saved.look || {};
    let x = Number.isFinite(saved.x) ? saved.x : (8 + Math.floor(Math.random() * 10)) * TILE;
    let y = Number.isFinite(saved.y) ? saved.y : 350;
    if (!Number.isFinite(saved.y)) {
      const column = Math.floor(x / TILE);
      for (let row = 1; row < H; row++) {
        if (world[row][column] === 1) { y = row * TILE - 30; break; }
      }
    }
    x = clamp(x, 0, W * TILE - 24); y = clamp(y, 0, H * TILE - 30);
    socket.accountKey = key;
    const player = { id: socket.id, username: account.username, name: account.username, x, y, vx: 0, vy: 0, facing: 1, look };
    players[socket.id] = player;
    socket.emit("init", { id: socket.id, world, players, drops, structures, trees, W, H, savedState: saved });
    socket.broadcast.emit("playerJoin", player);
  });

  socket.on("move", p => {
    const me = players[socket.id]; if (!me || !p) return;
    me.x = clamp(Number(p.x) || me.x, 0, W * TILE - 24);
    me.y = clamp(Number(p.y) || me.y, 0, H * TILE - 30);
    me.vx = clamp(Number(p.vx) || 0, -900, 900); me.vy = clamp(Number(p.vy) || 0, -900, 900);
    me.facing = p.facing < 0 ? -1 : 1;
    if (p.look && typeof p.look === "object") me.look = p.look;
    socket.broadcast.emit("playerMove", me);
  });

  socket.on("break", p => {
    const me = players[socket.id]; if (!me || !p) return;
    const x = Math.floor(Number(p.x)), y = Math.floor(Number(p.y));
    if (!validTile(x, y) || !closeEnough(me, x, y, 180)) return;
    const tile = world[y][x]; if (!tile || tile === 5) return;
    world[y][x] = 0;
    const item = tile === 1 ? "grass" : tile === 2 ? "dirt" : tile === 3 ? "stone" : tile === 4 ? "copper_ore" : tile === 8 ? "wood" : tile === 9 ? "plank" : "stone";
    const drop = { id: `${Date.now()}-${Math.random()}`, x: x * TILE + 16, y: y * TILE + 16, item, amount: 1 };
    drops.push(drop); io.emit("tileUpdate", { x, y, tile: 0, drop });
  });

  socket.on("breakTree", id => {
    const me = players[socket.id]; if (!me) return;
    const index = trees.findIndex(t => t.id === Number(id)); if (index < 0) return;
    const tree = trees[index];
    const centerX = tree.x * TILE + 16, centerY = tree.y * TILE - tree.height * TILE / 2;
    if (Math.hypot(me.x + 12 - centerX, me.y + 15 - centerY) > 190) return;
    trees.splice(index, 1);
    const drop = { id: `${Date.now()}-${Math.random()}`, x: centerX, y: tree.y * TILE - 10, item: "wood", amount: 4 + Math.floor(Math.random() * 4) };
    drops.push(drop); io.emit("treeRemove", tree.id); io.emit("newDrop", drop);
    scheduleTreeRegrowth(tree.x, tree.y, tree.height);
  });

  socket.on("place", p => {
    const me = players[socket.id]; if (!me || !p) return;
    const x = Math.floor(Number(p.x)), y = Math.floor(Number(p.y)), tile = Number(p.tile);
    if (!validTile(x, y) || world[y][x] !== 0 || ![1, 2, 3, 6, 7, 8, 9].includes(tile) || structures[`${x},${y}`]) return;
    if (!closeEnough(me, x, y, 170)) return;
    world[y][x] = tile; io.emit("tileUpdate", { x, y, tile });
  });

  socket.on("dropPickup", id => {
    const me = players[socket.id]; if (!me || typeof id !== "string") return;
    const index = drops.findIndex(d => d.id === id); if (index < 0) return;
    const drop = drops[index];
    if (Math.hypot(drop.x - (me.x + 12), drop.y - (me.y + 15)) > 65) return;
    drops.splice(index, 1); io.emit("dropRemove", id);
    socket.emit("picked", { item: drop.item, amount: drop.amount || 1 });
  });

  socket.on("structure", p => {
    const me = players[socket.id]; if (!me || !p || !["campfire", "build_table", "workbench", "lantern", "wind_totem"].includes(p.kind)) return;
    const x = Math.floor(Number(p.x)), y = Math.floor(Number(p.y));
    if (!validTile(x, y) || !closeEnough(me, x, y, 170) || world[y][x] || structures[`${x},${y}`]) return;
    const key = `${x},${y}`; structures[key] = { kind: p.kind, x, y };
    io.emit("structureUpdate", { key, value: structures[key] });
  });

  socket.on("account:save", state => {
    const key = socket.accountKey;
    if (!key || !accounts[key] || !state || typeof state !== "object") return;
    const me = players[socket.id];
    const safe = {
      inventorySlots: Array.isArray(state.inventorySlots) ? state.inventorySlots.slice(0, 27) : [],
      hotbar: Array.isArray(state.hotbar) ? state.hotbar.slice(0, 8) : [],
      gear: state.gear && typeof state.gear === "object" ? state.gear : {},
      x: me?.x ?? Number(state.x) ?? 150,
      y: me?.y ?? Number(state.y) ?? 350,
      look: me?.look || state.look || {}
    };
    accounts[key].state = safe;
    saveAccounts();
  });

  socket.on("disconnect", () => {
    const me = players[socket.id]; if (!me) return;
    const key = socket.accountKey;
    if (key && accounts[key]) {
      if (!accounts[key].state) accounts[key].state = { inventorySlots: [], hotbar: [], gear: {} };
      accounts[key].state.x = me.x; accounts[key].state.y = me.y; accounts[key].state.look = me.look;
      saveAccounts();
    }
    delete players[socket.id]; io.emit("playerLeave", socket.id);
  });
});

app.get("/health", (_req, res) => res.json({ status: "online", players: Object.keys(players).length, world: `${W}x${H}` }));
const PORT = process.env.PORT || 3000;
server.listen(PORT, "0.0.0.0", () => console.log(`Forgebuild server listening on ${PORT}`));
