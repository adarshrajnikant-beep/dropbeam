import assert from 'node:assert/strict';
import { once } from 'node:events';
import { after, before, test } from 'node:test';
import WebSocket from 'ws';
import { RoomManager, isValidRoomCode } from '../server/rooms.js';
import { createSignalingServer } from '../server/index.js';

const ROOM = 'ABCD23';
const DUPLICATE_ROOM = 'BCDE23';
const RELAY_ROOM = 'CDEF23';
const CLEANUP_ROOM = 'DEFG23';
const RESUME_ROOM = 'EFGH23';

let app;
let baseUrl;
let wsUrl;
const clients = new Set();

async function connect(headers = {}) {
  const socket = new WebSocket(wsUrl, { headers });
  clients.add(socket);
  socket.on('close', () => clients.delete(socket));
  socket.__pendingMessages = [];
  socket.__messageWaiters = [];
  socket.on('message', (data) => {
    try {
      const message = JSON.parse(data.toString());
      const waiter = socket.__messageWaiters.shift();
      if (waiter) waiter.resolve(message);
      else socket.__pendingMessages.push(message);
    } catch {
      // Signaling responses are expected to be JSON.
    }
  });
  socket.on('close', () => {
    for (const waiter of socket.__messageWaiters.splice(0)) {
      waiter.reject(new Error('Socket closed before receiving a message'));
    }
  });
  await once(socket, 'open');
  return socket;
}

function nextMessage(socket) {
  if (socket.__pendingMessages.length) return Promise.resolve(socket.__pendingMessages.shift());
  return new Promise((resolve, reject) => {
    socket.__messageWaiters.push({ resolve, reject });
  });
}

async function closeClient(socket) {
  if (socket.readyState === WebSocket.CLOSED) return;
  const closed = once(socket, 'close');
  socket.close();
  await closed;
}

before(async () => {
  app = createSignalingServer();
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  const address = app.server.address();
  baseUrl = `http://127.0.0.1:${address.port}`;
  wsUrl = `ws://127.0.0.1:${address.port}`;
});

after(async () => {
  await Promise.all([...clients].map(closeClient));
  await new Promise((resolve, reject) => {
    app.webSocketServer.close((error) => error ? reject(error) : resolve());
    app.server.close();
  });
});

test('room manager validates codes and supports create, join, peer lookup, and removal', () => {
  const rooms = new RoomManager();
  const first = {};
  const second = {};

  assert.equal(isValidRoomCode(ROOM), true);
  assert.equal(isValidRoomCode('ABCI23'), false);
  assert.deepEqual(rooms.create('abc123', first), { ok: false, code: 'MALFORMED_ROOM_CODE' });
  const created = rooms.create(ROOM, first);
  const joined = rooms.join(ROOM, second);
  assert.equal(created.ok, true);
  assert.equal(joined.ok, true);
  assert.match(created.sessionToken, /^[0-9a-f-]{36}$/);
  assert.match(joined.sessionToken, /^[0-9a-f-]{36}$/);
  assert.equal(rooms.getPeer(first), second);
  assert.equal(rooms.getPeer(second), first);
  assert.deepEqual(rooms.remove(first), { roomCode: ROOM, peer: second });
  assert.equal(rooms.hasRoom(ROOM), false);
  assert.equal(rooms.getRoomCode(second), undefined);
});

test('a disconnected room peer can resume its reserved slot without admitting a third peer', () => {
  const rooms = new RoomManager();
  const first = {};
  const second = {};
  const reconnect = {};
  const third = {};
  const created = rooms.create(ROOM, first);
  const joined = rooms.join(ROOM, second);
  assert.deepEqual(rooms.disconnect(second), { roomCode: ROOM, peer: first });
  assert.equal(rooms.getRoomCode(first), ROOM);
  assert.equal(rooms.join(ROOM, third).code, 'ROOM_FULL');
  const resumed = rooms.resume(joined.sessionToken, reconnect);
  assert.equal(resumed.ok, true);
  assert.equal(resumed.roomCode, ROOM);
  assert.equal(resumed.role, 'joiner');
  assert.equal(resumed.peer, first);
  assert.equal(rooms.getPeer(reconnect), first);
  assert.ok(created.sessionToken);
});

test('room PINs are optional, accept the correct four digits, and reject incorrect digits', () => {
  const rooms = new RoomManager();
  const pinnedPeer = {};
  const wrongPeer = {};
  const correctPeer = {};
  const openPeer = {};
  const openJoiner = {};
  assert.equal(rooms.create(ROOM, pinnedPeer, '4821').ok, true);
  assert.equal(rooms.join(ROOM, wrongPeer, '1111').code, 'INCORRECT_ROOM_PIN');
  assert.equal(rooms.join(ROOM, correctPeer, '4821').ok, true);
  assert.equal(rooms.create('BCDE23', openPeer).ok, true);
  assert.equal(rooms.join('BCDE23', openJoiner).ok, true);
});

