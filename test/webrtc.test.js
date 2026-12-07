import assert from 'node:assert/strict';
import { test } from 'node:test';
import { WebRtcClient } from '../public/js/webrtc.js';

class MockWebSocket extends EventTarget {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static instances = [];

  readyState = MockWebSocket.CONNECTING;
  sent = [];
  url;

  constructor(url) {
    super();
    this.url = url;
    MockWebSocket.instances.push(this);
    queueMicrotask(() => {
      this.readyState = MockWebSocket.OPEN;
      this.dispatchEvent(new Event('open'));
    });
  }

  send(data) {
    this.sent.push(JSON.parse(data));
  }

  receive(message) {
    this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(message) }));
  }

  close() {
    this.readyState = MockWebSocket.CLOSED;
    this.dispatchEvent(new Event('close'));
  }
}

class MockDataChannel extends EventTarget {
  readyState = 'connecting';
  binaryType;
  sent = [];

  send(data) { this.sent.push(data); }
  close() {
    this.readyState = 'closed';
    this.dispatchEvent(new Event('close'));
  }
  open() {
    this.readyState = 'open';
    this.dispatchEvent(new Event('open'));
  }
  receive(channel) {
    this.dispatchEvent(new MessageEvent('message', { data: channel }));
  }
}

class MockPeerConnection extends EventTarget {
  static instances = [];

  connectionState = 'new';
  localDescription;
  remoteDescription;
  dataChannel;
  addedCandidates = [];
  iceServers;

  constructor(configuration) {
    super();
    this.iceServers = configuration.iceServers;
    MockPeerConnection.instances.push(this);
  }

  createDataChannel() {
    this.dataChannel = new MockDataChannel();
    return this.dataChannel;
  }
  async createOffer() { return { type: 'offer', sdp: 'mock-offer' }; }
  async createAnswer() { return { type: 'answer', sdp: 'mock-answer' }; }
  async setLocalDescription(description) { this.localDescription = description; }
  async setRemoteDescription(description) { this.remoteDescription = description; }
  async addIceCandidate(candidate) { this.addedCandidates.push(candidate); }
  close() { this.connectionState = 'closed'; }
  changeIceState(state) {
    this.iceConnectionState = state;
    this.dispatchEvent(new Event('iceconnectionstatechange'));
  }
  emitCandidate(candidate) {
    const event = new Event('icecandidate');
    Object.defineProperty(event, 'candidate', { value: candidate });
    this.dispatchEvent(event);
  }
}

function installMocks() {
  const saved = {
    WebSocket: globalThis.WebSocket,
    RTCPeerConnection: globalThis.RTCPeerConnection,
    location: globalThis.location,
    turnConfig: globalThis.DROPBEAM_TURN_CONFIG,
  };
  MockWebSocket.instances = [];
  MockPeerConnection.instances = [];
  globalThis.WebSocket = MockWebSocket;
  globalThis.RTCPeerConnection = MockPeerConnection;
  globalThis.location = { protocol: 'https:', host: 'dropbeam.example' };
  globalThis.DROPBEAM_TURN_CONFIG = undefined;
  return () => {
    globalThis.WebSocket = saved.WebSocket;
    globalThis.RTCPeerConnection = saved.RTCPeerConnection;
    globalThis.location = saved.location;
    globalThis.DROPBEAM_TURN_CONFIG = saved.turnConfig;
  };
}

async function until(predicate) {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  assert.fail('Timed out waiting for WebRTC signaling action.');
}

async function createPeerSession({ iceDisconnectGracePeriodMs = 5_000, reconnectBaseDelayMs = 1_000, keepaliveIntervalMs = 15_000, onStatus = () => {}, onData = () => {} } = {}) {
  const client = new WebRtcClient({ onStatus, onData, iceDisconnectGracePeriodMs, reconnectBaseDelayMs, keepaliveIntervalMs });
  const creating = client.createRoom('ABC234');
  await until(() => MockWebSocket.instances.length === 1);
  const socket = MockWebSocket.instances[0];
  await new Promise((resolve) => setTimeout(resolve, 0));
  socket.receive({ type: 'room-created', roomCode: 'ABC234', sessionToken: 'session-1' });
  await creating;
  socket.receive({ type: 'peer-joined', roomCode: 'ABC234' });
  await until(() => socket.sent.some((message) => message.type === 'offer'));
  return { client, socket, peerConnection: MockPeerConnection.instances[0] };
}

