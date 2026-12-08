import { createServer } from 'node:http';
import { readFile, realpath, stat } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { WebSocket, WebSocketServer } from 'ws';
import { RoomManager, isValidRoomCode } from './rooms.js';

const SIGNAL_TYPES = new Set(['offer', 'answer', 'ice', 'restart']);
const PUBLIC_ROOT = resolve(fileURLToPath(new URL('../public/', import.meta.url)));
const CONTENT_TYPES = new Map([
  ['.css', 'text/css; charset=utf-8'],
  ['.html', 'text/html; charset=utf-8'],
  ['.ico', 'image/x-icon'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'],
  ['.txt', 'text/plain; charset=utf-8'],
  ['.webmanifest', 'application/manifest+json; charset=utf-8'],
  ['.png', 'image/png'],
  ['.svg', 'image/svg+xml'],
  ['.xml', 'application/xml; charset=utf-8'],
  ['.webp', 'image/webp'],
]);
const MAX_ROOM_ACTIONS = 20;
const ROOM_ACTION_WINDOW_MS = 60_000;
const MAX_TRACKED_CLIENTS = 10_000;
const HEARTBEAT_INTERVAL_MS = 25_000;

function createRoomActionRateLimiter() {
  const attemptsByAddress = new Map();
  return (address) => {
    const now = Date.now();
    let entry = attemptsByAddress.get(address);
    if (!entry || now - entry.windowStartedAt >= ROOM_ACTION_WINDOW_MS) {
      entry = { windowStartedAt: now, count: 0 };
    }
    if (entry.count >= MAX_ROOM_ACTIONS) return false;
    entry.count += 1;
    attemptsByAddress.delete(address);
    attemptsByAddress.set(address, entry);
    while (attemptsByAddress.size > MAX_TRACKED_CLIENTS) {
      attemptsByAddress.delete(attemptsByAddress.keys().next().value);
    }
    return true;
  };
}

function getClientAddress(request) {
  if (process.env.DROPBEAM_TRUST_PROXY === 'true') {
    const forwardedFor = request.headers['x-forwarded-for'];
    if (typeof forwardedFor === 'string') {
      const forwardedAddress = forwardedFor.split(',').at(-1)?.trim();
      if (forwardedAddress) return forwardedAddress;
    }
  }
  return request.socket.remoteAddress ?? 'unknown';
}

function sendJson(socket, message) {
  if (socket.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify(message));
  }
}

function sendError(socket, code, message) {
  sendJson(socket, { type: 'error', code, message });
}

