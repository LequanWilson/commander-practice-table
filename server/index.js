#!/usr/bin/env node
/**
 * The local server: static files, a WebSocket game channel, and a
 * disk-caching proxy for card art.
 *
 *   npm start                 # http://localhost:3000 plus your LAN address
 *   PORT=4000 npm start
 *
 * Run it on one machine; everyone at the table opens the LAN URL on their own
 * device and takes a seat.
 */

import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';

import { getCardPool } from '../engine/cardpool.js';
import { seedSubtypes } from '../engine/cards/effects.js';
import { Room } from './room.js';
import '../engine/cards/index.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLIENT_DIR = path.join(ROOT, 'client');
// Card art is many small files. On a filesystem with large allocation blocks
// (this project's volume is exFAT with 1 MB blocks) a 100 KB image occupies a
// whole block, so point the cache somewhere else with CARD_IMAGE_CACHE.
const IMAGE_CACHE = process.env.CARD_IMAGE_CACHE
  ? path.resolve(process.env.CARD_IMAGE_CACHE)
  : path.join(ROOT, 'data', 'images');
const PORT = Number(process.env.PORT ?? 3000);
const UA = 'CardGameMagic/0.1 (local commander practice app)';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

const pool = await getCardPool();
seedSubtypes(pool);
await fsp.mkdir(IMAGE_CACHE, { recursive: true });

const room = new Room({ pool, code: 'table' });

// ------------------------------------------------------------ http server ---

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host ?? 'localhost'}`);

    if (url.pathname === '/api/health') {
      return json(res, 200, { ok: true, cards: pool.size, started: Boolean(room.game) });
    }
    if (url.pathname === '/api/card') {
      const card = pool.get(url.searchParams.get('name') ?? '');
      return card ? json(res, 200, card) : json(res, 404, { error: 'not found' });
    }
    if (url.pathname === '/api/search') {
      const results = pool.search(url.searchParams.get('q') ?? '', 15);
      return json(res, 200, results.map((c) => ({ name: c.name, type_line: c.type_line, image_small: c.image_small })));
    }
    if (url.pathname === '/img') {
      return serveCardImage(url, res);
    }
    return serveStatic(url.pathname, res);
  } catch (err) {
    console.error('request failed:', err);
    json(res, 500, { error: err.message });
  }
});

function json(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(payload) });
  res.end(payload);
}

async function serveStatic(pathname, res) {
  const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const filePath = path.join(CLIENT_DIR, rel);
  // Never serve outside the client directory.
  if (!filePath.startsWith(CLIENT_DIR)) {
    res.writeHead(403).end('forbidden');
    return;
  }
  try {
    const data = await fsp.readFile(filePath);
    const type = MIME[path.extname(filePath).toLowerCase()] ?? 'application/octet-stream';
    res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-cache' });
    res.end(data);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain' }).end('not found');
  }
}

/**
 * Card art, cached on disk after the first fetch so repeat games are instant
 * and work offline. Images are addressed by the card's Scryfall id.
 */
async function serveCardImage(url, res) {
  const id = url.searchParams.get('id');
  const size = url.searchParams.get('size') === 'small' ? 'small' : 'normal';
  if (!id || !/^[a-f0-9-]{8,40}$/i.test(id)) {
    res.writeHead(400, { 'Content-Type': 'text/plain' }).end('bad id');
    return;
  }

  const cached = path.join(IMAGE_CACHE, `${id}-${size}.jpg`);
  if (fs.existsSync(cached)) {
    res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'public, max-age=31536000, immutable' });
    fs.createReadStream(cached).pipe(res);
    return;
  }

  // Scryfall serves images by id directly, which saves us a lookup.
  const remote = `https://api.scryfall.com/cards/${id}?format=image&version=${size}`;
  try {
    const upstream = await fetch(remote, { headers: { 'User-Agent': UA }, redirect: 'follow' });
    if (!upstream.ok) {
      res.writeHead(502, { 'Content-Type': 'text/plain' }).end('image unavailable');
      return;
    }
    const buffer = Buffer.from(await upstream.arrayBuffer());
    // Write to a temp name first so a killed process can't leave a partial file.
    await fsp.writeFile(`${cached}.tmp`, buffer);
    await fsp.rename(`${cached}.tmp`, cached);
    res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'public, max-age=31536000, immutable' });
    res.end(buffer);
  } catch (err) {
    res.writeHead(502, { 'Content-Type': 'text/plain' }).end(`image fetch failed: ${err.message}`);
  }
}

// --------------------------------------------------------------- websocket ---