test('room creator offers after a peer joins and sends file and clipboard data on the DataChannel', async () => {
  const restore = installMocks();
  try {
    const statuses = [];
    const channelOpened = [];
    const client = new WebRtcClient({
      onStatus: (status) => statuses.push(status),
      onDataChannel: (channel) => channelOpened.push(channel),
      turnConfig: { urls: 'turn:relay.example', username: 'user', credential: 'secret' },
    });

    const creating = client.createRoom('ABC234');
    await until(() => MockWebSocket.instances.length === 1);
    const socket = MockWebSocket.instances[0];
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(socket.url, 'wss://dropbeam.example');
    assert.deepEqual(socket.sent, [{ type: 'create', roomCode: 'ABC234' }]);
    socket.receive({ type: 'room-created', roomCode: 'ABC234', sessionToken: 'session-1' });
    assert.equal(await creating, 'ABC234');

    socket.receive({ type: 'peer-joined', roomCode: 'ABC234' });
    await until(() => socket.sent.some((message) => message.type === 'offer'));
    assert.equal(socket.sent.find((message) => message.type === 'offer').data.sdp, 'mock-offer');

    const peerConnection = MockPeerConnection.instances[0];
    assert.deepEqual(peerConnection.iceServers, [
      { urls: 'stun:stun.l.google.com:19302' },
      { urls: 'stun:stun1.l.google.com:19302' },
      { urls: 'stun:stun2.l.google.com:19302' },
      { urls: 'turn:relay.example', username: 'user', credential: 'secret' },
    ]);
    peerConnection.emitCandidate({ candidate: 'candidate-line' });
    assert.ok(socket.sent.some((message) => message.type === 'ice'));

    peerConnection.dataChannel.open();
    assert.equal(client.isConnected, true);
    assert.deepEqual(statuses.slice(-1), ['connected']);
    assert.equal(channelOpened[0], peerConnection.dataChannel);
    assert.throws(() => client.sendClipboardText('🌈'.repeat(20_000)), /too large/);
    client.sendClipboardText('hello');
    assert.deepEqual(JSON.parse(peerConnection.dataChannel.sent[0]), { type: 'clipboard-text', text: 'hello' });

    socket.receive({ type: 'peer-disconnected', roomCode: 'ABC234' });
    assert.equal(statuses.at(-1), 'connected');
    assert.equal(client.isConnected, true);
    assert.equal(peerConnection.dataChannel.readyState, 'open');
    peerConnection.dataChannel.close();
    assert.equal(client.isConnected, false);
    assert.equal(statuses.at(-1), 'waiting');
    assert.throws(() => client.sendClipboardText('after disconnect'), /Connect to a peer/);
    await assert.rejects(client.sendFile(new Blob(['file'])), /Connect to a peer/);
    socket.close();
    assert.doesNotThrow(() => peerConnection.emitCandidate({ candidate: 'late-candidate' }));
    client.close();
  } finally {
    restore();
  }
});

test('signaling socket automatically reconnects and resumes the active room', async () => {
  const restore = installMocks();
  try {
    const statuses = [];
    const errors = [];
    const client = new WebRtcClient({
      onStatus: (status) => statuses.push(status),
      onError: (error) => errors.push(error.message),
      reconnectBaseDelayMs: 1,
    });
    const creating = client.createRoom('ABC234');
    await until(() => MockWebSocket.instances.length === 1);
    const socket = MockWebSocket.instances[0];
    await new Promise((resolve) => setTimeout(resolve, 0));
    socket.receive({ type: 'room-created', roomCode: 'ABC234', sessionToken: 'session-1' });
    await creating;

    socket.close();
    await until(() => MockWebSocket.instances.length === 2);
    const resumedSocket = MockWebSocket.instances[1];
    await until(() => resumedSocket.sent.some((message) => message.type === 'resume'));
    assert.deepEqual(resumedSocket.sent[0], { type: 'resume', sessionToken: 'session-1' });
    resumedSocket.receive({ type: 'room-resumed', roomCode: 'ABC234', sessionToken: 'session-1', role: 'creator', peerConnected: false });
    assert.equal(statuses.at(-1), 'waiting');
    assert.deepEqual(errors, []);
    client.close();
  } finally {
    restore();
  }
});

