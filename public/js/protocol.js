import { createSha256 } from './sha256.js';

export const CHUNK_SIZE = 64 * 1024;
export const BACKPRESSURE_HIGH_WATERMARK = 1024 * 1024;
export const BACKPRESSURE_LOW_WATERMARK = 256 * 1024;
export const MAX_TRANSFER_SIZE = 50 * 1024 * 1024 * 1024;
export const MAX_IN_MEMORY_TRANSFER_SIZE = 128 * 1024 * 1024;
export const MAX_IN_FLIGHT_CHUNKS = 16;

export const MESSAGE_TYPES = Object.freeze({
  FILE_META: 'file-meta',
  FILE_COMPLETE: 'file-complete',
  FILE_ABORT: 'file-abort',
  FILE_PAUSE: 'file-pause',
  FILE_RESUME: 'file-resume',
  FILE_READY: 'file-ready',
  FILE_CHUNK_ACK: 'file-chunk-ack',
  KEEPALIVE: 'keepalive',
  CLIPBOARD_TEXT: 'clipboard-text',
  SCRATCHPAD_UPDATE: 'scratchpad-update',
});

function asUint8Array(value) {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  throw new TypeError('Expected a Blob, ArrayBuffer, or typed array.');
}

export async function computeSha256Hex(value) {
  const hasher = createSha256();
  if (typeof Blob !== 'undefined' && value instanceof Blob) {
    for (let offset = 0; offset < value.size; offset += CHUNK_SIZE) {
      hasher.update(new Uint8Array(await value.slice(offset, offset + CHUNK_SIZE).arrayBuffer()));
    }
  } else {
    hasher.update(asUint8Array(value));
  }
  return hasher.digestHex();
}

function getSourceSize(source) {
  if (typeof Blob !== 'undefined' && source instanceof Blob) return source.size;
  return asUint8Array(source).byteLength;
}

export function validateTransferSize(size) {
  if (!Number.isSafeInteger(size) || size < 0) throw new RangeError('File size must be a non-negative safe integer.');
  if (size > MAX_TRANSFER_SIZE) throw new RangeError('File exceeds the v1 transfer limit of 50 GiB.');
  return size;
}

async function getChunk(source, start, end) {
  if (typeof Blob !== 'undefined' && source instanceof Blob) {
    return source.slice(start, end).arrayBuffer();
  }
  const bytes = asUint8Array(source);
  return bytes.subarray(start, end);
}

