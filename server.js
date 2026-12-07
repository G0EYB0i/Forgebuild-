
const express = require("express");
const http = require("http");
const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
const { Server } = require("socket.io");

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.static("public"));

const W = 180;
const H = 90;
const TILE = 32;
const TREE_REGROW_TIME = 60000;

// --------------------------------------------------
// ACCOUNT STORAGE
// Render: set DATA_DIR=/var/data and attach a disk.
// Local testing: saves go into the "data" folder.
// --------------------------------------------------

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "data");
const DATABASE_FILE = path.join(DATA_DIR, "accounts.json");

fs.mkdirSync(DATA_DIR, { recursive: true });

let accounts = {};

try {
  if (fs.existsSync(DATABASE_FILE)) {
    accounts = JSON.parse(fs.readFileSync(DATABASE_FILE, "utf8"));
  }
} catch (error) {
  console.error("Could not load account database:", error);
  accounts = {};
}

function saveDatabase() {
  const temporaryFile = DATABASE_FILE + ".tmp";
  fs.writeFileSync(temporaryFile, JSON.stringify(accounts, null, 2));
  fs.renameSync(temporaryFile, DATABASE_FILE);
}

function normalizeUsername(name) {
  return String(name || "").trim().toLowerCase();
}

function validUsername(name) {
  return /^[a-zA-Z0-9_]{3,16}$/.test(name);
}

function hashPassword(password, salt) {
  return crypto.scryptSync(password, salt, 64).toString("hex");
}

function safeCharacter(character) {
  if (!character || typeof character !== "object") {
    return {
      skin: "#f1c27d",
      shirt: "#3977c3",
      pants: "#35445c",
      hair: "#493323"
    };
  }

  const allowedColors = [
    "#f1c27d", "#e0ac69", "#8d5524", "#ffdbac",
    "#3977c3", "#d94c4c", "#55a66b", "#a66bd9",
    "#35445c", "#252525", "#493323", "#d6b36a",
    "#ffffff", "#111111"
  ];

  const pick = (value, fallback) =>
    allowedColors.includes(value) ? value : fallback;

  return {
    skin: pick(character.skin, "#f1c27d"),
    shirt: pick(character.shirt, "#3977c3"),
    pants: pick(character.pants, "#35445c"),
    hair: pick(character.hair, "#493323")
  };
}

function cleanSlots(slots, maxSlots) {
  if (!Array.isArray(slots)) return [];

  return slots.slice(0, maxSlots).map(slot => {
    if (!slot || typeof slot !== "object") return null;

    const item = String(slot.item || "");
    const count = Math.floor(Number(slot.count));

    if (!/^[a-zA-Z0-9_]{1,32}$/.test(item)) return null;
    if (!Number.isFinite(count) || count < 1) return null;

    return {
      item,
      count: Math.min(count, 999)
    };
  });
}

// --------------------------------------------------
// WORLD GENERATION
// --------------------------------------------------

function generateWorld() {
  return Array.from({ length: H }, (_, y) =>
    Array.from({ length: W }, (_, x) => {
      const surface = 27 + Math.floor(
        Math.sin(x * 0.11) * 3 + Math.sin(x * 0.037) * 5
      );

      if (y < surface) return 0;
      if (y === surface) return 1;
      if (y < surface + 5) return Math.random() < 0.12 ? 3 : 2;
      if (y > H - 5) return 5;

      const r = Math.random();
      return r < 0.035 ? 4 : r < 0.10 ? 3 : 2;
    })
  );
}

const world = generateWorld();
const trees = [];
let nextTreeId = 1;

function createTree(x, surfaceY, height) {
  return { id: nextTreeId++, x, y: surfaceY, height };
}

function generateTrees() {
  for (let x = 5; x < W - 5; x++) {
    if (Math.random() > 0.075) continue;

    let surfaceY = -1;

    for (let y = 1; y < H; y++) {
      if (world[y][x] === 1) {
        surfaceY = y;
        break;
      }
    }

    if (surfaceY < 1) continue;
    if (trees.some(tree => Math.abs(tree.x - x) < 4)) continue;

    trees.push(
      createTree(x, surfaceY, 3 + Math.floor(Math.random() * 3))
    );
  }
}

generateTrees();

// --------------------------------------------------
// GAME DATA
// --------------------------------------------------

const players = {};
const drops = [];
const structures = {};

const clamp = (n, a, b) => Math.max(a, Math.min(b, n));

function makeDrop(x, y, item, amount) {
  return {
    id: `${Date.now()}-${crypto.randomBytes(5).toString("hex")}`,
    x,
    y,
    item,
    amount
  };
}

function scheduleTreeRegrowth(x, y, height) {
  setTimeout(() => {
    if (world[y]?.[x] !== 1) return;
    if (trees.some(tree => Math.abs(tree.x - x) < 4)) return;

    const tree = createTree(x, y, height);
    trees.push(tree);
    io.emit("treeGrow", tree);
  }, TREE_REGROW_TIME);
}

// --------------------------------------------------
// CONNECTIONS
// --------------------------------------------------

