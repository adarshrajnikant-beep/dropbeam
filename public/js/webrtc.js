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

function isKeepalive(data) {
  if (typeof data !== 'string') return false;
  try { return JSON.parse(data)?.type === 'keepalive'; } catch { return false; }
}

export class WebRtcClient {
  #onStatus;
  #onDataChannel;
  #onData;
  #onError;
  #onRoom;
  #onRemoteStream;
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
  #keepaliveTimer;
  #reconnectTimer;
  #reconnectAttempt = 0;
  #reconnectBaseDelayMs;
  #keepaliveIntervalMs;
  #sessionToken;
  #peerPresent = false;
  #explicitlyLeft = false;
  #offerInProgress = false;
  #reconnecting = false;
  #resumePending = false;
  #restartRequested = false;
  #screenStream;

  constructor({
    onStatus = () => {},
    onDataChannel = () => {},
    onData = () => {},
    onError = () => {},
    onRoom = () => {},
    onRemoteStream = () => {},
    turnConfig,
    iceDisconnectGracePeriodMs = 5_000,
    reconnectBaseDelayMs = 500,
    keepaliveIntervalMs = 15_000,
  } = {}) {
    this.#onStatus = onStatus;
    this.#onDataChannel = onDataChannel;
    this.#onData = onData;
    this.#onError = onError;
    this.#onRoom = onRoom;
    this.#onRemoteStream = onRemoteStream;
    this.#turnConfig = turnConfig;
    this.#iceDisconnectGracePeriodMs = iceDisconnectGracePeriodMs;
    this.#reconnectBaseDelayMs = reconnectBaseDelayMs;
    this.#keepaliveIntervalMs = keepaliveIntervalMs;
  }

  get isConnected() {
    return this.#dataChannel?.readyState === 'open';
  }

  async createRoom(roomCode, pin) {
    this.#role = 'creator';
    return this.#requestRoomAction('create', roomCode, pin);
  }

  async joinRoom(roomCode, pin) {
    this.#role = 'joiner';
    return this.#requestRoomAction('join', roomCode, pin);
  }

  sendClipboardText(text, options) {
    if (!this.isConnected) throw new Error('Connect to a peer before sending clipboard text.');
    const payload = JSON.stringify(createClipboardTextMessage(text, options));
    const negotiatedLimit = this.#peerConnection?.sctp?.maxMessageSize;
    const maxMessageSize = Number.isFinite(negotiatedLimit) && negotiatedLimit > 0
      ? Math.min(64 * 1024, negotiatedLimit)
      : 64 * 1024;
    if (new TextEncoder().encode(payload).byteLength > maxMessageSize) {
      throw new Error('Clipboard text is too large for one DataChannel message. Shorten it and try again.');
    }
    this.#dataChannel.send(payload);
  }