function createTransferId() {
  if (typeof globalThis.crypto?.randomUUID === 'function') return globalThis.crypto.randomUUID();
  if (typeof globalThis.crypto?.getRandomValues !== 'function') {
    throw new Error('Secure randomness is unavailable for transfer IDs.');
  }
  const randomBytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
  return Array.from(randomBytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function encodeMessage(message) {
  return JSON.stringify(message);
}

function ensureChannelOpen(channel) {
  if (channel.readyState !== undefined && channel.readyState !== 'open') {
    throw new Error('DataChannel is not open.');
  }
}

function addChannelListener(channel, type, listener) {
  if (typeof channel.addEventListener === 'function') {
    channel.addEventListener(type, listener);
    return () => channel.removeEventListener(type, listener);
  }
  if (typeof channel.on === 'function') {
    channel.on(type, listener);
    return () => channel.off?.(type, listener) ?? channel.removeListener?.(type, listener);
  }
  throw new TypeError('DataChannel must support event listeners.');
}

function sendControlMessage(channel, message) {
  ensureChannelOpen(channel);
  channel.send(encodeMessage(message));
}

export function createClipboardTextMessage(text, { burnAfterSeconds } = {}) {
  if (typeof text !== 'string') throw new TypeError('Clipboard content must be text.');
  if (burnAfterSeconds !== undefined && burnAfterSeconds !== 15) throw new RangeError('Burn timer must be 15 seconds.');
  return { type: MESSAGE_TYPES.CLIPBOARD_TEXT, text, ...(burnAfterSeconds ? { burnAfterSeconds } : {}) };
}

export function parseClipboardTextMessage(message) {
  let parsed = message;
  if (typeof message === 'string') {
    try {
      parsed = JSON.parse(message);
    } catch {
      throw new TypeError('Clipboard message must be valid JSON.');
    }
  }
  if (
    !parsed
    || typeof parsed !== 'object'
    || parsed.type !== MESSAGE_TYPES.CLIPBOARD_TEXT
    || typeof parsed.text !== 'string'
  ) {
    throw new TypeError('Invalid clipboard text message.');
  }
  if (parsed.burnAfterSeconds !== undefined && parsed.burnAfterSeconds !== 15) throw new TypeError('Invalid burn timer.');
  return { type: MESSAGE_TYPES.CLIPBOARD_TEXT, text: parsed.text, ...(parsed.burnAfterSeconds ? { burnAfterSeconds: 15 } : {}) };
}

export class ChunkedSender {
  #channel;
  #highWatermark;
  #lowWatermark;
  #onProgress;
  #active = false;
  #abortReason;
  #transferId;
  #wakeWaiters = new Set();
  #readyResolve;
  #readyReject;
  #isReady = false;
  #inFlight = new Set();
  #ackWaiters = new Set();
  #paused = false;
  #resumeWaiters = new Set();

  constructor(channel, {
    highWatermark = BACKPRESSURE_HIGH_WATERMARK,
    lowWatermark = BACKPRESSURE_LOW_WATERMARK,
    onProgress = () => {},
  } = {}) {
    if (!channel || typeof channel.send !== 'function') throw new TypeError('A DataChannel is required.');
    if (!Number.isFinite(highWatermark) || highWatermark <= 0) throw new RangeError('Invalid high watermark.');
    if (!Number.isFinite(lowWatermark) || lowWatermark < 0 || lowWatermark >= highWatermark) {
      throw new RangeError('Low watermark must be non-negative and below the high watermark.');
    }
    this.#channel = channel;
    this.#highWatermark = highWatermark;
    this.#lowWatermark = lowWatermark;
    this.#onProgress = onProgress;
  }

  async send(source, { transferId = createTransferId(), filename, mimeType } = {}) {
    if (this.#active) throw new Error('This sender is already transferring a file.');
    this.#active = true;
    this.#abortReason = undefined;
    this.#transferId = transferId;
    this.#isReady = false;

    const channel = this.#channel;
    const onLow = () => this.#wakeWaiters.forEach((wake) => wake());
    const onClose = () => this.abort('DataChannel disconnected.');
    let metadataSent = false;
    if ('bufferedAmountLowThreshold' in channel) channel.bufferedAmountLowThreshold = this.#lowWatermark;
    const removeLowListener = addChannelListener(channel, 'bufferedamountlow', onLow);
    const removeCloseListener = addChannelListener(channel, 'close', onClose);

    try {
      const totalSize = validateTransferSize(getSourceSize(source));
      const chunkCount = Math.ceil(totalSize / CHUNK_SIZE);
      const metadata = {
        type: MESSAGE_TYPES.FILE_META,
        transferId,
        filename: filename ?? source.name ?? 'file',
        mimeType: mimeType ?? source.type ?? 'application/octet-stream',
        size: totalSize,
        chunkSize: CHUNK_SIZE,
        chunkCount,
      };
      sendControlMessage(channel, metadata);
      metadataSent = true;
      await this.#waitForReady();

      let sentBytes = 0;
      const hasher = createSha256();
      for (let index = 0; index < chunkCount; index += 1) {
        await this.#waitUntilResumed();
        this.#throwIfAborted();
        await this.#waitForBufferSpace();
        await this.#waitForAckCapacity();
        this.#throwIfAborted();
        const start = index * CHUNK_SIZE;
        const chunk = await getChunk(source, start, Math.min(start + CHUNK_SIZE, totalSize));
        this.#throwIfAborted();
        ensureChannelOpen(channel);
        hasher.update(asUint8Array(chunk));
        this.#inFlight.add(index);
        channel.send(chunk);
        sentBytes += Math.min(CHUNK_SIZE, totalSize - start);
        this.#onProgress({ transferId, sentBytes, totalSize, chunkCount, chunksSent: index + 1 });
      }

      await this.#waitForAllAcks();
      this.#throwIfAborted();
      const sha256 = hasher.digestHex();
      sendControlMessage(channel, { type: MESSAGE_TYPES.FILE_COMPLETE, transferId, sha256 });
      return { ...metadata, sha256 };
    } catch (error) {
      if (!this.#abortReason && metadataSent) this.abort(error.message || 'Transfer failed.');
      if (this.#abortReason) throw new Error(this.#abortReason, { cause: error });
      throw error;
    } finally {
      this.#active = false;
      this.#paused = false;
      this.#transferId = undefined;
      this.#readyResolve = undefined;
      this.#readyReject = undefined;
      this.#isReady = false;
      this.#inFlight.clear();
      removeLowListener();
      removeCloseListener();
      this.#wakeWaiters.clear();
      this.#resumeWaiters.clear();
    }
  }

  abort(reason = 'Transfer aborted.') {
    if (!this.#active || this.#abortReason) return;
    this.#abortReason = reason;
    this.#readyReject?.(new Error(reason));
    this.#ackWaiters.forEach((wake) => wake());
    this.#resumeWaiters.forEach((wake) => wake());
    this.#resumeWaiters.clear();
    try {
      if (this.#channel.readyState === undefined || this.#channel.readyState === 'open') {
        sendControlMessage(this.#channel, {
          type: MESSAGE_TYPES.FILE_ABORT,
          transferId: this.#transferId,
          reason: String(reason),
        });
      }
    } catch {
      // A closed or failed channel cannot carry an abort notice.
    }
    this.#wakeWaiters.forEach((wake) => wake());
  }

  pause({ notifyPeer = true } = {}) {
    if (!this.#active || this.#paused) return false;
    this.#paused = true;
    if (notifyPeer) sendControlMessage(this.#channel, { type: MESSAGE_TYPES.FILE_PAUSE, transferId: this.#transferId });
    return true;
  }

  resume({ notifyPeer = true } = {}) {
    if (!this.#active || !this.#paused) return false;
    this.#paused = false;
    if (notifyPeer) sendControlMessage(this.#channel, { type: MESSAGE_TYPES.FILE_RESUME, transferId: this.#transferId });
    this.#resumeWaiters.forEach((wake) => wake());
    this.#resumeWaiters.clear();
    return true;
  }

  handleControlMessage(message) {
    if (!this.#active || message?.transferId !== this.#transferId) return false;
    if (message.type === MESSAGE_TYPES.FILE_READY) {
      this.#isReady = true;
      this.#readyResolve?.();
      return true;
    }
    if (message.type === MESSAGE_TYPES.FILE_ABORT) {
      this.#abortReason = message.reason || 'Receiver cancelled the transfer.';
      this.#readyReject?.(new Error(this.#abortReason));
      this.#ackWaiters.forEach((wake) => wake());
      return true;
    }
    if (message.type === MESSAGE_TYPES.FILE_PAUSE) return this.pause({ notifyPeer: false });
    if (message.type === MESSAGE_TYPES.FILE_RESUME) return this.resume({ notifyPeer: false });
    if (message.type === MESSAGE_TYPES.FILE_CHUNK_ACK) {
      if (!Number.isSafeInteger(message.chunkIndex) || !this.#inFlight.delete(message.chunkIndex)) return false;
      this.#ackWaiters.forEach((wake) => wake());
      return true;
    }
    return false;
  }

  async #waitForReady() {
    this.#throwIfAborted();
    if (this.#isReady) return;
    await new Promise((resolve, reject) => {
      this.#readyResolve = resolve;
      this.#readyReject = reject;
    });
    this.#readyResolve = undefined;
    this.#readyReject = undefined;
    this.#throwIfAborted();
  }

  async #waitUntilResumed() {
    if (!this.#paused) return;
    await new Promise((resolve, reject) => {
      const wake = () => {
        this.#resumeWaiters.delete(wake);
        if (this.#abortReason) reject(new Error(this.#abortReason));
        else resolve();
      };
      this.#resumeWaiters.add(wake);
    });
    this.#throwIfAborted();
  }

  async #waitForAckCapacity() {
    if (this.#inFlight.size < MAX_IN_FLIGHT_CHUNKS) return;
    await new Promise((resolve, reject) => {
      const wake = () => {
        if (this.#abortReason) {
          this.#ackWaiters.delete(wake);
          reject(new Error(this.#abortReason));
        } else if (this.#inFlight.size < MAX_IN_FLIGHT_CHUNKS) {
          this.#ackWaiters.delete(wake);
          resolve();
        }
      };
      this.#ackWaiters.add(wake);
    });
  }

  async #waitForAllAcks() {
    while (this.#inFlight.size > 0) {
      await new Promise((resolve, reject) => {
        const wake = () => {
          this.#ackWaiters.delete(wake);
          if (this.#abortReason) reject(new Error(this.#abortReason));
          else resolve();
        };
        this.#ackWaiters.add(wake);
      });
    }
  }

  #throwIfAborted() {
    if (this.#abortReason) throw new Error(this.#abortReason);
  }

  async #waitForBufferSpace() {
    const channel = this.#channel;
    ensureChannelOpen(channel);
    if ((channel.bufferedAmount ?? 0) < this.#highWatermark) return;

    await new Promise((resolve, reject) => {
      const wake = () => {
        if (this.#abortReason) {
          cleanup();
          reject(new Error(this.#abortReason));
        } else if (channel.readyState !== undefined && channel.readyState !== 'open') {
          cleanup();
          reject(new Error('DataChannel disconnected.'));
        } else if ((channel.bufferedAmount ?? 0) <= this.#lowWatermark) {
          cleanup();
          resolve();
        }
      };
      const removeCloseListener = addChannelListener(channel, 'close', wake);
      const cleanup = () => {
        this.#wakeWaiters.delete(wake);
        removeCloseListener();
      };
      this.#wakeWaiters.add(wake);
      // Recheck after registering to avoid missing a drain event.
      wake();
    });
  }
}

function validateMetadata(metadata) {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) {
    throw new TypeError('File metadata must be an object.');
  }
  if (metadata.type !== MESSAGE_TYPES.FILE_META) throw new TypeError('Unexpected message; expected file metadata.');
  if (typeof metadata.transferId !== 'string' || metadata.transferId.length === 0) {
    throw new TypeError('File metadata requires a transfer ID.');
  }
  if (typeof metadata.filename !== 'string' || typeof metadata.mimeType !== 'string') {
    throw new TypeError('File metadata requires filename and MIME type strings.');
  }
  if (!Number.isSafeInteger(metadata.size) || metadata.size < 0) throw new TypeError('Invalid file size.');
  validateTransferSize(metadata.size);
  if (metadata.chunkSize !== CHUNK_SIZE) throw new TypeError('Unsupported file chunk size.');
  const expectedChunkCount = Math.ceil(metadata.size / CHUNK_SIZE);
  if (!Number.isSafeInteger(metadata.chunkCount) || metadata.chunkCount !== expectedChunkCount) {
    throw new TypeError('File chunk count does not match its size.');
  }
  return { ...metadata };
}

export class ChunkedReceiver {
  #active;
  #onProgress;
  #onChunk;

  constructor({ onProgress = () => {}, onChunk } = {}) {
    this.#onProgress = onProgress;
    this.#onChunk = onChunk;
  }

  get isReceiving() {
    return Boolean(this.#active);
  }

  get progress() {
    if (!this.#active) return undefined;
    return {
      receivedBytes: this.#active.receivedBytes,
      totalSize: this.#active.metadata.size,
      chunksReceived: this.#active.chunksReceived,
      chunkCount: this.#active.metadata.chunkCount,
    };
  }

  start(metadata, { onChunk = this.#onChunk, writable } = {}) {
    if (this.#active) {
      this.#discard(this.#active);
      throw new Error('A file transfer is already active; previous partial data was discarded.');
    }
    const validated = validateMetadata(metadata);
    const writer = writable?.getWriter ? writable.getWriter() : writable;
    if (writer && (typeof writer.write !== 'function' || typeof writer.close !== 'function')) {
      throw new TypeError('Streaming sink must provide write() and close() methods.');
    }
    if (!writer && !onChunk && validated.size > MAX_IN_MEMORY_TRANSFER_SIZE) {
      throw new RangeError('Files above 128 MiB require a streaming sink.');
    }
    this.#active = {
      metadata: validated,
      chunks: [],
      chunksReceived: 0,
      receivedBytes: 0,
      hasher: createSha256(),
      onChunk,
      writer,
    };
    try {
      this.#onProgress(this.progress);
    } catch (error) {
      this.#discard(this.#active);
      throw error;
    }
    return this.progress;
  }

  async addChunk(chunk) {
    if (!this.#active) throw new Error('Unexpected file chunk; no transfer is active.');
    const active = this.#active;
    const bytes = asUint8Array(chunk);
    const expectedIndex = active.chunksReceived;
    if (expectedIndex >= active.metadata.chunkCount) return this.#fail('Received more chunks than declared.');
    const expectedLength = expectedIndex === active.metadata.chunkCount - 1
      ? active.metadata.size - expectedIndex * CHUNK_SIZE
      : CHUNK_SIZE;
    if (bytes.byteLength !== expectedLength) return this.#fail('File chunk has an unexpected size.');
    active.hasher.update(bytes);
    try {
      if (active.writer) await active.writer.write(bytes);
      else if (active.onChunk) await active.onChunk(bytes, expectedIndex);
      else active.chunks.push(bytes.slice());
    } catch (error) {
      this.#discard(active);
      throw new Error(`Could not write received file chunk: ${error.message}`);
    }
    if (this.#active !== active) throw new Error('Transfer was aborted or disconnected while writing.');
    active.receivedBytes += bytes.byteLength;
    if (active.receivedBytes > active.metadata.size) return this.#fail('Received more data than declared.');
    active.chunksReceived += 1;
    try {
      this.#onProgress(this.progress);
    } catch (error) {
      this.#discard(active);
      throw error;
    }
    return {
      type: MESSAGE_TYPES.FILE_CHUNK_ACK,
      transferId: active.metadata.transferId,
      chunkIndex: expectedIndex,
      progress: this.progress,
    };
  }

  async complete(transferId, sha256) {
    if (!this.#active) throw new Error('Unexpected completion; no transfer is active.');
    const active = this.#active;
    if (transferId !== active.metadata.transferId) return this.#fail('Completion transfer ID does not match.');
    if (active.chunksReceived !== active.metadata.chunkCount || active.receivedBytes !== active.metadata.size) {
      return this.#fail('File transfer ended before all declared bytes arrived.');
    }

    try {
      if (typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(sha256)) throw new TypeError('Invalid completion SHA-256 digest.');
      const digest = active.hasher.digestHex();
      if (this.#active !== active) throw new Error('Transfer was aborted or disconnected during verification.');
      if (digest !== sha256) throw new Error('File SHA-256 digest does not match.');
      if (active.writer) {
        await active.writer.close();
        active.writer.releaseLock?.();
      }
      if (this.#active !== active) throw new Error('Transfer was aborted or disconnected while finalizing the file.');
      this.#active = undefined;
      if (active.writer) return { ...active.metadata, sha256: digest, savedToDisk: true };
      if (active.onChunk) return { ...active.metadata, sha256: digest, streamed: true };
      const blob = new Blob(active.chunks, { type: active.metadata.mimeType });
      return { ...active.metadata, sha256: digest, blob };
    } catch (error) {
      if (this.#active === active) this.#discard(active);
      throw error;
    } finally {
      active.chunks.length = 0;
    }
  }

  abort(transferId) {
    if (!this.#active) return false;
    if (transferId !== undefined && transferId !== this.#active.metadata.transferId) {
      return this.#fail('Abort transfer ID does not match.');
    }
    this.#discard(this.#active);
    return true;
  }

  disconnect() {
    if (this.#active) this.#discard(this.#active);
  }

  async handle(message) {
    if (typeof message === 'string') {
      try {
        message = JSON.parse(message);
      } catch {
        if (this.#active) this.#discard(this.#active);
        throw new TypeError('Control message must be valid JSON.');
      }
    }
    if (message instanceof ArrayBuffer || ArrayBuffer.isView(message)) return this.addChunk(message);
    if (typeof Blob !== 'undefined' && message instanceof Blob) {
      return this.addChunk(await message.arrayBuffer());
    }
    if (!message || typeof message !== 'object' || Array.isArray(message)) {
      if (this.#active) this.#discard(this.#active);
      throw new TypeError('Unsupported DataChannel message.');
    }
    if (message.type === MESSAGE_TYPES.KEEPALIVE) return { type: MESSAGE_TYPES.KEEPALIVE };
    if ([MESSAGE_TYPES.FILE_PAUSE, MESSAGE_TYPES.FILE_RESUME].includes(message.type)) return { type: message.type, transferId: message.transferId };
    if (message.type === MESSAGE_TYPES.SCRATCHPAD_UPDATE) {
      if (typeof message.text !== 'string' || message.text.length > 20_000) throw new TypeError('Invalid scratchpad update.');
      return { type: MESSAGE_TYPES.SCRATCHPAD_UPDATE, text: message.text };
    }
    if (message.type === MESSAGE_TYPES.FILE_META) {
      this.start(message);
      return { type: MESSAGE_TYPES.FILE_READY, transferId: message.transferId };
    }
    if (message.type === MESSAGE_TYPES.FILE_COMPLETE) return this.complete(message.transferId, message.sha256);
    if (message.type === MESSAGE_TYPES.FILE_ABORT) {
      return { aborted: this.abort(message.transferId), reason: message.reason };
    }
    if (message.type === MESSAGE_TYPES.CLIPBOARD_TEXT) {
      try {
        return parseClipboardTextMessage(message);
      } catch (error) {
        if (this.#active) this.#discard(this.#active);
        throw error;
      }
    }
    if (this.#active) this.#discard(this.#active);
    throw new TypeError('Unexpected DataChannel control message.');
  }

  #fail(message) {
    if (this.#active) this.#discard(this.#active);
    throw new Error(message);
  }

  #discard(active) {
    if (this.#active === active) this.#active = undefined;
    active.chunks.length = 0;
    if (active.writer) {
      try { void Promise.resolve(active.writer.abort?.()).catch(() => {}); } catch { /* Best effort cleanup of an incomplete destination. */ }
    }
  }
}