io.on("connection", socket => {

  // ----------------------------------------------
  // REGISTER ACCOUNT
  // ----------------------------------------------

  socket.on("account:register", data => {
    if (!data) return;

    const username = String(data.username || "").trim();
    const normalized = normalizeUsername(username);
    const password = String(data.password || "");

    if (!validUsername(username)) {
      socket.emit("account:result", {
        ok: false,
        message: "Username must be 3–16 letters, numbers, or underscores."
      });
      return;
    }

    if (password.length < 6 || password.length > 128) {
      socket.emit("account:result", {
        ok: false,
        message: "Password must be between 6 and 128 characters."
      });
      return;
    }

    if (accounts[normalized]) {
      socket.emit("account:result", {
        ok: false,
        message: "That username is already taken."
      });
      return;
    }

    const salt = crypto.randomBytes(16).toString("hex");

    accounts[normalized] = {
      username,
      salt,
      passwordHash: hashPassword(password, salt),
      save: {
        inventory: [],
        hotbar: [],
        selected: 0,
        character: safeCharacter(null)
      }
    };

    saveDatabase();

    socket.data.accountUsername = normalized;

    socket.emit("account:result", {
      ok: true,
      message: "Account created!",
      username,
      save: accounts[normalized].save
    });
  });

  // ----------------------------------------------
  // LOGIN ACCOUNT
  // ----------------------------------------------

  socket.on("account:login", data => {
    if (!data) return;

    const normalized = normalizeUsername(data.username);
    const password = String(data.password || "");
    const account = accounts[normalized];

    if (!account || password.length > 128) {
      socket.emit("account:result", {
        ok: false,
        message: "Incorrect username or password."
      });
      return;
    }

    const attemptedHash = hashPassword(password, account.salt);

    const savedHash = Buffer.from(account.passwordHash, "hex");
    const newHash = Buffer.from(attemptedHash, "hex");

    if (
      savedHash.length !== newHash.length ||
      !crypto.timingSafeEqual(savedHash, newHash)
    ) {
      socket.emit("account:result", {
        ok: false,
        message: "Incorrect username or password."
      });
      return;
    }

    socket.data.accountUsername = normalized;

    socket.emit("account:result", {
      ok: true,
      message: "Login successful!",
      username: account.username,
      save: account.save || {
        inventory: [],
        hotbar: [],
        selected: 0,
        character: safeCharacter(null)
      }
    });
  });

  // ----------------------------------------------
  // SAVE PLAYER INVENTORY AND CHARACTER
  // ----------------------------------------------

  socket.on("savePlayerData", data => {
    const username = socket.data.accountUsername;
    if (!username || !accounts[username] || !data) return;

    accounts[username].save = {
      inventory: cleanSlots(data.inventory, 40),
      hotbar: cleanSlots(data.hotbar, 8),
      selected: clamp(Math.floor(Number(data.selected) || 0), 0, 7),
      character: safeCharacter(data.character)
    };

    saveDatabase();

    socket.emit("savePlayerResult", {
      ok: true,
      message: "Progress saved."
    });
  });

  // ----------------------------------------------
  // JOIN WORLD
  // ----------------------------------------------

  socket.on("join", data => {
    if (players[socket.id]) return;

    const accountName = socket.data.accountUsername;
    const account = accountName ? accounts[accountName] : null;

    const rawName =
      typeof data === "object" && data !== null
        ? data.name
        : data;

    const name = account
      ? account.username
      : String(rawName || "Wanderer").trim().slice(0, 16);

    const character =
      account
        ? safeCharacter(account.save?.character)
        : safeCharacter(null);

    const surfaceX = 8 + Math.floor(Math.random() * 8);
    let surfaceY = 18;

    for (let y = 0; y < H; y++) {
      if (world[y][surfaceX] !== 0) {
        surfaceY = y;
        break;
      }
    }

    players[socket.id] = {
      id: socket.id,
      name: name || "Wanderer",
      x: 120 + Math.random() * 100,
      y: surfaceY * TILE - 30,
      vx: 0,
      vy: 0,
      facing: 1,
      color: character.shirt,
      character
    };

    socket.emit("init", {
      id: socket.id,
      world,
      players,
      drops,
      structures,
      trees,
      W,
      H,
      savedData: account?.save || null
    });

    socket.broadcast.emit("playerJoin", players[socket.id]);
  });

  // ----------------------------------------------
  // PLAYER MOVEMENT
  // ----------------------------------------------

  socket.on("move", p => {
    const me = players[socket.id];
    if (!me || !p) return;

    me.x = clamp(Number(p.x) || me.x, 0, W * TILE);
    me.y = clamp(Number(p.y) || me.y, 0, H * TILE);
    me.vx = Number(p.vx) || 0;
    me.vy = Number(p.vy) || 0;
    me.facing = p.facing < 0 ? -1 : 1;

    io.emit("playerMove", me);
  });

  // ----------------------------------------------
  // BREAK BLOCKS
  // Tile 8 = wood
  // Tile 9 = planks
  // ----------------------------------------------

  socket.on("break", p => {
    const me = players[socket.id];
    if (!me || !p) return;

    const x = Math.floor(Number(p.x));
    const y = Math.floor(Number(p.y));

    if (
      x < 0 || x >= W ||
      y < 0 || y >= H ||
      !world[y][x]
    ) return;

    const distance = Math.hypot(
      x * TILE + TILE / 2 - (me.x + 12),
      y * TILE + TILE / 2 - (me.y + 15)
    );

    if (distance > 190) return;

    const tile = world[y][x];
    if (tile === 5) return;

    world[y][x] = 0;

    const item =
      tile === 1 ? "grass" :
      tile === 2 ? "dirt" :
      tile === 3 ? "stone" :
      tile === 4 ? "copper_ore" :
      tile === 8 ? "wood" :
      tile === 9 ? "planks" :
      "stone";

    const drop = makeDrop(
      x * TILE + 12,
      y * TILE + 12,
      item,
      1
    );

    drops.push(drop);

    io.emit("tileUpdate", {
      x,
      y,
      tile: 0,
      drop
    });
  });

  // ----------------------------------------------
  // CHOP TREES
  // Trees drop wood AND fiber.
  // ----------------------------------------------

  socket.on("breakTree", id => {
    const me = players[socket.id];
    if (!me) return;

    const index = trees.findIndex(
      tree => tree.id === Number(id)
    );

    if (index < 0) return;

    const tree = trees[index];

    const treeCenterX = tree.x * TILE + TILE / 2;
    const treeCenterY = tree.y * TILE - (tree.height * TILE) / 2;

    const distance = Math.hypot(
      me.x + 12 - treeCenterX,
      me.y + 15 - treeCenterY
    );

    if (distance > 190) return;

    trees.splice(index, 1);

    const woodDrop = makeDrop(
      tree.x * TILE + TILE / 2,
      tree.y * TILE - 10,
      "wood",
      4 + Math.floor(Math.random() * 4)
    );

    const fiberDrop = makeDrop(
      tree.x * TILE + TILE / 2 + 18,
      tree.y * TILE - 18,
      "fiber",
      2 + Math.floor(Math.random() * 3)
    );

    drops.push(woodDrop, fiberDrop);

    io.emit("treeRemove", tree.id);
    io.emit("newDrop", woodDrop);
    io.emit("newDrop", fiberDrop);

    scheduleTreeRegrowth(tree.x, tree.y, tree.height);
  });

  // ----------------------------------------------
  // PLACE BLOCKS
  // Tile 9 is placeable planks.
  // ----------------------------------------------

  socket.on("place", p => {
    if (!p) return;

    const x = Math.floor(Number(p.x));
    const y = Math.floor(Number(p.y));
    const tile = Number(p.tile);

    if (
      x < 0 || x >= W ||
      y < 0 || y >= H ||
      world[y][x] !== 0 ||
      ![1, 2, 3, 6, 7, 8, 9].includes(tile)
    ) return;

    if (structures[`${x},${y}`]) return;

    world[y][x] = tile;

    io.emit("tileUpdate", { x, y, tile });
  });

  // ----------------------------------------------
  // PICK UP DROPS
  // ----------------------------------------------

  socket.on("dropPickup", id => {
    const me = players[socket.id];
    if (!me) return;

    const index = drops.findIndex(drop => drop.id === id);
    if (index < 0) return;

    const drop = drops[index];

    const distance = Math.hypot(
      drop.x - (me.x + 12),
      drop.y - (me.y + 15)
    );

    if (distance > 70) return;

    drops.splice(index, 1);

    io.emit("dropRemove", id);

    socket.emit("picked", {
      item: drop.item,
      amount: drop.amount || 1
    });
  });

  // ----------------------------------------------
  // PLACE STRUCTURES
  // ----------------------------------------------

  socket.on("structure", s => {
    const me = players[socket.id];
    if (!me || !s) return;

    const allowed = [
      "campfire",
      "build_table",
      "lantern",
      "wind_totem",
      "workbench"
    ];

    if (!allowed.includes(s.kind)) return;

    const x = Math.floor(Number(s.x));
    const y = Math.floor(Number(s.y));

    if (x < 0 || x >= W || y < 0 || y >= H) return;

    if (
      Math.hypot(
        me.x + 12 - (x * TILE + 16),
        me.y + 15 - (y * TILE + 16)
      ) > 190
    ) return;

    const key = `${x},${y}`;

    if (world[y][x] !== 0 || structures[key]) return;

    const overlapsPlayer =
      x * TILE < me.x + 24 &&
      (x + 1) * TILE > me.x &&
      y * TILE < me.y + 30 &&
      (y + 1) * TILE > me.y;

    if (overlapsPlayer) return;

    structures[key] = {
      kind: s.kind,
      x,
      y
    };

    io.emit("structureUpdate", {
      key,
      value: structures[key]
    });
  });

  // ----------------------------------------------
  // DISCONNECT
  // ----------------------------------------------

  socket.on("disconnect", () => {
    delete players[socket.id];
    io.emit("playerLeave", socket.id);
  });
});

// --------------------------------------------------
// START SERVER
// --------------------------------------------------

const PORT = process.env.PORT || 3000;

server.listen(PORT, () => {
  console.log(`Forgebuild running on port ${PORT}`);
});
