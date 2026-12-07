const express = require("express");
const http = require("http");
const { Server } = require("socket.io");

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.static("public"));

const W = 180;
const H = 90;
const TILE = 32;
const TREE_REGROW_TIME = 60000;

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

const players = {};
const drops = [];
const structures = {};

const clamp = (n, a, b) => Math.max(a, Math.min(b, n));

function scheduleTreeRegrowth(x, y, height) {
  setTimeout(() => {
    if (world[y]?.[x] !== 1) return;
    if (trees.some(tree => Math.abs(tree.x - x) < 4)) return;

    const tree = createTree(x, y, height);
    trees.push(tree);
    io.emit("treeGrow", tree);
  }, TREE_REGROW_TIME);
}

io.on("connection", socket => {
  socket.on("join", name => {
    if (players[socket.id]) return;

    players[socket.id] = {
      id: socket.id,
      name: String(name || "Wanderer").slice(0, 16),
      x: 120 + Math.random() * 100,
      y: 350,
      vx: 0,
      vy: 0,
      color: ["#7bdff2", "#f7aef8", "#b2f7a1", "#ffd670"][
        Math.floor(Math.random() * 4)
      ]
    };

    socket.emit("init", {
      id: socket.id,
      world,
      players,
      drops,
      structures,
      trees,
      W,
      H
    });

    socket.broadcast.emit("playerJoin", players[socket.id]);
  });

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

  socket.on("break", p => {
    if (!p) return;

    const x = Math.floor(Number(p.x));
    const y = Math.floor(Number(p.y));

    if (x < 0 || x >= W || y < 0 || y >= H || !world[y][x]) return;

    const tile = world[y][x];
    if (tile === 5) return;

    world[y][x] = 0;

    const item =
      tile === 1 ? "grass" :
      tile === 2 ? "dirt" :
      tile === 3 ? "stone" :
      tile === 4 ? "copper_ore" :
      tile === 8 ? "wood" :
      "stone";

    const drop = {
      id: `${Date.now()}-${Math.random()}`,
      x: x * TILE + 12,
      y: y * TILE + 12,
      item,
      amount: 1
    };

    drops.push(drop);
    io.emit("tileUpdate", { x, y, tile: 0, drop });
  });

  socket.on("breakTree", id => {
    const me = players[socket.id];
    if (!me) return;

    const index = trees.findIndex(tree => tree.id === Number(id));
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

    const woodDrop = {
      id: `${Date.now()}-${Math.random()}-wood`,
      x: tree.x * TILE + TILE / 2 - 10,
      y: tree.y * TILE - 10,
      item: "wood",
      amount: 4 + Math.floor(Math.random() * 4)
    };

    const fiberDrop = {
      id: `${Date.now()}-${Math.random()}-fiber`,
      x: tree.x * TILE + TILE / 2 + 12,
      y: tree.y * TILE - 10,
      item: "fiber",
      amount: 2 + Math.floor(Math.random() * 3)
    };

    drops.push(woodDrop, fiberDrop);

    io.emit("treeRemove", tree.id);
    io.emit("newDrop", woodDrop);
    io.emit("newDrop", fiberDrop);

    scheduleTreeRegrowth(tree.x, tree.y, tree.height);
  });

  socket.on("place", p => {
    if (!p) return;

    const x = Math.floor(Number(p.x));
    const y = Math.floor(Number(p.y));
    const tile = Number(p.tile);

    if (
      x < 0 || x >= W || y < 0 || y >= H ||
      world[y][x] !== 0 ||
      ![1, 2, 3, 6, 7, 8].includes(tile)
    ) return;

    if (structures[`${x},${y}`]) return;

    world[y][x] = tile;
    io.emit("tileUpdate", { x, y, tile });
  });

  socket.on("dropPickup", id => {
    const index = drops.findIndex(drop => drop.id === id);
    if (index < 0) return;

    const drop = drops.splice(index, 1)[0];

    io.emit("dropRemove", id);

    socket.emit("picked", {
      item: drop.item,
      amount: drop.amount || 1
    });
  });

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

  socket.on("disconnect", () => {
    delete players[socket.id];
    io.emit("playerLeave", socket.id);
  });
});

const PORT = process.env.PORT || 3000;

server.listen(PORT, () => {
  console.log(`Forgebuild running on port ${PORT}`);
});
