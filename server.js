'use strict';

/* ============================================================
   oimingle — server
   Serves the static app, runs the WebSocket signalling channel
   and pairs strangers by shared interests.
   No dependencies: Node's http + crypto only.

   Run:  node server.js [port]     (default 3000)
   ============================================================ */

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const ROOT = __dirname;
const PORT = Number(process.argv[2] || process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';

const STATIC_FILES = new Set(['/', '/index.html', '/styles.css', '/app.js']);
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
};
const MAX_MESSAGE_BYTES = 512 * 1024;

/* ============================================================
   static files
   ============================================================ */

const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "media-src 'self' blob:",
  "connect-src 'self' ws: wss:",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');

function serveStatic(req, res) {
  const rawUrl = req.url || '/';
  const urlPath = rawUrl.split(/[?#]/)[0];
  if (!STATIC_FILES.has(urlPath)) {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('Not found');
    return;
  }
  const filePath = path.join(ROOT, urlPath === '/' ? 'index.html' : urlPath);
  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Could not read file');
      return;
    }
    // ?test=1 relaxes frame-ancestors so two peers can sit in one page
    // (an iframe) for automated testing. Normal use is unaffected.
    const testMode = rawUrl.includes('test=1');
    const csp = testMode ? CSP.replace("frame-ancestors 'none'", "frame-ancestors *") : CSP;
    res.writeHead(200, {
      'content-type': MIME[path.extname(filePath)] || 'application/octet-stream',
      'content-security-policy': csp,
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      'cache-control': 'no-cache',
    });
    res.end(data);
  });
}

const server = http.createServer(serveStatic);

/* ============================================================
   websocket — RFC 6455 text frames
   ============================================================ */

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const sockets = new Set();
let socketSeq = 0;

server.on('upgrade', (req, socket) => {
  const key = req.headers['sec-websocket-key'];
  const upgrade = String(req.headers.upgrade || '').toLowerCase();
  if (upgrade !== 'websocket' || !key) {
    socket.destroy();
    return;
  }

  const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      'Sec-WebSocket-Accept: ' + accept + '\r\n\r\n'
  );
  socket.setNoDelay(true);

  const client = {
    seq: ++socketSeq,
    id: makeId(),
    socket,
    buffer: Buffer.alloc(0),
    fragments: null,
    closed: false,
    alive: true,
    interests: new Set(),
    conn: null,   // { id, peer }
    queueKey: null,
  };

  clients.set(client.id, client);
  sockets.add(client);
  sendJson(client, { type: 'welcome', id: client.id });

  socket.on('data', (chunk) => readChunks(client, chunk));
  socket.on('close', () => dropClient(client));
  socket.on('error', () => dropClient(client));
  socket.on('end', () => dropClient(client));
});

const clients = new Map(); // session id -> client

function readChunks(client, chunk) {
  if (client.closed) return;
  client.buffer = client.buffer.length ? Buffer.concat([client.buffer, chunk]) : chunk;

  for (;;) {
    const frame = readFrame(client.buffer);
    if (frame === null) return;
    if (frame.op === -1) { // protocol violation / oversize
      dropClient(client);
      return;
    }
    client.buffer = client.buffer.subarray(frame.total);

    if (frame.op === 0x8) { // close
      sendFrame(client, 0x8, Buffer.alloc(0));
      dropClient(client);
      return;
    }
    if (frame.op === 0x9) { // ping
      sendFrame(client, 0xA, frame.payload);
      continue;
    }
    if (frame.op === 0xA) { // pong
      client.alive = true;
      continue;
    }

    // data frames: 0x1 text, 0x2 binary, 0x0 continuation
    if (frame.op === 0x2) continue; // binary isn't used
    let payload = frame.payload;
    if (frame.op === 0x0) {
      if (!client.fragments) continue;
      payload = Buffer.concat([client.fragments, payload]);
    }
    if (!frame.fin) {
      client.fragments = payload;
      continue;
    }
    client.fragments = null;
    if (payload.length > MAX_MESSAGE_BYTES) continue;
    handleMessage(client, payload.toString('utf8'));
  }
}

/** null: need more data. {op:-1}: bad frame. */
function readFrame(buf) {
  if (buf.length < 2) return null;
  const b0 = buf[0];
  const b1 = buf[1];
  const fin = (b0 & 0x80) !== 0;
  const op = b0 & 0x0f;
  const masked = (b1 & 0x80) !== 0;
  let len = b1 & 0x7f;
  let offset = 2;

  if (len === 126) {
    if (buf.length < 4) return null;
    len = buf.readUInt16BE(2);
    offset = 4;
  } else if (len === 127) {
    if (buf.length < 10) return null;
    const big = buf.readBigUInt64BE(2);
    if (big > BigInt(MAX_MESSAGE_BYTES)) return { op: -1 };
    len = Number(big);
    offset = 10;
  }

  if (len > MAX_MESSAGE_BYTES) return { op: -1 };
  if (!masked) return { op: -1 };
  if (buf.length < offset + 4 + len) return null;

  const mask = buf.subarray(offset, offset + 4);
  offset += 4;
  const payload = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i++) payload[i] = buf[offset + i] ^ mask[i & 3];
  return { fin, op, payload, total: offset + len };
}

function sendFrame(client, op, payload) {
  if (client.closed || client.socket.destroyed) return;
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.allocUnsafe(4);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  header[0] = 0x80 | op;
  try {
    client.socket.write(Buffer.concat([header, payload]));
  } catch {
    dropClient(client);
  }
}