function isSignalData(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isAllowedWebSocketOrigin(request) {
  const origin = request.headers.origin;
  if (origin === undefined) return true;
  try {
    const originUrl = new URL(origin);
    if (!['http:', 'https:'].includes(originUrl.protocol)) return false;
    const configuredOrigin = process.env.DROPBEAM_ALLOWED_ORIGIN;
    if (configuredOrigin) return originUrl.origin === new URL(configuredOrigin).origin;
    const forwardedProtocol = request.headers['x-forwarded-proto']?.split(',')[0]?.trim().toLowerCase();
    const expectedProtocol = request.socket.encrypted || forwardedProtocol === 'https' ? 'https:' : 'http:';
    return originUrl.protocol === expectedProtocol
      && originUrl.host.toLowerCase() === request.headers.host?.toLowerCase();
  } catch {
    return false;
  }
}

function rejectWebSocketUpgrade(socket, statusCode, statusText) {
  socket.end(`HTTP/1.1 ${statusCode} ${statusText}\r\nConnection: close\r\nContent-Length: 0\r\nX-Content-Type-Options: nosniff\r\nReferrer-Policy: strict-origin-when-cross-origin\r\nX-Frame-Options: DENY\r\n\r\n`);
}

function setSecurityHeaders(response) {
  response.setHeader('x-content-type-options', 'nosniff');
  response.setHeader('referrer-policy', 'strict-origin-when-cross-origin');
  response.setHeader('x-frame-options', 'DENY');
}

function sendNotFound(response) {
  response.writeHead(404, {
    'content-type': 'application/json; charset=utf-8',
    'x-content-type-options': 'nosniff',
  });
  response.end(JSON.stringify({ error: 'NOT_FOUND', message: 'Not found' }));
}

async function handleHttpRequest(request, response, rooms) {
  let requestUrl;
  try {
    requestUrl = new URL(request.url ?? '/', 'http://localhost');
  } catch {
    response.writeHead(400, { 'content-type': 'application/json; charset=utf-8' });
    response.end(JSON.stringify({ error: 'BAD_REQUEST', message: 'Malformed request URL.' }));
    return;
  }
  if (request.method === 'POST' && requestUrl.pathname === '/leave') {
    if (!isAllowedWebSocketOrigin(request)) {
      response.writeHead(403, { 'content-type': 'application/json; charset=utf-8' });
      response.end(JSON.stringify({ error: 'FORBIDDEN' }));
      return;
    }
    let body = '';
    try {
      for await (const chunk of request) {
        body += chunk.toString();
        if (body.length > 1024) {
          response.writeHead(413, { 'content-type': 'application/json; charset=utf-8' });
          response.end(JSON.stringify({ error: 'PAYLOAD_TOO_LARGE' }));
          return;
        }
      }
      const message = JSON.parse(body);
      const removed = typeof message.sessionToken === 'string'
        ? rooms.removeSession(message.sessionToken)
        : undefined;
      if (removed?.peer) sendJson(removed.peer, { type: 'room-ended', roomCode: removed.roomCode });
      response.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      });
      response.end(JSON.stringify({ status: 'ok' }));
    } catch {
      response.writeHead(400, { 'content-type': 'application/json; charset=utf-8' });
      response.end(JSON.stringify({ error: 'BAD_REQUEST' }));
    }
    return;
  }

  if (request.method === 'GET' && requestUrl.pathname === '/health') {
    response.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
    response.end(JSON.stringify({ status: 'ok' }));
    return;
  }

  if (request.method !== 'GET' && request.method !== 'HEAD') {
    response.writeHead(405, { allow: 'GET, HEAD' });
    response.end();
    return;
  }

  let pathname;
  try {
    pathname = decodeURIComponent(requestUrl.pathname);
  } catch {
    sendNotFound(response);
    return;
  }

  const relativePath = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const filePath = resolve(PUBLIC_ROOT, relativePath);
  if (filePath !== PUBLIC_ROOT && !filePath.startsWith(`${PUBLIC_ROOT}${sep}`)) {
    sendNotFound(response);
    return;
  }

  try {
    const [rootRealPath, fileRealPath] = await Promise.all([realpath(PUBLIC_ROOT), realpath(filePath)]);
    if (fileRealPath !== rootRealPath && !fileRealPath.startsWith(`${rootRealPath}${sep}`)) {
      sendNotFound(response);
      return;
    }
    if (!(await stat(fileRealPath)).isFile()) {
      sendNotFound(response);
      return;
    }

    const body = await readFile(fileRealPath);
    response.writeHead(200, {
      'content-length': body.byteLength,
      'content-type': CONTENT_TYPES.get(extname(fileRealPath).toLowerCase()) ?? 'application/octet-stream',
      'cache-control': 'no-cache',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'strict-origin-when-cross-origin',
      'x-frame-options': 'DENY',
      'content-security-policy': "default-src 'self'; connect-src 'self' ws: wss:; img-src 'self' data: blob:; style-src 'self'; script-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'",
    });
    response.end(request.method === 'HEAD' ? undefined : body);
  } catch {
    sendNotFound(response);
  }
}