test('health endpoint returns JSON status', async () => {
  const response = await fetch(`${baseUrl}/health`);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { status: 'ok' });
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(response.headers.get('referrer-policy'), 'strict-origin-when-cross-origin');
  assert.equal(response.headers.get('x-frame-options'), 'DENY');
});

test('crawlability and PWA assets are served with accurate MIME and security headers', async () => {
  const assets = [
    ['/robots.txt', /text\/plain/, /User-agent: \*/],
    ['/sitemap.xml', /application\/xml/, /https:\/\/dropbeam-0nd0\.onrender\.com\//],
    ['/manifest.webmanifest', /application\/manifest\+json/, /"short_name": "DropBeam"/],
    ['/favicon.svg', /image\/svg\+xml/, /<svg/],
  ];
  for (const [path, mime, content] of assets) {
    const response = await fetch(`${baseUrl}${path}`);
    assert.equal(response.status, 200, path);
    assert.match(response.headers.get('content-type'), mime, path);
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(response.headers.get('referrer-policy'), 'strict-origin-when-cross-origin');
    assert.equal(response.headers.get('x-frame-options'), 'DENY');
    assert.match(await response.text(), content, path);
  }
});

test('HTTP leave endpoint releases a room session when signaling is unavailable', async () => {
  const first = await connect();
  const second = await connect();
  first.send(JSON.stringify({ type: 'create', roomCode: RESUME_ROOM }));
  const created = await nextMessage(first);
  second.send(JSON.stringify({ type: 'join', roomCode: RESUME_ROOM }));
  await nextMessage(second);
  await nextMessage(first);

  const response = await fetch(`${baseUrl}/leave`, {
    method: 'POST',
    headers: { origin: baseUrl, 'content-type': 'application/json' },
    body: JSON.stringify({ sessionToken: created.sessionToken }),
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { status: 'ok' });
  assert.deepEqual(await nextMessage(second), { type: 'room-ended', roomCode: RESUME_ROOM });
  assert.equal(app.rooms.hasRoom(RESUME_ROOM), false);
});

test('root serves the frontend and static paths cannot escape public/', async () => {
  const page = await fetch(`${baseUrl}/`);
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-type'), /text\/html/);
  assert.equal(page.headers.get('x-frame-options'), 'DENY');
  assert.match(await page.text(), /DropBeam/);

  const protocol = await fetch(`${baseUrl}/js/protocol.js`);
  assert.equal(protocol.status, 200);
  assert.match(protocol.headers.get('content-type'), /javascript/);

  const stylesheet = await fetch(`${baseUrl}/styles.css`);
  assert.equal(stylesheet.status, 200);
  assert.match(stylesheet.headers.get('content-type'), /text\/css/);

  const frontend = await fetch(`${baseUrl}/js/app.js`);
  assert.equal(frontend.status, 200);
  assert.match(frontend.headers.get('content-type'), /javascript/);

  const escaped = await fetch(`${baseUrl}/%2e%2e%2fserver%2findex.js`);
  assert.equal(escaped.status, 404);
});

test('WebSocket signaling rejects cross-origin browser connections', async () => {
  const socket = new WebSocket(wsUrl, { headers: { origin: 'https://attacker.example' } });
  socket.on('error', () => {});
  const response = await new Promise((resolve) => socket.once('unexpected-response', (_request, result) => resolve(result)));
  assert.equal(response.statusCode, 403);
  socket.terminate();
});

test('WebSocket signaling rejects same-host connections with a different scheme', async () => {
  const sameHostDifferentScheme = new WebSocket(wsUrl, {
    headers: { origin: `https://${new URL(baseUrl).host}` },
  });
  sameHostDifferentScheme.on('error', () => {});
  const response = await new Promise((resolve) => {
    sameHostDifferentScheme.once('unexpected-response', (_request, result) => resolve(result));
  });
  assert.equal(response.statusCode, 403);
  sameHostDifferentScheme.terminate();
});

test('WebSocket socket errors are handled without becoming unhandled errors', async () => {
  const client = await connect();
  const serverSocket = [...app.webSocketServer.clients].find((socket) => socket.readyState === WebSocket.OPEN);
  const originalWarn = console.warn;
  console.warn = () => {};
  try {
    assert.doesNotThrow(() => serverSocket.emit('error', Object.assign(new Error('synthetic socket error'), { code: 'EPIPE' })));
  } finally {
    console.warn = originalWarn;
  }
  await closeClient(client);
});

test('WebSocket payloads above the 64 KiB signaling limit are closed', async () => {
  const socket = await connect();
  const closed = once(socket, 'close');
  socket.send(JSON.stringify({ type: 'offer', data: { sdp: 'x'.repeat(70 * 1024) } }));
  const [code] = await closed;
  assert.equal(code, 1009);
});

test('signaling heartbeat pings idle sockets and terminates peers that miss pong', async () => {
  const heartbeatApp = createSignalingServer({ heartbeatIntervalMs: 20 });
  heartbeatApp.server.listen(0, '127.0.0.1');
  await once(heartbeatApp.server, 'listening');
  const heartbeatClient = new WebSocket(`ws://127.0.0.1:${heartbeatApp.server.address().port}`);
  heartbeatClient.on('error', () => {});
  try {
    await once(heartbeatClient, 'open');
    const serverSocket = [...heartbeatApp.webSocketServer.clients][0];
    heartbeatClient.pong = () => {};
    const pingReceived = once(heartbeatClient, 'ping');
    await pingReceived;
    const closed = once(heartbeatClient, 'close');
    const [code] = await closed;
    assert.equal(code, 1006);
    assert.notEqual(serverSocket.readyState, WebSocket.OPEN);
  } finally {
    if (heartbeatClient.readyState !== WebSocket.CLOSED) heartbeatClient.terminate();
    await new Promise((resolve) => heartbeatApp.webSocketServer.close(resolve));
    await new Promise((resolve, reject) => heartbeatApp.server.close((error) => error ? reject(error) : resolve()));
  }
});

test('a peer can create a room and a second peer can join it', async () => {
  const first = await connect();
  const second = await connect();

  first.send(JSON.stringify({ type: 'create', roomCode: ROOM }));
  const created = await nextMessage(first);
  assert.equal(created.type, 'room-created');
  assert.equal(created.roomCode, ROOM);
  assert.ok(created.sessionToken);

  second.send(JSON.stringify({ type: 'join', roomCode: ROOM }));
  const joined = await nextMessage(second);
  assert.equal(joined.type, 'room-joined');
  assert.equal(joined.roomCode, ROOM);
  assert.ok(joined.sessionToken);
  assert.deepEqual(await nextMessage(first), { type: 'peer-joined', roomCode: ROOM });
});

test('signaling requires a matching PIN only for PIN-protected rooms', async () => {
  const owner = await connect();
  const wrong = await connect();
  const right = await connect();
  owner.send(JSON.stringify({ type: 'create', roomCode: 'GHJK23', pin: '4821' }));
  assert.equal((await nextMessage(owner)).type, 'room-created');
  wrong.send(JSON.stringify({ type: 'join', roomCode: 'GHJK23', pin: '1111' }));
  assert.equal((await nextMessage(wrong)).code, 'INCORRECT_ROOM_PIN');
  right.send(JSON.stringify({ type: 'join', roomCode: 'GHJK23', pin: '4821' }));
  assert.equal((await nextMessage(right)).type, 'room-joined');
  await nextMessage(owner);
});

test('malformed and unknown room codes return clear error codes', async () => {
  const socket = await connect();

  socket.send(JSON.stringify({ type: 'join', roomCode: 'abc123' }));
  assert.deepEqual(await nextMessage(socket), {
    type: 'error',
    code: 'MALFORMED_ROOM_CODE',
    message: 'Room code must be six uppercase characters from A-H, J-N, P-Z, or 2-9.',
  });

  socket.send(JSON.stringify({ type: 'join', roomCode: 'ZZZZ99' }));
  assert.deepEqual(await nextMessage(socket), {
    type: 'error',
    code: 'ROOM_NOT_FOUND',
    message: 'That room does not exist or has expired.',
  });
});

test('duplicate room creation and a third peer are rejected without replacing peers', async () => {
  const first = await connect();
  const second = await connect();
  const third = await connect();

  first.send(JSON.stringify({ type: 'create', roomCode: DUPLICATE_ROOM }));
  assert.equal((await nextMessage(first)).type, 'room-created');
  second.send(JSON.stringify({ type: 'create', roomCode: DUPLICATE_ROOM }));
  assert.equal((await nextMessage(second)).code, 'ROOM_EXISTS');
  second.send(JSON.stringify({ type: 'join', roomCode: DUPLICATE_ROOM }));
  assert.equal((await nextMessage(second)).type, 'room-joined');
  second.send(JSON.stringify({ type: 'create', roomCode: 'EFGH23' }));
  assert.equal((await nextMessage(second)).code, 'ALREADY_IN_ROOM');
  third.send(JSON.stringify({ type: 'join', roomCode: DUPLICATE_ROOM }));
  assert.equal((await nextMessage(third)).code, 'ROOM_FULL');

  const offer = { type: 'offer', data: { type: 'offer', sdp: 'sample-sdp' } };
  first.send(JSON.stringify(offer));
  assert.deepEqual(await nextMessage(second), offer);
  assert.equal(third.__pendingMessages.length, 0);
});

test('offer, answer, and ICE are relayed only to the other peer', async () => {
  const first = await connect();
  const second = await connect();
  const outsider = await connect();

  first.send(JSON.stringify({ type: 'create', roomCode: RELAY_ROOM }));
  await nextMessage(first);
  second.send(JSON.stringify({ type: 'join', roomCode: RELAY_ROOM }));
  await nextMessage(second);
  await nextMessage(first);

  for (const signal of [
    { type: 'offer', data: { type: 'offer', sdp: 'offer-sdp' } },
    { type: 'answer', data: { type: 'answer', sdp: 'answer-sdp' } },
    { type: 'ice', data: { candidate: 'candidate-line' } },
    { type: 'restart', data: {} },
  ]) {
    first.send(JSON.stringify(signal));
    assert.deepEqual(await nextMessage(second), signal);
  }

  second.send(JSON.stringify({ type: 'ice', data: { candidate: 'return-candidate' } }));
  assert.deepEqual(await nextMessage(first), { type: 'ice', data: { candidate: 'return-candidate' } });

  outsider.send(JSON.stringify({ type: 'offer', data: { type: 'offer', sdp: 'no-room' } }));
  assert.equal((await nextMessage(outsider)).code, 'NOT_IN_ROOM');
});

test('disconnect notifies the remaining peer and reserves the room slot for reconnect', async () => {
  const first = await connect();
  const second = await connect();

  first.send(JSON.stringify({ type: 'create', roomCode: CLEANUP_ROOM }));
  await nextMessage(first);
  second.send(JSON.stringify({ type: 'join', roomCode: CLEANUP_ROOM }));
  await nextMessage(second);
  await nextMessage(first);

  await closeClient(second);
  assert.deepEqual(await nextMessage(first), { type: 'peer-disconnected', roomCode: CLEANUP_ROOM });
  assert.equal(app.rooms.hasRoom(CLEANUP_ROOM), true);
});

test('a signaling peer resumes its room and notifies the waiting peer', async () => {
  const first = await connect();
  const second = await connect();
  first.send(JSON.stringify({ type: 'create', roomCode: RESUME_ROOM }));
  const firstRoom = await nextMessage(first);
  second.send(JSON.stringify({ type: 'join', roomCode: RESUME_ROOM }));
  const secondRoom = await nextMessage(second);
  await nextMessage(first);

  await closeClient(second);
  assert.deepEqual(await nextMessage(first), { type: 'peer-disconnected', roomCode: RESUME_ROOM });
  const reconnect = await connect();
  reconnect.send(JSON.stringify({ type: 'resume', sessionToken: secondRoom.sessionToken }));
  assert.deepEqual(await nextMessage(reconnect), {
    type: 'room-resumed',
    roomCode: RESUME_ROOM,
    sessionToken: secondRoom.sessionToken,
    role: 'joiner',
    peerConnected: true,
  });
  assert.deepEqual(await nextMessage(first), { type: 'peer-joined', roomCode: RESUME_ROOM });
  assert.equal(firstRoom.type, 'room-created');
});

test('invalid JSON and unsupported message types are rejected', async () => {
  const socket = await connect();

  socket.send('{');
  assert.equal((await nextMessage(socket)).code, 'INVALID_MESSAGE');
  socket.send(JSON.stringify({ type: 'clipboard', data: 'not relayed by signaling' }));
  assert.equal((await nextMessage(socket)).code, 'UNKNOWN_MESSAGE_TYPE');
});

test('room create and join actions are rate-limited to reduce room-code guessing', async () => {
  const previousTrustProxy = process.env.DROPBEAM_TRUST_PROXY;
  process.env.DROPBEAM_TRUST_PROXY = 'true';
  let socket;
  try {
    socket = await connect({ 'x-forwarded-for': '198.51.100.10' });
    let wasLimited = false;

    for (let attempt = 0; attempt < 21; attempt += 1) {
      const lowCharacter = String.fromCharCode(50 + (attempt % 8));
      const highCharacter = String.fromCharCode(50 + (Math.floor(attempt / 8) % 8));
      socket.send(JSON.stringify({ type: 'join', roomCode: `ZZZZ${lowCharacter}${highCharacter}` }));
      const response = await nextMessage(socket);
      if (response.code === 'RATE_LIMITED') {
        wasLimited = true;
        break;
      }
      assert.equal(response.code, 'ROOM_NOT_FOUND');
    }

    assert.equal(wasLimited, true);
    socket.send(JSON.stringify({ type: 'create', roomCode: 'AA2222' }));
    assert.equal((await nextMessage(socket)).code, 'RATE_LIMITED');
  } finally {
    if (socket) await closeClient(socket);
    if (previousTrustProxy === undefined) delete process.env.DROPBEAM_TRUST_PROXY;
    else process.env.DROPBEAM_TRUST_PROXY = previousTrustProxy;
  }
});
