import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { WebSocket, WebSocketServer } from 'ws';
import { RoomManager, isValidRoomCode } from './rooms.js';

const SIGNAL_TYPES = new Set(['offer', 'answer', 'ice']);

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

function handleHttpRequest(request, response) {
  const requestUrl = new URL(request.url ?? '/', 'http://localhost');
  if (request.method === 'GET' && requestUrl.pathname === '/health') {
    response.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
    response.end(JSON.stringify({ status: 'ok' }));
    return;
  }

  // Static-file serving can be added here when the public/ frontend exists.
  response.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify({ error: 'NOT_FOUND', message: 'Not found' }));
}

function handleClientMessage(socket, rawData, rooms) {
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

  if (message.type === 'create' || message.type === 'join') {
    if (!isValidRoomCode(message.roomCode)) {
      sendError(
        socket,
        'MALFORMED_ROOM_CODE',
        'Room code must be six uppercase characters from A-H, J-N, P-Z, or 2-9.',
      );
      return;
    }

    const result = message.type === 'create'
      ? rooms.create(message.roomCode, socket)
      : rooms.join(message.roomCode, socket);

    if (!result.ok) {
      const messages = {
        ROOM_EXISTS: 'That room code is already in use.',
        ROOM_NOT_FOUND: 'That room does not exist or has expired.',
        ROOM_FULL: 'That room already has two peers.',
        ALREADY_IN_ROOM: 'This connection is already in a room.',
      };
      sendError(socket, result.code, messages[result.code] ?? 'Unable to join room.');
      return;
    }

    sendJson(socket, { type: message.type === 'create' ? 'room-created' : 'room-joined', roomCode: result.roomCode });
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

export function createSignalingServer() {
  const rooms = new RoomManager();
  const server = createServer(handleHttpRequest);
  const webSocketServer = new WebSocketServer({ server, maxPayload: 64 * 1024 });

  webSocketServer.on('connection', (socket) => {
    socket.on('message', (rawData, isBinary) => {
      if (isBinary) {
        sendError(socket, 'INVALID_MESSAGE', 'Signaling messages must be JSON text.');
        return;
      }
      handleClientMessage(socket, rawData, rooms);
    });

    socket.on('close', () => {
      const removed = rooms.remove(socket);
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