  async sendFile(file, { onProgress, filename } = {}) {
    if (!this.isConnected) throw new Error('Connect to a peer before sending a file.');
    if (this.#activeSender) throw new Error('A file transfer is already in progress.');
    const sender = new ChunkedSender(this.#dataChannel, { onProgress });
    this.#activeSender = sender;
    try {
      return await sender.send(file, { filename });
    } finally {
      if (this.#activeSender === sender) this.#activeSender = undefined;
    }
  }

  abortFileTransfer(reason = 'Transfer cancelled by sender.') {
    this.#activeSender?.abort(reason);
  }

  pauseFileTransfer() { return this.#activeSender?.pause() ?? false; }
  resumeFileTransfer() { return this.#activeSender?.resume() ?? false; }

  async shareScreen() {
    if (!this.isConnected) throw new Error('Connect to a peer before sharing your screen.');
    if (!navigator.mediaDevices?.getDisplayMedia) throw new Error('Screen sharing requires a desktop browser that supports display capture.');
    this.#screenStream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
    for (const track of this.#screenStream.getTracks()) {
      this.#peerConnection.addTrack(track, this.#screenStream);
      track.addEventListener('ended', () => void this.stopScreenShare());
    }
    await this.#createOffer(true);
    return this.#screenStream;
  }

  async stopScreenShare() {
    if (!this.#screenStream) return;
    const stream = this.#screenStream;
    this.#screenStream = undefined;
    for (const track of stream.getTracks()) {
      await this.#peerConnection?.getSenders().find((sender) => sender.track === track)?.replaceTrack(null);
      track.stop();
    }
    if (this.isConnected) await this.#createOffer(true);
  }

  sendFileControl(message) {
    if (!this.isConnected) throw new Error('Connect to a peer before sending file control messages.');
    this.#dataChannel.send(JSON.stringify(message));
  }

  handleFileControl(message) {
    return this.#activeSender?.handleControlMessage(message) ?? false;
  }

  close() {
    this.#explicitlyLeft = true;
    clearTimeout(this.#reconnectTimer);
    this.#reconnectTimer = undefined;
    clearInterval(this.#keepaliveTimer);
    this.#keepaliveTimer = undefined;
    this.#activeSender?.abort('Connection closed.');
    const dataChannel = this.#dataChannel;
    const peerConnection = this.#peerConnection;
    const webSocket = this.#webSocket;
    this.#screenStream?.getTracks().forEach((track) => track.stop());
    this.#screenStream = undefined;
    if (webSocket?.readyState === WebSocket.OPEN && this.#sessionToken) {
      try { webSocket.send(JSON.stringify({ type: 'leave' })); } catch { /* The server will clean up the socket. */ }
    } else if (this.#sessionToken && typeof window !== 'undefined') {
      try {
        const leaveUrl = new URL('/leave', location.href);
        void fetch(leaveUrl, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ sessionToken: this.#sessionToken }),
          credentials: 'same-origin',
          keepalive: true,
        }).catch(() => {});
      } catch { /* A page shutdown must not be blocked by leave cleanup. */ }
    }
    this.#dataChannel = undefined;
    this.#peerConnection = undefined;
    this.#webSocket = undefined;
    dataChannel?.close();
    peerConnection?.close();
    webSocket?.close();
    this.#roomCode = undefined;
    this.#sessionToken = undefined;
    this.#peerPresent = false;
    this.#onStatus('waiting');
  }

  recover() {
    if (this.#explicitlyLeft || !this.#sessionToken || this.#reconnecting || this.#resumePending) return;
    if (this.#webSocket?.readyState !== WebSocket.OPEN) {
      clearTimeout(this.#reconnectTimer);
      this.#reconnectTimer = undefined;
      void this.#reconnectSignaling();
      return;
    }
    if (this.#peerPresent && !this.isConnected) {
      if (this.#role === 'creator') {
        const state = this.#peerConnection?.iceConnectionState ?? this.#peerConnection?.connectionState;
        if (!this.#peerConnection || ['disconnected', 'failed', 'closed'].includes(state)) {
          this.#resetPeerConnection();
          void this.#createOffer().catch((error) => this.#onError(error));
        }
      } else this.#requestPeerRestart();
    }
  }

  async #requestRoomAction(action, roomCode, pin) {
    this.#onStatus('connecting');
    await this.#connectSignaling();
    const response = new Promise((resolve, reject) => {
      this.#roomRequest = { action, resolve, reject };
    });
    this.#webSocket.send(JSON.stringify({ type: action, roomCode, ...(pin ? { pin } : {}) }));
    const result = await response;
    this.#roomCode = result.roomCode;
    this.#sessionToken = result.sessionToken;
    this.#explicitlyLeft = false;
    this.#peerPresent = false;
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
      this.#webSocket = undefined;
      this.#resumePending = false;
      this.#restartRequested = false;
      if (this.#explicitlyLeft || !this.#sessionToken) {
        this.#handleDisconnect('Signaling connection closed.');
        return;
      }
      if (!this.isConnected) this.#onStatus('connecting');
      this.#scheduleReconnect();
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
        this.#resumePending = false;
        this.#onError(error);
        if (error.code === 'SESSION_EXPIRED') {
          this.#sessionToken = undefined;
          this.#roomCode = undefined;
          this.#peerPresent = false;
          this.#resetPeerConnection();
          this.#onStatus('peer-disconnected');
        }
      }
      return;
    }

    if (message.type === 'room-created' || message.type === 'room-joined') {
      const request = this.#roomRequest;
      if (request) {
        this.#roomRequest = undefined;
        request.resolve({ roomCode: message.roomCode, sessionToken: message.sessionToken });
      }
      return;
    }

    if (message.type === 'room-resumed') {
      this.#resumePending = false;
      this.#roomCode = message.roomCode;
      this.#sessionToken = message.sessionToken;
      this.#role = message.role;
      this.#peerPresent = Boolean(message.peerConnected);
      this.#reconnectAttempt = 0;
      this.#onRoom(message.roomCode, 'resume');
      if (this.isConnected) this.#onStatus('connected');
      else if (this.#peerPresent) {
        this.#onStatus('connecting');
        if (this.#role === 'creator') void this.#createOffer().catch((error) => this.#onError(error));
      } else this.#onStatus('waiting');
      return;
    }

    if (message.type === 'peer-joined') {
      this.#peerPresent = true;
      if (this.isConnected) this.#onStatus('connected');
      else {
        this.#onStatus('connecting');
        if (this.#role === 'creator') await this.#createOffer();
      }
      return;
    }

    if (message.type === 'peer-disconnected') {
      this.#peerPresent = false;
      if (!this.isConnected) this.#resetPeerConnection();
      if (!this.#explicitlyLeft) this.#onStatus(this.isConnected ? 'connected' : 'waiting');
      return;
    }

    if (message.type === 'room-ended') {
      clearTimeout(this.#reconnectTimer);
      this.#reconnectTimer = undefined;
      this.#explicitlyLeft = true;
      this.#sessionToken = undefined;
      this.#roomCode = undefined;
      this.#peerPresent = false;
      this.#resetPeerConnection();
      this.#onStatus('peer-disconnected');
      this.#onError(new Error('The other device left the room.'));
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
      return;
    }
    if (message.type === 'restart') {
      if (this.#role === 'creator' && !this.#explicitlyLeft) {
        this.#resetPeerConnection();
        this.#onStatus('connecting');
        await this.#createOffer();
      }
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
    peerConnection.addEventListener('track', (event) => this.#onRemoteStream(event.streams?.[0]));
    return peerConnection;
  }

  async #createOffer(force = false) {
    if (this.#offerInProgress || this.#explicitlyLeft || !this.#peerPresent || (this.isConnected && !force)) return;
    this.#offerInProgress = true;
    try {
      const peerConnection = this.#createPeerConnection();
      if (!this.#dataChannel) {
        this.#attachDataChannel(peerConnection.createDataChannel('dropbeam', { ordered: true }));
      }
      const offer = await peerConnection.createOffer();
      await peerConnection.setLocalDescription(offer);
      this.#sendSignal('offer', peerConnection.localDescription.toJSON?.() ?? peerConnection.localDescription);
    } finally {
      this.#offerInProgress = false;
    }
  }

  async #acceptOffer(description) {
    this.#restartRequested = false;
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
    this.#restartRequested = false;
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
      this.#startKeepalive(channel);
      this.#onStatus('connected');
      this.#onDataChannel(channel);
    });
    channel.addEventListener('message', (event) => {
      if (isKeepalive(event.data)) return;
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
      this.#startKeepalive(channel);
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
    this.#resetPeerConnection();
    this.#onStatus(this.#sessionToken ? (this.#peerPresent ? 'connecting' : 'waiting') : 'peer-disconnected');
    if (message) this.#onError(new Error(message));
    if (this.#peerPresent && !this.#explicitlyLeft) {
      if (this.#role === 'creator') {
        queueMicrotask(() => void this.#createOffer().catch((error) => this.#onError(error)));
      } else this.#requestPeerRestart();
    }
  }

  #resetPeerConnection() {
    this.#clearIceDisconnectTimer();
    clearInterval(this.#keepaliveTimer);
    this.#keepaliveTimer = undefined;
    const dataChannel = this.#dataChannel;
    const peerConnection = this.#peerConnection;
    this.#dataChannel = undefined;
    this.#peerConnection = undefined;
    dataChannel?.close();
    peerConnection?.close();
    this.#pendingCandidates = [];
  }

  #startKeepalive(channel) {
    clearInterval(this.#keepaliveTimer);
    this.#keepaliveTimer = setInterval(() => {
      if (this.#dataChannel !== channel || channel.readyState !== 'open') return;
      try { channel.send(JSON.stringify({ type: 'keepalive' })); } catch { /* Channel state events handle a dropped peer. */ }
    }, this.#keepaliveIntervalMs);
    this.#keepaliveTimer.unref?.();
  }

  #requestPeerRestart() {
    if (this.#restartRequested || !this.#peerPresent || this.#role !== 'joiner') return;
    if (this.#webSocket?.readyState !== WebSocket.OPEN) return;
    this.#restartRequested = true;
    this.#webSocket.send(JSON.stringify({ type: 'restart', data: {} }));
  }

  #scheduleReconnect() {
    if (this.#explicitlyLeft || !this.#sessionToken || this.#reconnectTimer) return;
    const delay = Math.min(this.#reconnectBaseDelayMs * (2 ** this.#reconnectAttempt), 10_000);
    this.#reconnectAttempt += 1;
    this.#reconnectTimer = setTimeout(() => {
      this.#reconnectTimer = undefined;
      void this.#reconnectSignaling();
    }, delay);
    this.#reconnectTimer.unref?.();
  }

  async #reconnectSignaling() {
    if (this.#explicitlyLeft || !this.#sessionToken || this.#reconnecting || this.#resumePending) return;
    this.#reconnecting = true;
    try {
      await this.#connectSignaling();
      if (this.#explicitlyLeft || !this.#sessionToken) return;
      this.#resumePending = true;
      this.#webSocket.send(JSON.stringify({ type: 'resume', sessionToken: this.#sessionToken }));
    } catch {
      this.#resumePending = false;
      this.#scheduleReconnect();
    } finally {
      this.#reconnecting = false;
    }
  }

  #clearIceDisconnectTimer() {
    if (this.#iceDisconnectTimer !== undefined) {
      clearTimeout(this.#iceDisconnectTimer);
      this.#iceDisconnectTimer = undefined;
    }
  }
}
