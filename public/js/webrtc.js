import { ChunkedSender, createClipboardTextMessage } from './protocol.js';

const DEFAULT_STUN_SERVERS = Object.freeze([
  Object.freeze({ urls: 'stun:stun.l.google.com:19302' }),
  Object.freeze({ urls: 'stun:stun1.l.google.com:19302' }),
  Object.freeze({ urls: 'stun:stun2.l.google.com:19302' }),
]);

function configuredIceServers(turnConfig) {
  const custom = turnConfig ?? globalThis.DROPBEAM_TURN_CONFIG;
  if (!custom) return [...DEFAULT_STUN_SERVERS];
  const additions = Array.isArray(custom)
    ? custom
    : Array.isArray(custom.iceServers)
      ? custom.iceServers
      : [custom];
  return [...DEFAULT_STUN_SERVERS, ...additions];
}

export class WebRtcClient {
  #onStatus;
  #onDataChannel;
  #onData;
  #onError;
  #onRoom;
  #webSocket;
  #peerConnection;
  #dataChannel;
  #pendingCandidates = [];
  #roomRequest;
  #roomCode;
  #role;
  #turnConfig;
  #activeSender;
  #iceDisconnectTimer;
  #iceDisconnectGracePeriodMs;

  constructor({
    onStatus = () => {},
    onDataChannel = () => {},
    onData = () => {},
    onError = () => {},
    onRoom = () => {},
    turnConfig,
    iceDisconnectGracePeriodMs = 5_000,
  } = {}) {
    this.#onStatus = onStatus;
    this.#onDataChannel = onDataChannel;
    this.#onData = onData;
    this.#onError = onError;
    this.#onRoom = onRoom;
    this.#turnConfig = turnConfig;
    this.#iceDisconnectGracePeriodMs = iceDisconnectGracePeriodMs;
  }

  get isConnected() {
    return this.#dataChannel?.readyState === 'open';
  }

  async createRoom(roomCode) {
    this.#role = 'creator';
    return this.#requestRoomAction('create', roomCode);
  }

  async joinRoom(roomCode) {
    this.#role = 'joiner';
    return this.#requestRoomAction('join', roomCode);
  }

  sendClipboardText(text) {
    if (!this.isConnected) throw new Error('Connect to a peer before sending clipboard text.');
    const payload = JSON.stringify(createClipboardTextMessage(text));
    const negotiatedLimit = this.#peerConnection?.sctp?.maxMessageSize;
    const maxMessageSize = Number.isFinite(negotiatedLimit) && negotiatedLimit > 0
      ? Math.min(64 * 1024, negotiatedLimit)
      : 64 * 1024;
    if (new TextEncoder().encode(payload).byteLength > maxMessageSize) {
      throw new Error('Clipboard text is too large for one DataChannel message. Shorten it and try again.');
    }
    this.#dataChannel.send(payload);
  }

