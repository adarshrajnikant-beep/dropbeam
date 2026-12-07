export const CHUNK_SIZE = 64 * 1024;
export const BACKPRESSURE_HIGH_WATERMARK = 1024 * 1024;
export const BACKPRESSURE_LOW_WATERMARK = 256 * 1024;
export const MAX_TRANSFER_SIZE = 128 * 1024 * 1024;

export const MESSAGE_TYPES = Object.freeze({
  FILE_META: 'file-meta',
  FILE_COMPLETE: 'file-complete',
  FILE_ABORT: 'file-abort',
  CLIPBOARD_TEXT: 'clipboard-text',
});

function getSubtleCrypto() {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw new Error('Web Crypto SHA-256 is unavailable in this environment.');
  return subtle;
}

function asUint8Array(value) {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  throw new TypeError('Expected a Blob, ArrayBuffer, or typed array.');
}

async function toArrayBuffer(value) {
  if (typeof Blob !== 'undefined' && value instanceof Blob) return value.arrayBuffer();
  const bytes = asUint8Array(value);
  if (bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength && bytes.buffer instanceof ArrayBuffer) {
    return bytes.buffer;
  }
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
}

export async function computeSha256Hex(value) {
  const digest = await getSubtleCrypto().digest('SHA-256', await toArrayBuffer(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function getSourceSize(source) {
  if (typeof Blob !== 'undefined' && source instanceof Blob) return source.size;
  return asUint8Array(source).byteLength;
}

export function validateTransferSize(size) {
  if (!Number.isSafeInteger(size) || size < 0) throw new RangeError('File size must be a non-negative safe integer.');
  if (size > MAX_TRANSFER_SIZE) throw new RangeError('File exceeds the v1 transfer limit of 128 MiB.');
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

export function createClipboardTextMessage(text) {
  if (typeof text !== 'string') throw new TypeError('Clipboard content must be text.');
  return { type: MESSAGE_TYPES.CLIPBOARD_TEXT, text };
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
  return { type: MESSAGE_TYPES.CLIPBOARD_TEXT, text: parsed.text };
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
      const sha256 = await computeSha256Hex(source);
      this.#throwIfAborted();
      const metadata = {
        type: MESSAGE_TYPES.FILE_META,
        transferId,
        filename: filename ?? source.name ?? 'file',
        mimeType: mimeType ?? source.type ?? 'application/octet-stream',
        size: totalSize,
        chunkSize: CHUNK_SIZE,
        chunkCount,
        sha256,
      };
      sendControlMessage(channel, metadata);
      metadataSent = true;

      let sentBytes = 0;
      for (let index = 0; index < chunkCount; index += 1) {
        this.#throwIfAborted();
        await this.#waitForBufferSpace();
        this.#throwIfAborted();
        const start = index * CHUNK_SIZE;
        const chunk = await getChunk(source, start, Math.min(start + CHUNK_SIZE, totalSize));
        this.#throwIfAborted();
        ensureChannelOpen(channel);
        channel.send(chunk);
        sentBytes += Math.min(CHUNK_SIZE, totalSize - start);
        this.#onProgress({ transferId, sentBytes, totalSize, chunkCount, chunksSent: index + 1 });
      }

      this.#throwIfAborted();
      sendControlMessage(channel, { type: MESSAGE_TYPES.FILE_COMPLETE, transferId });
      return metadata;
    } catch (error) {
      if (!this.#abortReason && metadataSent) this.abort(error.message || 'Transfer failed.');
      if (this.#abortReason) throw new Error(this.#abortReason, { cause: error });
      throw error;
    } finally {
      this.#active = false;
      this.#transferId = undefined;
      removeLowListener();
      removeCloseListener();
      this.#wakeWaiters.clear();
    }
  }

  abort(reason = 'Transfer aborted.') {
    if (!this.#active || this.#abortReason) return;
    this.#abortReason = reason;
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
  if (typeof metadata.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(metadata.sha256)) {
    throw new TypeError('Invalid SHA-256 digest.');
  }
  return { ...metadata };
}

export class ChunkedReceiver {
  #active;
  #onProgress;

  constructor({ onProgress = () => {} } = {}) {
    this.#onProgress = onProgress;
  }

  get isReceiving() {
    return Boolean(this.#active);
  }

  get progress() {
    if (!this.#active) return undefined;
    return {
      receivedBytes: this.#active.receivedBytes,
      totalSize: this.#active.metadata.size,
      chunksReceived: this.#active.chunks.length,
      chunkCount: this.#active.metadata.chunkCount,
    };
  }

  start(metadata) {
    if (this.#active) {
      this.#active = undefined;
      throw new Error('A file transfer is already active; previous partial data was discarded.');
    }
    const validated = validateMetadata(metadata);
    this.#active = { metadata: validated, chunks: [], receivedBytes: 0 };
    this.#onProgress(this.progress);
    return this.progress;
  }

  addChunk(chunk) {
    if (!this.#active) throw new Error('Unexpected file chunk; no transfer is active.');
    const active = this.#active;
    const bytes = asUint8Array(chunk);
    const expectedIndex = active.chunks.length;
    if (expectedIndex >= active.metadata.chunkCount) return this.#fail('Received more chunks than declared.');
    const expectedLength = expectedIndex === active.metadata.chunkCount - 1
      ? active.metadata.size - expectedIndex * CHUNK_SIZE
      : CHUNK_SIZE;
    if (bytes.byteLength !== expectedLength) return this.#fail('File chunk has an unexpected size.');
    active.chunks.push(bytes.slice());
    active.receivedBytes += bytes.byteLength;
    if (active.receivedBytes > active.metadata.size) return this.#fail('Received more data than declared.');
    this.#onProgress(this.progress);
    return this.progress;
  }

  async complete(transferId) {
    if (!this.#active) throw new Error('Unexpected completion; no transfer is active.');
    const active = this.#active;
    if (transferId !== active.metadata.transferId) return this.#fail('Completion transfer ID does not match.');
    if (active.chunks.length !== active.metadata.chunkCount || active.receivedBytes !== active.metadata.size) {
      return this.#fail('File transfer ended before all declared bytes arrived.');
    }

    try {
      const bytes = new Uint8Array(active.receivedBytes);
      let offset = 0;
      for (const chunk of active.chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
      }
      active.chunks.length = 0;
      const digest = await computeSha256Hex(bytes);
      if (this.#active !== active) throw new Error('Transfer was aborted or disconnected during verification.');
      if (digest !== active.metadata.sha256) throw new Error('File SHA-256 digest does not match.');
      this.#active = undefined;
      const blob = new Blob([bytes], { type: active.metadata.mimeType });
      return { ...active.metadata, blob };
    } catch (error) {
      if (this.#active === active) this.#active = undefined;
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
    this.#active = undefined;
    return true;
  }

  disconnect() {
    this.#active = undefined;
  }

  async handle(message) {
    if (typeof message === 'string') {
      try {
        message = JSON.parse(message);
      } catch {
        this.#active = undefined;
        throw new TypeError('Control message must be valid JSON.');
      }
    }
    if (message instanceof ArrayBuffer || ArrayBuffer.isView(message)) return this.addChunk(message);
    if (typeof Blob !== 'undefined' && message instanceof Blob) {
      return this.addChunk(await message.arrayBuffer());
    }
    if (!message || typeof message !== 'object' || Array.isArray(message)) {
      this.#active = undefined;
      throw new TypeError('Unsupported DataChannel message.');
    }
    if (message.type === MESSAGE_TYPES.FILE_META) return this.start(message);
    if (message.type === MESSAGE_TYPES.FILE_COMPLETE) return this.complete(message.transferId);
    if (message.type === MESSAGE_TYPES.FILE_ABORT) {
      return { aborted: this.abort(message.transferId), reason: message.reason };
    }
    if (message.type === MESSAGE_TYPES.CLIPBOARD_TEXT) {
      try {
        return parseClipboardTextMessage(message);
      } catch (error) {
        this.#active = undefined;
        throw error;
      }
    }
    this.#active = undefined;
    throw new TypeError('Unexpected DataChannel control message.');
  }

  #fail(message) {
    this.#active = undefined;
    throw new Error(message);
  }
}