test('signaling socket reconnect preserves an already-open peer-to-peer DataChannel', async () => {
  const restore = installMocks();
  try {
    const statuses = [];
    const errors = [];
    const client = new WebRtcClient({
      onStatus: (status) => statuses.push(status),
      onError: (error) => errors.push(error.message),
      reconnectBaseDelayMs: 1,
    });
    const creating = client.createRoom('ABC234');
    await until(() => MockWebSocket.instances.length === 1);
    const socket = MockWebSocket.instances[0];
    await new Promise((resolve) => setTimeout(resolve, 0));
    socket.receive({ type: 'room-created', roomCode: 'ABC234', sessionToken: 'session-1' });
    await creating;

    socket.receive({ type: 'peer-joined', roomCode: 'ABC234' });
    await until(() => socket.sent.some((message) => message.type === 'offer'));
    const peerConnection = MockPeerConnection.instances[0];
    const channel = peerConnection.dataChannel;
    channel.open();
    assert.equal(client.isConnected, true);

    socket.close();
    await until(() => MockWebSocket.instances.length === 2);
    const resumedSocket = MockWebSocket.instances[1];
    await until(() => resumedSocket.sent.some((message) => message.type === 'resume'));
    assert.equal(client.isConnected, true);
    assert.equal(channel.readyState, 'open');
    assert.equal(peerConnection.connectionState, 'new');
    assert.equal(statuses.at(-1), 'connected');
    assert.deepEqual(errors, []);

    channel.close();
    assert.equal(client.isConnected, false);
    assert.equal(statuses.at(-1), 'connecting');
    client.close();
  } finally {
    restore();
  }
});