const wss = new WebSocketServer({ server, perMessageDeflate: true });

wss.on('connection', (socket) => {
  const client = room.addClient((payload) => {
    if (socket.readyState === socket.OPEN) {
      socket.send(JSON.stringify(payload));
    }
  });

  client.send({
    t: 'welcome',
    clientId: client.id,
    cards: pool.size,
    lobby: room.lobbyState(client.id),
    chat: room.chatHistory(),
  });
  if (room.game) room.flush();

  socket.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return client.send({ t: 'error', message: 'malformed message' });
    }
    handle(client, msg);
  });

  socket.on('close', () => room.removeClient(client.id));
  socket.on('error', () => room.removeClient(client.id));
});

function handle(client, msg) {
  const fail = (error) => client.send({ t: 'error', message: error, context: msg.t });

  switch (msg.t) {
    case 'setName': {
      const result = room.setName(client.id, msg.name);
      if (!result.ok) return fail(result.error);
      return;
    }
    case 'takeSeat': {
      const result = room.takeSeat(client.id, Number(msg.seat), { name: msg.name, token: msg.token });
      if (!result.ok) return fail(result.error);
      client.send({ t: 'seated', seat: result.seat, token: result.token, name: result.name });
      if (room.game) room.flush();
      return;
    }
    case 'leaveSeat': {
      const result = room.leaveSeat(client.id);
      if (!result.ok) return fail(result.error);
      return;
    }
    case 'loadDeck': {
      const result = room.loadDeck(client.id, msg.text ?? '');
      if (!result.ok) return fail(result.error);
      client.send({ t: 'deckReport', report: result.report });
      return;
    }
    case 'loadStarterDeck': {
      const result = room.loadStarterDeck(client.id, { commander: msg.commander, basic: msg.basic });
      if (!result.ok) return fail(result.error);
      client.send({ t: 'deckReport', report: result.report });
      return;
    }
    case 'addBot': {
      const result = room.addBot(client.id, Number(msg.seat), { deckText: msg.text ?? null });
      if (!result.ok) return fail(result.error);
      return;
    }
    case 'removeBot': {
      const result = room.removeBot(client.id, Number(msg.seat));
      if (!result.ok) return fail(result.error);
      return;
    }
    case 'start': {
      const result = room.start(client.id);
      if (!result.ok) return fail(result.error);
      return;
    }
    case 'action': {
      const result = room.submit(client.id, msg.response ?? {});
      if (!result.ok) return fail(result.error);
      return;
    }
    case 'concede': {
      const result = room.concede(client.id);
      if (!result.ok) return fail(result.error);
      return;
    }
    case 'reset': {
      const result = room.reset(client.id);
      if (!result.ok) return fail(result.error);
      return;
    }
    case 'stops': {
      const result = room.setStops(client.id, msg.keys);
      if (!result.ok) return fail(result.error);
      client.send({ t: 'stops', keys: result.stops });
      return;
    }
    case 'setting': {
      const result = room.setSetting(client.id, msg.key, msg.value);
      if (!result.ok) return fail(result.error);
      return;
    }
    case 'chat':
      return room.postChat(client.id, msg.text);
    case 'resync':
      client.send({ t: 'lobby', state: room.lobbyState(client.id) });
      if (room.game) room.flush();
      return;
    case 'ping':
      return client.send({ t: 'pong' });
    default:
      return fail(`unknown message type: ${msg.t}`);
  }
}

// -------------------------------------------------------------- listening ---

/** Every non-loopback IPv4 address, so players know which URL to open. */
function lanAddresses() {
  const out = [];
  for (const entries of Object.values(os.networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.family === 'IPv4' && !entry.internal) out.push(entry.address);
    }
  }
  return out;
}

server.listen(PORT, '0.0.0.0', () => {
  const addresses = lanAddresses();
  console.log('');
  console.log(`  Commander practice table is running (${pool.size} cards loaded)`);
  console.log(`  Card art cache: ${IMAGE_CACHE}`);
  console.log('');
  console.log(`  On this machine:  http://localhost:${PORT}`);
  for (const address of addresses) {
    console.log(`  For your friends: http://${address}:${PORT}`);
  }
  if (addresses.length === 0) {
    console.log('  (no LAN address found -- only this machine can connect)');
  }
  console.log('');
  console.log('  Up to 4 players. Each opens the link, takes a seat, pastes a Moxfield');
  console.log('  export, and the host presses Start.');
  console.log('');
});

process.on('SIGINT', () => {
  console.log('\nshutting down');
  wss.close();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 500);
});