  async sendFile(file, { onProgress } = {}) {
    if (!this.isConnected) throw new Error('Connect to a peer before sending a file.');
    if (this.#activeSender) throw new Error('A file transfer is already in progress.');
    const sender = new ChunkedSender(this.#dataChannel, { onProgress });
    this.#activeSender = sender;
    try {
      return await sender.send(file);
    } finally {
      if (this.#activeSender === sender) this.#activeSender = undefined;
    }
  }

  abortFileTransfer(reason = 'Transfer cancelled by sender.') {
    this.#activeSender?.abort(reason);
  }

  sendFileControl(message) {
    if (!this.isConnected) throw new Error('Connect to a peer before sending file control messages.');
    this.#dataChannel.send(JSON.stringify(message));
  }

  handleFileControl(message) {
    return this.#activeSender?.handleControlMessage(message) ?? false;
  }

  close() {
    this.#activeSender?.abort('Connection closed.');
    const dataChannel = this.#dataChannel;
    const peerConnection = this.#peerConnection;
    const webSocket = this.#webSocket;
    this.#dataChannel = undefined;
    this.#peerConnection = undefined;
    this.#webSocket = undefined;
    dataChannel?.close();
    peerConnection?.close();
    webSocket?.close();
  }

  async #requestRoomAction(action, roomCode) {
    this.#onStatus('connecting');
    await this.#connectSignaling();
    const response = new Promise((resolve, reject) => {
      this.#roomRequest = { action, resolve, reject };
    });
    this.#webSocket.send(JSON.stringify({ type: action, roomCode }));
    const result = await response;
    this.#roomCode = result.roomCode;
    this.#onRoom(result.roomCode, action);
    this.#onStatus('waiting');
    return result.roomCode;
  }

  async #connectSignaling() {
    if (this.#webSocket?.readyState === WebSocket.OPEN) return;
    if (this.#webSocket?.readyState === WebSocket.CONNECTING) {
      await new Promise((resolve, reject) => {
        this.#webSocket.addEventListener('open', resolve, { once: true });
        this.#webSocket.addEventListener('error', () => reject(new Error('Could not connect to signaling server.')), { once: true });
      });
      return;
    }

    const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const socket = new WebSocket(`${protocol}//${location.host}`);
    this.#webSocket = socket;
    socket.addEventListener('message', (event) => {
      this.#handleSignalingMessage(event.data).catch((error) => this.#onError(error));
    });
    socket.addEventListener('close', () => {
      if (this.#webSocket !== socket) return;
      if (this.isConnected) {
        this.#onError(new Error('Signaling connection closed. The current peer-to-peer transfer remains connected.'));
        return;
      }
      this.#handleDisconnect('Signaling connection closed.');
    });

    await new Promise((resolve, reject) => {
      socket.addEventListener('open', resolve, { once: true });
      socket.addEventListener('error', () => reject(new Error('Could not connect to signaling server.')), { once: true });
    });
  }

  async #handleSignalingMessage(rawMessage) {
    let message;
    try {
      message = JSON.parse(rawMessage);
    } catch {
      this.#onError(new Error('Signaling server sent an invalid message.'));
      return;
    }

    if (message.type === 'error') {
      const error = new Error(message.message || 'Signaling request failed.');
      error.code = message.code;
      if (this.#roomRequest) {
        const request = this.#roomRequest;
        this.#roomRequest = undefined;
        request.reject(error);
      } else {
        this.#onError(error);
      }
      return;
    }

    if (message.type === 'room-created' || message.type === 'room-joined') {
      const request = this.#roomRequest;
      if (request) {
        this.#roomRequest = undefined;
        request.resolve({ roomCode: message.roomCode });
      }
      return;
    }

    if (message.type === 'peer-joined') {
      this.#onStatus('connecting');
      if (this.#role === 'creator') await this.#createOffer();
      return;
    }

    if (message.type === 'peer-disconnected') {
      this.#handleDisconnect('Peer disconnected.');
      return;
    }

    if (message.type === 'offer') {
      await this.#acceptOffer(message.data);
      return;
    }
    if (message.type === 'answer') {
      await this.#acceptAnswer(message.data);
      return;
    }
    if (message.type === 'ice') {
      await this.#acceptCandidate(message.data);
    }
  }

  #createPeerConnection() {
    if (this.#peerConnection) return this.#peerConnection;
    const peerConnection = new RTCPeerConnection({ iceServers: configuredIceServers(this.#turnConfig) });
    this.#peerConnection = peerConnection;
    peerConnection.addEventListener('icecandidate', (event) => {
      if (!event.candidate) return;
      try {
        this.#sendSignal('ice', event.candidate.toJSON?.() ?? event.candidate);
      } catch (error) {
        this.#onError(error);
      }
    });
    peerConnection.addEventListener('connectionstatechange', () => {
      if (peerConnection !== this.#peerConnection) return;
      if (peerConnection.connectionState === 'failed' || peerConnection.connectionState === 'closed') {
        this.#handleDisconnect('Peer connection failed. Try joining the room again.');
      } else if (peerConnection.connectionState === 'connecting') {
        this.#onStatus('connecting');
      }
    });
    peerConnection.addEventListener('iceconnectionstatechange', () => {
      if (peerConnection !== this.#peerConnection) return;
      const state = peerConnection.iceConnectionState;
      if (state === 'failed' || state === 'closed') {
        this.#clearIceDisconnectTimer();
        this.#handleDisconnect('Peer connection failed. Try joining the room again.');
      } else if (state === 'disconnected') {
        this.#clearIceDisconnectTimer();
        if (this.isConnected) return;
        this.#iceDisconnectTimer = setTimeout(() => {
          this.#iceDisconnectTimer = undefined;
          if (
            peerConnection === this.#peerConnection
            && peerConnection.iceConnectionState === 'disconnected'
            && !this.isConnected
          ) {
            this.#handleDisconnect('Peer connection remained disconnected. Try joining the room again.');
          }
        }, this.#iceDisconnectGracePeriodMs);
      } else {
        this.#clearIceDisconnectTimer();
      }
    });
    peerConnection.addEventListener('datachannel', (event) => this.#attachDataChannel(event.channel));
    return peerConnection;
  }

  async #createOffer() {
    const peerConnection = this.#createPeerConnection();
    if (!this.#dataChannel) {
      this.#attachDataChannel(peerConnection.createDataChannel('dropbeam', { ordered: true }));
    }
    const offer = await peerConnection.createOffer();
    await peerConnection.setLocalDescription(offer);
    this.#sendSignal('offer', peerConnection.localDescription.toJSON?.() ?? peerConnection.localDescription);
  }

  async #acceptOffer(description) {
    const peerConnection = this.#createPeerConnection();
    await peerConnection.setRemoteDescription(description);
    await this.#flushCandidates();
    const answer = await peerConnection.createAnswer();
    await peerConnection.setLocalDescription(answer);
    this.#sendSignal('answer', peerConnection.localDescription.toJSON?.() ?? peerConnection.localDescription);
    this.#onStatus('connecting');
  }

  async #acceptAnswer(description) {
    const peerConnection = this.#createPeerConnection();
    await peerConnection.setRemoteDescription(description);
    await this.#flushCandidates();
    this.#onStatus('connecting');
  }

  async #acceptCandidate(candidate) {
    const peerConnection = this.#createPeerConnection();
    if (!peerConnection.remoteDescription) {
      this.#pendingCandidates.push(candidate);
      return;
    }
    await peerConnection.addIceCandidate(candidate);
  }

  async #flushCandidates() {
    const peerConnection = this.#peerConnection;
    for (const candidate of this.#pendingCandidates.splice(0)) {
      await peerConnection.addIceCandidate(candidate);
    }
  }

  #attachDataChannel(channel) {
    const oldChannel = this.#dataChannel;
    this.#dataChannel = undefined;
    oldChannel?.close();
    this.#dataChannel = channel;
    channel.binaryType = 'arraybuffer';
    let messageQueue = Promise.resolve();
    channel.addEventListener('open', () => {
      this.#clearIceDisconnectTimer();
      this.#onStatus('connected');
      this.#onDataChannel(channel);
    });
    channel.addEventListener('message', (event) => {
      messageQueue = messageQueue
        .then(() => this.#onData(event.data))
        .catch((error) => this.#onError(error));
    });
    channel.addEventListener('close', () => {
      if (this.#dataChannel === channel) this.#handleDisconnect('Peer disconnected.');
    });
    channel.addEventListener('error', () => {
      if (this.#dataChannel === channel) this.#handleDisconnect('The peer data channel encountered an error.');
    });
    if (channel.readyState === 'open') {
      this.#onStatus('connected');
      this.#onDataChannel(channel);
    }
  }

  #sendSignal(type, data) {
    if (this.#webSocket?.readyState !== WebSocket.OPEN) throw new Error('Signaling connection is not open.');
    this.#webSocket.send(JSON.stringify({ type, data }));
  }

  #handleDisconnect(message) {
    this.#clearIceDisconnectTimer();
    this.#activeSender?.abort(message);
    this.#activeSender = undefined;
    if (this.#roomRequest) {
      this.#roomRequest.reject(new Error(message || 'Signaling connection closed.'));
      this.#roomRequest = undefined;
    }
    const dataChannel = this.#dataChannel;
    const peerConnection = this.#peerConnection;
    this.#dataChannel = undefined;
    this.#peerConnection = undefined;
    dataChannel?.close();
    peerConnection?.close();
    this.#pendingCandidates = [];
    this.#onStatus('peer-disconnected');
    if (message) this.#onError(new Error(message));
  }

  #clearIceDisconnectTimer() {
    if (this.#iceDisconnectTimer !== undefined) {
      clearTimeout(this.#iceDisconnectTimer);
      this.#iceDisconnectTimer = undefined;
    }
  }
}