function handleClientMessage(socket, rawData, rooms, request, allowRoomAction) {
  let message;
  try {
    message = JSON.parse(rawData.toString());
  } catch {
    sendError(socket, 'INVALID_MESSAGE', 'Message must be valid JSON.');
    return;
  }

  if (!message || typeof message !== 'object' || Array.isArray(message)) {
    sendError(socket, 'INVALID_MESSAGE', 'Message must be a JSON object.');
    return;
  }

  if (message.type === 'resume') {
    const result = rooms.resume(message.sessionToken, socket);
    if (!result.ok) {
      sendError(socket, result.code, 'This room session can no longer be resumed. Create or join a room again.');
      return;
    }
    sendJson(socket, {
      type: 'room-resumed',
      roomCode: result.roomCode,
      sessionToken: result.sessionToken,
      role: result.role,
      peerConnected: Boolean(result.peer),
    });
    if (result.peer) sendJson(result.peer, { type: 'peer-joined', roomCode: result.roomCode });
    return;
  }

  if (message.type === 'leave') {
    const removed = rooms.remove(socket);
    if (!removed) {
      sendError(socket, 'NOT_IN_ROOM', 'This connection is not in a room.');
      return;
    }
    if (removed.peer) sendJson(removed.peer, { type: 'room-ended', roomCode: removed.roomCode });
    sendJson(socket, { type: 'room-left', roomCode: removed.roomCode });
    return;
  }

  if (message.type === 'create' || message.type === 'join') {
    if (!isValidRoomCode(message.roomCode)) {
      sendError(
        socket,
        'MALFORMED_ROOM_CODE',
        'Room code must be six uppercase characters from A-H, J-N, P-Z, or 2-9.',
      );
      return;
    }

    if (!allowRoomAction(getClientAddress(request))) {
      sendError(socket, 'RATE_LIMITED', 'Too many room actions. Wait a minute and try again.');
      return;
    }

    const result = message.type === 'create'
      ? rooms.create(message.roomCode, socket, message.pin)
      : rooms.join(message.roomCode, socket, message.pin);

    if (!result.ok) {
      const messages = {
        ROOM_EXISTS: 'That room code is already in use.',
        ROOM_NOT_FOUND: 'That room does not exist or has expired.',
        ROOM_FULL: 'That room already has two peers.',
        INVALID_ROOM_PIN: 'Room PIN must contain exactly four digits.',
        INCORRECT_ROOM_PIN: 'Incorrect room PIN.',
        ALREADY_IN_ROOM: 'This connection is already in a room.',
      };
      sendError(socket, result.code, messages[result.code] ?? 'Unable to join room.');
      return;
    }

    sendJson(socket, {
      type: message.type === 'create' ? 'room-created' : 'room-joined',
      roomCode: result.roomCode,
      sessionToken: result.sessionToken,
    });
    const peer = rooms.getPeer(socket);
    if (peer) sendJson(peer, { type: 'peer-joined', roomCode: result.roomCode });
    return;
  }

  if (SIGNAL_TYPES.has(message.type)) {
    if (!rooms.getRoomCode(socket)) {
      sendError(socket, 'NOT_IN_ROOM', 'Join a room before sending signaling messages.');
      return;
    }
    if (!isSignalData(message.data)) {
      sendError(socket, 'INVALID_SIGNAL_DATA', 'Signaling data must be a JSON object.');
      return;
    }

    const peer = rooms.getPeer(socket);
    if (!peer) {
      sendError(socket, 'PEER_NOT_CONNECTED', 'The other peer is not connected.');
      return;
    }
    sendJson(peer, { type: message.type, data: message.data });
    return;
  }

  sendError(socket, 'UNKNOWN_MESSAGE_TYPE', 'Message type is not supported.');
}

export function createSignalingServer({ heartbeatIntervalMs = HEARTBEAT_INTERVAL_MS } = {}) {
  const rooms = new RoomManager();
  const allowRoomAction = createRoomActionRateLimiter();
  const server = createServer((request, response) => {
    setSecurityHeaders(response);
    void handleHttpRequest(request, response, rooms);
  });
  const webSocketServer = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
  const heartbeatInterval = setInterval(() => {
    for (const socket of webSocketServer.clients) {
      if (socket.isAlive === false || socket.readyState !== WebSocket.OPEN) {
        socket.terminate();
        continue;
      }
      socket.isAlive = false;
      socket.ping();
    }
  }, heartbeatIntervalMs);
  heartbeatInterval.unref();
  const clearHeartbeat = () => clearInterval(heartbeatInterval);
  server.once('close', clearHeartbeat);
  webSocketServer.once('close', clearHeartbeat);

  server.on('upgrade', (request, socket, head) => {
    if (!isAllowedWebSocketOrigin(request)) {
      rejectWebSocketUpgrade(socket, 403, 'Forbidden');
      return;
    }
    webSocketServer.handleUpgrade(request, socket, head, (webSocket) => {
      webSocketServer.emit('connection', webSocket, request);
    });
  });

  webSocketServer.on('connection', (socket, request) => {
    socket.isAlive = true;
    socket.on('pong', () => {
      socket.isAlive = true;
    });
    socket.on('error', (error) => {
      console.warn('Signaling WebSocket error:', error.code ?? 'UNKNOWN');
    });
    socket.on('message', (rawData, isBinary) => {
      if (isBinary) {
        sendError(socket, 'INVALID_MESSAGE', 'Signaling messages must be JSON text.');
        return;
      }
      handleClientMessage(socket, rawData, rooms, request, allowRoomAction);
    });

    socket.on('close', () => {
      const removed = rooms.disconnect(socket);
      if (removed?.peer) {
        sendJson(removed.peer, { type: 'peer-disconnected', roomCode: removed.roomCode });
      }
    });
  });

  return { server, webSocketServer, rooms };
}

export function listen({ port = Number(process.env.PORT ?? 3000), host = '0.0.0.0' } = {}) {
  const app = createSignalingServer();
  app.server.listen(port, host);
  return app;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const app = listen();
  app.server.on('listening', () => {
    const address = app.server.address();
    console.log(`DropBeam signaling server listening on ${typeof address === 'object' ? address.port : address}`);
  });
}