function sendJson(client, obj) {
  if (!client || client.closed) return;
  sendFrame(client, 0x1, Buffer.from(JSON.stringify(obj), 'utf8'));
}

function dropClient(client) {
  if (client.closed) return;
  client.closed = true;
  clients.delete(client.id);
  sockets.delete(client);
  detach(client);
  try { client.socket.destroy(); } catch {}
}

/* ============================================================
   helpers
   ============================================================ */

function makeId() {
  return crypto.randomBytes(9).toString('base64url');
}

function log(msg) {
  console.log(`[${new Date().toISOString().slice(11, 19)}] ${msg}`);
}

function parseInterests(input) {
  const out = new Set();
  if (typeof input !== 'string') return out;
  // "music, gaming / chess" -> music, gaming, chess. Single words stay whole.
  for (const raw of input.toLowerCase().split(/[,;/|]+/)) {
    const cleaned = raw.trim().replace(/\s+/g, ' ').slice(0, 32).replace(/[^\p{L}\p{N} _-]+/gu, '');
    const word = cleaned.trim();
    if (word) out.add(word);
    if (out.size >= 8) break;
  }
  return out;
}

function interestsText(set) {
  return set && set.size ? [...set].join(', ') : '';
}

function queueKeyOf(interests) {
  return interests.size ? [...interests].sort().join(',') : '';
}

/* ============================================================
   matching
   ============================================================ */

function waitingClients() {
  const list = [];
  for (const c of clients.values()) if (c.queueKey !== null) list.push(c);
  return list;
}

/** Prefer an exact interest-set match, then any shared tag, then anyone. */
function findPartner(me) {
  let shared = null;
  let fallback = null;
  for (const other of waitingClients()) {
    if (other === me) continue;
    if (!fallback) fallback = other;
    if (shared) continue;
    if (me.interests.size) {
      for (const tag of me.interests) {
        if (other.interests.has(tag)) { shared = other; break; }
      }
    }
  }
  return shared || fallback;
}

function pair(a, b) {
  const connId = makeId();
  a.conn = { id: connId, peer: b.id };
  b.conn = { id: connId, peer: a.id };
  a.queueKey = null;
  b.queueKey = null;

  const shared = [...a.interests].filter((tag) => b.interests.has(tag));
  const aTag = interestsText(a.interests);
  const bTag = interestsText(b.interests);
  const aFirst = a.id < b.id; // lower id offers, so exactly one side starts

  sendJson(a, {
    type: 'matched',
    connId,
    self: a.id,
    peer: b.id,
    initiator: aFirst,
    interests: { self: aTag, partner: bTag },
    partner: { interests: bTag },
    shared,
  });
  sendJson(b, {
    type: 'matched',
    connId,
    self: b.id,
    peer: a.id,
    initiator: !aFirst,
    interests: { self: bTag, partner: aTag },
    partner: { interests: aTag },
    shared,
  });

  log(`paired ${a.id.slice(0, 6)} + ${b.id.slice(0, 6)}` + (shared.length ? ` on [${shared.join(', ')}]` : ' randomly'));
}

/** Detach from any current partner, telling the partner we're gone. */
function detach(client) {
  const conn = client.conn;
  client.conn = null;
  if (!conn) return;
  const peer = clients.get(conn.peer);
  if (!peer) return;
  const peerConn = peer.conn;
  peer.conn = null;
  if (peerConn && peerConn.id === conn.id) {
    sendJson(peer, { type: 'peer-left', connId: conn.id });
  }
}

function enqueue(client) {
  detach(client);
  client.queueKey = queueKeyOf(client.interests);

  const partner = findPartner(client);
  if (partner) {
    pair(client, partner);
  } else {
    sendJson(client, { type: 'waiting' });
  }
}

/* ============================================================
   messages
   ============================================================ */

function handleMessage(client, text) {
  let msg;
  try {
    msg = JSON.parse(text);
  } catch {
    return;
  }
  if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string') return;

  switch (msg.type) {
    case 'hello':
    case 'next':
      client.interests = parseInterests(msg.interests);
      enqueue(client);
      break;

    case 'leave':
      detach(client);
      client.queueKey = null;
      break;

    case 'signal': {
      if (!client.conn) return;
      const peer = clients.get(client.conn.peer);
      if (!peer || !peer.conn) return;
      sendJson(peer, { type: 'signal', connId: client.conn.id, data: msg.data });
      break;
    }

    case 'report':
      if (!client.conn) return;
      log(`REPORT conn=${client.conn.id} from=${client.id.slice(0, 6)} peer=${client.conn.peer.slice(0, 6)} at=${new Date().toISOString()}`);
      break;

    default:
      break;
  }
}

/* ============================================================
   keep-alive: drop sockets that stop answering pings
   ============================================================ */

setInterval(() => {
  for (const client of sockets) {
    if (!client.alive) {
      dropClient(client);
      continue;
    }
    client.alive = false;
    sendFrame(client, 0x9, Buffer.alloc(0));
  }
}, 30000).unref?.();

/* ============================================================
   go
   ============================================================ */

server.listen(PORT, HOST, () => {
  const shown = HOST === '0.0.0.0' ? 'localhost' : HOST;
  console.log(`\n  oimingle  →  http://${shown}:${PORT}\n`);
  console.log('  Ctrl+C to stop.\n');
});

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`\n  Port ${PORT} is already in use. Try: node server.js ${PORT + 1}\n`);
  } else {
    console.error(err);
  }
  process.exit(1);
});