test('DataChannel keepalives are sent periodically and ignored as app messages', async () => {
  const restore = installMocks();
  try {
    const received = [];
    const { client, peerConnection } = await createPeerSession({
      keepaliveIntervalMs: 5,
      onData: (data) => received.push(data),
    });
    const channel = peerConnection.dataChannel;
    channel.open();
    await until(() => channel.sent.some((message) => JSON.parse(message).type === 'keepalive'));
    channel.receive(JSON.stringify({ type: 'keepalive' }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.deepEqual(received, []);
    assert.equal(client.isConnected, true);
    client.close();
  } finally {
    restore();
  }
});

test('foreground recovery restarts negotiation for the same active room', async () => {
  const restore = installMocks();
  try {
    const { client, socket, peerConnection } = await createPeerSession();
    const originalOfferCount = socket.sent.filter((message) => message.type === 'offer').length;
    peerConnection.iceConnectionState = 'disconnected';
    client.recover();
    await until(() => socket.sent.filter((message) => message.type === 'offer').length > originalOfferCount);
    assert.ok(socket.sent.some((message) => message.type === 'create' && message.roomCode === 'ABC234'));
    assert.equal(client.isConnected, false);
    client.close();
  } finally {
    restore();
  }
});

test('failed ICE state closes the peer session and reports peer-disconnected', async () => {
  const restore = installMocks();
  try {
    const statuses = [];
    const client = new WebRtcClient({ onStatus: (status) => statuses.push(status) });
    const creating = client.createRoom('ABC234');
    await until(() => MockWebSocket.instances.length === 1);
    const socket = MockWebSocket.instances[0];
    await new Promise((resolve) => setTimeout(resolve, 0));
    socket.receive({ type: 'room-created', roomCode: 'ABC234', sessionToken: 'session-1' });
    await creating;
    socket.receive({ type: 'peer-joined', roomCode: 'ABC234' });
    await until(() => socket.sent.some((message) => message.type === 'offer'));

    const peerConnection = MockPeerConnection.instances[0];
    peerConnection.changeIceState('failed');
    assert.equal(client.isConnected, false);
    assert.equal(peerConnection.dataChannel.readyState, 'closed');
    assert.equal(statuses.at(-1), 'connecting');
    client.close();
  } finally {
    restore();
  }
});

test('transient ICE disconnected state recovers without closing an open DataChannel', async () => {
  const restore = installMocks();
  try {
    const statuses = [];
    const { client, peerConnection } = await createPeerSession({
      iceDisconnectGracePeriodMs: 30,
      onStatus: (status) => statuses.push(status),
    });
    peerConnection.dataChannel.open();
    peerConnection.changeIceState('disconnected');
    await new Promise((resolve) => setTimeout(resolve, 5));
    peerConnection.changeIceState('connected');
    await new Promise((resolve) => setTimeout(resolve, 40));

    assert.equal(client.isConnected, true);
    assert.equal(peerConnection.dataChannel.readyState, 'open');
    assert.equal(peerConnection.connectionState, 'new');
    assert.equal(statuses.includes('peer-disconnected'), false);
    client.close();
  } finally {
    restore();
  }
});

test('prolonged ICE disconnected state expires its grace period', async () => {
  const restore = installMocks();
  try {
    const statuses = [];
    const { client, peerConnection } = await createPeerSession({
      iceDisconnectGracePeriodMs: 25,
      onStatus: (status) => statuses.push(status),
    });
    peerConnection.changeIceState('disconnected');
    await new Promise((resolve) => setTimeout(resolve, 40));

    assert.equal(statuses.at(-1), 'connecting');
    assert.equal(peerConnection.dataChannel.readyState, 'closed');
    client.close();
  } finally {
    restore();
  }
});

test('failed ICE state disconnects immediately even during its recovery window', async () => {
  const restore = installMocks();
  try {
    const statuses = [];
    const { client, peerConnection } = await createPeerSession({
      iceDisconnectGracePeriodMs: 5_000,
      onStatus: (status) => statuses.push(status),
    });
    peerConnection.dataChannel.open();
    peerConnection.changeIceState('disconnected');
    peerConnection.changeIceState('failed');

    assert.equal(statuses.at(-1), 'connecting');
    assert.equal(peerConnection.dataChannel.readyState, 'closed');
    client.close();
  } finally {
    restore();
  }
});

test('joining peer answers the creator offer and flushes early ICE candidates', async () => {
  const restore = installMocks();
  try {
    const client = new WebRtcClient();
    const joining = client.joinRoom('ABC234');
    await until(() => MockWebSocket.instances.length === 1);
    const socket = MockWebSocket.instances[0];
    await new Promise((resolve) => setTimeout(resolve, 0));
    socket.receive({ type: 'room-joined', roomCode: 'ABC234', sessionToken: 'session-1' });
    assert.equal(await joining, 'ABC234');

    socket.receive({ type: 'ice', data: { candidate: 'early-candidate' } });
    socket.receive({ type: 'offer', data: { type: 'offer', sdp: 'creator-offer' } });
    await until(() => socket.sent.some((message) => message.type === 'answer'));

    const peerConnection = MockPeerConnection.instances[0];
    assert.deepEqual(peerConnection.remoteDescription, { type: 'offer', sdp: 'creator-offer' });
    assert.deepEqual(peerConnection.addedCandidates, [{ candidate: 'early-candidate' }]);
    assert.equal(socket.sent.find((message) => message.type === 'answer').data.sdp, 'mock-answer');
    client.close();
  } finally {
    restore();
  }
});

test('DataChannel messages are processed in order even when a message handler is async', async () => {
  const restore = installMocks();
  try {
    const handled = [];
    let releaseFirst;
    const firstMessageGate = new Promise((resolve) => { releaseFirst = resolve; });
    const client = new WebRtcClient({
      onData: async (message) => {
        if (message === 'first') {
          handled.push('first-start');
          await firstMessageGate;
          handled.push('first-done');
        } else {
          handled.push(message);
        }
      },
    });
    const creating = client.createRoom('ABC234');
    await until(() => MockWebSocket.instances.length === 1);
    const socket = MockWebSocket.instances[0];
    await new Promise((resolve) => setTimeout(resolve, 0));
    socket.receive({ type: 'room-created', roomCode: 'ABC234', sessionToken: 'session-1' });
    await creating;
    socket.receive({ type: 'peer-joined', roomCode: 'ABC234' });
    await until(() => socket.sent.some((message) => message.type === 'offer'));
    const channel = MockPeerConnection.instances[0].dataChannel;
    channel.open();
    channel.receive('first');
    channel.receive('second');
    await until(() => handled.length > 0);
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.deepEqual(handled, ['first-start']);
    releaseFirst();
    await until(() => handled.length === 3);
    assert.deepEqual(handled, ['first-start', 'first-done', 'second']);
    client.close();
  } finally {
    restore();
  }
});
