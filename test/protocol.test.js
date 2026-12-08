import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  BACKPRESSURE_HIGH_WATERMARK,
  BACKPRESSURE_LOW_WATERMARK,
  CHUNK_SIZE,
  MAX_TRANSFER_SIZE,
  MAX_IN_MEMORY_TRANSFER_SIZE,
  MAX_IN_FLIGHT_CHUNKS,
  ChunkedReceiver,
  ChunkedSender,
  MESSAGE_TYPES,
  computeSha256Hex,
  createClipboardTextMessage,
  parseClipboardTextMessage,
  validateTransferSize,
} from '../public/js/protocol.js';

class MockDataChannel extends EventTarget {
  readyState = 'open';
  bufferedAmount = 0;
  bufferedAmountLowThreshold = 0;
  messages = [];
  onHighWatermark;
  onSend;

  send(data) {
    if (this.readyState !== 'open') throw new Error('channel is closed');
    const byteLength = typeof data === 'string'
      ? new TextEncoder().encode(data).byteLength
      : data.byteLength;
    this.messages.push(typeof data === 'string' ? data : data instanceof ArrayBuffer ? data.slice(0) : data.slice());
    this.onSend?.(data);
    const previous = this.bufferedAmount;
    this.bufferedAmount += byteLength;
    this.onHighWatermark?.(this, previous);
  }

  drain(amount) {
    const wasAboveLow = this.bufferedAmount > this.bufferedAmountLowThreshold;
    this.bufferedAmount = amount;
    if (wasAboveLow && amount <= this.bufferedAmountLowThreshold) {
      this.dispatchEvent(new Event('bufferedamountlow'));
    }
  }

  disconnect() {
    this.readyState = 'closed';
    this.dispatchEvent(new Event('close'));
  }
}

function binaryMessages(messages) {
  return messages.filter((message) => typeof message !== 'string');
}

function controlMessages(messages) {
  return messages
    .filter((message) => typeof message === 'string')
    .map((message) => JSON.parse(message));
}

function connectReceiverMock(channel, sender, receiver = new ChunkedReceiver()) {
  let peerQueue = Promise.resolve();
  let completed;
  channel.onSend = (message) => {
    peerQueue = peerQueue.then(async () => {
      const result = await receiver.handle(message);
      if (result?.type === MESSAGE_TYPES.FILE_READY || result?.type === MESSAGE_TYPES.FILE_CHUNK_ACK) {
        sender.handleControlMessage(result);
      } else if (result?.blob || result?.savedToDisk || result?.streamed) completed = result;
    });
  };
  return { receiver, flush: () => peerQueue, get completed() { return completed; } };
}

async function transferBytes(bytes, options = {}) {
  const channel = new MockDataChannel();
  const sender = new ChunkedSender(channel, options);
  const peer = connectReceiverMock(channel, sender);
  const sending = sender.send(bytes, { transferId: 'transfer-1', filename: 'test.bin' });
  const metadata = await sending;
  await peer.flush();
  return { channel, sender, receiver: peer.receiver, metadata, completed: peer.completed };
}

test('protocol constants match the v1 transfer limits and message names', () => {
  assert.equal(CHUNK_SIZE, 65_536);
  assert.equal(BACKPRESSURE_HIGH_WATERMARK, 1_048_576);
  assert.equal(BACKPRESSURE_LOW_WATERMARK, 262_144);
  assert.equal(MAX_IN_FLIGHT_CHUNKS, 16);
  assert.deepEqual(Object.values(MESSAGE_TYPES), [
    'file-meta',
    'file-complete',
    'file-abort',
    'file-pause',
    'file-resume',
    'file-ready',
    'file-chunk-ack',
    'keepalive',
    'clipboard-text',
    'scratchpad-update',
  ]);
});

test('50 GiB transfer limit allows large stream metadata but caps in-memory receiver mode', () => {
  assert.equal(MAX_TRANSFER_SIZE, 50 * 1024 * 1024 * 1024);
  assert.equal(validateTransferSize(MAX_TRANSFER_SIZE), MAX_TRANSFER_SIZE);
  assert.equal(validateTransferSize(50 * 1024 ** 3), 50 * 1024 ** 3);
  assert.throws(() => validateTransferSize(MAX_TRANSFER_SIZE + 1), /50 GiB/);

  const receiver = new ChunkedReceiver();
  const metadata = {
    type: MESSAGE_TYPES.FILE_META,
    transferId: 'large-stream',
    filename: 'large.bin',
    mimeType: 'application/octet-stream',
    size: MAX_TRANSFER_SIZE,
    chunkSize: CHUNK_SIZE,
    chunkCount: Math.ceil(MAX_TRANSFER_SIZE / CHUNK_SIZE),
  };
  assert.throws(() => receiver.start(metadata), /streaming sink/);
  let written = 0;
  const writer = {
    async write(chunk) { written += chunk.byteLength; },
    async close() {},
    async abort() {},
  };
  assert.equal(receiver.start(metadata, { writable: writer }).totalSize, metadata.size);
  assert.equal(receiver.isReceiving, true);
  receiver.disconnect();
  assert.equal(written, 0);
  assert.equal(MAX_IN_MEMORY_TRANSFER_SIZE, 128 * 1024 * 1024);
  assert.equal(receiver.isReceiving, false);
});

test('small, exact-multiple, and non-multiple files chunk at exactly 64 KiB and reassemble', async (t) => {
  const cases = [
    { name: 'small file', size: 37, chunkLengths: [37] },
    { name: 'exact multiple', size: CHUNK_SIZE * 2, chunkLengths: [CHUNK_SIZE, CHUNK_SIZE] },
    { name: 'non-multiple', size: CHUNK_SIZE + 23, chunkLengths: [CHUNK_SIZE, 23] },
    { name: 'empty file', size: 0, chunkLengths: [] },
  ];

  for (const scenario of cases) {
    await t.test(scenario.name, async () => {
      const source = Uint8Array.from({ length: scenario.size }, (_, index) => (index * 17) % 256);
      const { channel, receiver, metadata, completed } = await transferBytes(source);
      const chunks = binaryMessages(channel.messages);
      assert.deepEqual(chunks.map((chunk) => chunk.byteLength), scenario.chunkLengths);
      assert.equal(metadata.chunkCount, scenario.chunkLengths.length);
      assert.equal(metadata.type, MESSAGE_TYPES.FILE_META);
      assert.equal(completed.type, MESSAGE_TYPES.FILE_META);
      assert.equal(completed.transferId, 'transfer-1');
      assert.deepEqual(new Uint8Array(await completed.blob.arrayBuffer()), source);
      assert.equal(receiver.isReceiving, false);

      const controls = controlMessages(channel.messages);
      assert.deepEqual(controls.map(({ type }) => type), [MESSAGE_TYPES.FILE_META, MESSAGE_TYPES.FILE_COMPLETE]);
    });
  }
});

test('streaming sender reads each Blob slice once and hashes while sending', async () => {
  const bytes = Uint8Array.from({ length: CHUNK_SIZE * 2 + 9 }, (_, index) => (index * 5) % 251);
  const file = new Blob([bytes], { type: 'application/octet-stream' });
  const originalSlice = file.slice.bind(file);
  const readRanges = [];
  file.slice = (start, end) => {
    readRanges.push([start, end]);
    const part = originalSlice(start, end);
    return { arrayBuffer: () => part.arrayBuffer() };
  };
  const channel = new MockDataChannel();
  const sender = new ChunkedSender(channel);
  const peer = connectReceiverMock(channel, sender);
  const metadata = await sender.send(file, { transferId: 'slice-once' });
  await peer.flush();

  assert.deepEqual(readRanges, [
    [0, CHUNK_SIZE],
    [CHUNK_SIZE, CHUNK_SIZE * 2],
    [CHUNK_SIZE * 2, bytes.byteLength],
  ]);
  assert.equal(metadata.sha256, await computeSha256Hex(bytes));
  assert.deepEqual(new Uint8Array(await peer.completed.blob.arrayBuffer()), bytes);
});

test('streaming receiver writes each chunk to its sink and returns no Blob', async () => {
  const bytes = Uint8Array.from({ length: CHUNK_SIZE + 13 }, (_, index) => index % 253);
  const channel = new MockDataChannel();
  const sender = new ChunkedSender(channel);
  const receiver = new ChunkedReceiver();
  const writes = [];
  let closed = false;
  let completed;
  let peerQueue = Promise.resolve();
  channel.onSend = (message) => {
    peerQueue = peerQueue.then(async () => {
      if (typeof message === 'string') {
        const control = JSON.parse(message);
        if (control.type === MESSAGE_TYPES.FILE_META) {
          receiver.start(control, {
            writable: {
              async write(chunk) { writes.push(chunk.byteLength); },
              async close() { closed = true; },
              async abort() {},
            },
          });
          sender.handleControlMessage({ type: MESSAGE_TYPES.FILE_READY, transferId: control.transferId });
          return;
        }
        const result = await receiver.handle(control);
        if (result?.savedToDisk) completed = result;
        return;
      }
      const acknowledgement = await receiver.handle(message);
      sender.handleControlMessage(acknowledgement);
    });
  };

  await sender.send(bytes, { transferId: 'disk-stream', filename: 'large.bin' });
  await peerQueue;
  assert.deepEqual(writes, [CHUNK_SIZE, 13]);
  assert.equal(closed, true);
  assert.equal(completed.savedToDisk, true);
  assert.equal(completed.blob, undefined);
  assert.equal(completed.sha256, await computeSha256Hex(bytes));
});

test('sender pauses at high bufferedAmount and resumes on bufferedamountlow', async () => {
  const highWatermark = CHUNK_SIZE * 3;
  const lowWatermark = CHUNK_SIZE;
  const channel = new MockDataChannel();
  const sender = new ChunkedSender(channel, { highWatermark, lowWatermark });
  const peer = connectReceiverMock(channel, sender);
  const bytes = new Uint8Array(CHUNK_SIZE * 9);
  const pauseCounts = [];
  let drainScheduled = false;

  channel.onHighWatermark = (mock, previous) => {
    if (previous < highWatermark && mock.bufferedAmount >= highWatermark && !drainScheduled) {
      drainScheduled = true;
      const countAtPause = binaryMessages(mock.messages).length;
      setTimeout(() => {
        pauseCounts.push(countAtPause);
        assert.equal(binaryMessages(mock.messages).length, countAtPause, 'sender must not send while above high watermark');
        mock.drain(lowWatermark);
        drainScheduled = false;
      }, 10);
    }
  };

  const metadata = await sender.send(bytes, { transferId: 'backpressure-test' });
  await peer.flush();
  assert.equal(metadata.chunkCount, 9);
  assert.ok(pauseCounts.length >= 2, 'large transfer should pause more than once');
  assert.equal(binaryMessages(channel.messages).length, 9);
});

test('SHA-256 is verified and corrupted file data fails completion', async () => {
  const source = Uint8Array.from({ length: CHUNK_SIZE + 11 }, (_, index) => index % 251);
  const { channel, completed } = await transferBytes(source);
  assert.equal(completed.sha256, await computeSha256Hex(source));

  const receiver = new ChunkedReceiver();
  const metadata = JSON.parse(channel.messages[0]);
  receiver.start(metadata);
  const [firstChunk, finalChunk] = binaryMessages(channel.messages);
  await receiver.addChunk(firstChunk);
  const corrupted = new Uint8Array(finalChunk);
  corrupted[0] ^= 0xff;
  await receiver.addChunk(corrupted);
  const expectedHash = controlMessages(channel.messages).find(({ type }) => type === MESSAGE_TYPES.FILE_COMPLETE).sha256;
  await assert.rejects(receiver.complete(metadata.transferId, expectedHash), /SHA-256 digest does not match/);
  assert.equal(receiver.isReceiving, false, 'failed integrity check must discard partial buffers');
});

test('sender aborts cleanly while waiting for backpressure and emits file-abort', async () => {
  const channel = new MockDataChannel();
  const sender = new ChunkedSender(channel, { highWatermark: CHUNK_SIZE, lowWatermark: 0 });
  connectReceiverMock(channel, sender);
  const sending = sender.send(new Uint8Array(CHUNK_SIZE * 3), { transferId: 'cancel-me' });

  while (binaryMessages(channel.messages).length === 0) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  sender.abort('user cancelled');
  await assert.rejects(sending, /user cancelled/);
  const abort = controlMessages(channel.messages).find(({ type }) => type === MESSAGE_TYPES.FILE_ABORT);
  assert.deepEqual(abort, { type: MESSAGE_TYPES.FILE_ABORT, transferId: 'cancel-me', reason: 'user cancelled' });
});

test('sender sends file-abort after a channel send failure to release receiver buffers', async () => {
  const channel = new MockDataChannel();
  const sender = new ChunkedSender(channel);
  const peer = connectReceiverMock(channel, sender);
  const originalSend = channel.send.bind(channel);
  let chunksSent = 0;
  channel.send = (data) => {
    if (typeof data !== 'string' && ++chunksSent === 2) throw new Error('mock chunk send failure');
    originalSend(data);
  };
  await assert.rejects(sender.send(new Uint8Array(CHUNK_SIZE * 2), { transferId: 'failed-send' }), /mock chunk send failure/);
  await peer.flush();
  assert.equal(controlMessages(channel.messages).at(-1).type, MESSAGE_TYPES.FILE_ABORT);

  assert.equal(peer.receiver.isReceiving, false);
});

test('receiver abort and disconnect discard partial chunks', async () => {
  const source = new Uint8Array(CHUNK_SIZE + 3);
  const metadata = {
    type: MESSAGE_TYPES.FILE_META,
    transferId: 'partial',
    filename: 'partial.bin',
    mimeType: 'application/octet-stream',
    size: source.byteLength,
    chunkSize: CHUNK_SIZE,
    chunkCount: 2,
    sha256: await computeSha256Hex(source),
  };
  const receiver = new ChunkedReceiver();

  receiver.start(metadata);
  await receiver.addChunk(source.subarray(0, CHUNK_SIZE));
  assert.equal(receiver.progress.receivedBytes, CHUNK_SIZE);
  assert.deepEqual(await receiver.handle({ type: MESSAGE_TYPES.FILE_ABORT, transferId: 'partial', reason: 'cancelled' }), {
    aborted: true,
    reason: 'cancelled',
  });
  assert.equal(receiver.isReceiving, false);
  await assert.rejects(receiver.addChunk(source.subarray(CHUNK_SIZE)), /no transfer is active/);

  receiver.start(metadata);
  await receiver.addChunk(source.subarray(0, CHUNK_SIZE));
  receiver.disconnect();
  assert.equal(receiver.isReceiving, false);
  assert.equal(receiver.progress, undefined);
  await assert.rejects(receiver.addChunk(source.subarray(CHUNK_SIZE)), /no transfer is active/);
});

test('receiver rejects malformed metadata and unexpected or incorrectly sized chunks', async () => {
  const receiver = new ChunkedReceiver();
  const metadata = {
    type: MESSAGE_TYPES.FILE_META,
    transferId: 'bad-meta',
    filename: 'bad.bin',
    mimeType: 'application/octet-stream',
    size: CHUNK_SIZE + 1,
    chunkSize: CHUNK_SIZE,
    chunkCount: 1,
  };
  assert.throws(() => receiver.start(metadata), /chunk count does not match/);
  await assert.rejects(receiver.addChunk(new Uint8Array(1)), /no transfer is active/);

  metadata.chunkCount = 2;
  receiver.start(metadata);
  await receiver.addChunk(new Uint8Array(CHUNK_SIZE));
  assert.throws(() => receiver.start({ ...metadata, transferId: 'unexpected-second-transfer' }), /already active/);
  assert.equal(receiver.isReceiving, false, 'unexpected metadata must discard an active partial transfer');

  receiver.start(metadata);
  await assert.rejects(receiver.addChunk(new Uint8Array(1)), /unexpected size/);
  assert.equal(receiver.isReceiving, false, 'invalid chunk must clear partial state');
});

test('clipboard text framing accepts text and rejects malformed clipboard messages', () => {
  const message = createClipboardTextMessage('hello from the clipboard');
  assert.deepEqual(message, { type: MESSAGE_TYPES.CLIPBOARD_TEXT, text: 'hello from the clipboard' });
  assert.deepEqual(parseClipboardTextMessage(JSON.stringify(message)), message);
  assert.deepEqual(parseClipboardTextMessage({ type: MESSAGE_TYPES.CLIPBOARD_TEXT, text: '' }), {
    type: MESSAGE_TYPES.CLIPBOARD_TEXT,
    text: '',
  });
  assert.throws(() => createClipboardTextMessage(new Uint8Array([1])), /must be text/);
  assert.throws(() => parseClipboardTextMessage('{'), /valid JSON/);
  assert.throws(() => parseClipboardTextMessage({ type: MESSAGE_TYPES.CLIPBOARD_TEXT, text: 42 }), /Invalid clipboard/);
});

test('receiver ignores keepalive control messages without affecting transfer state', async () => {
  const receiver = new ChunkedReceiver();
  assert.deepEqual(await receiver.handle({ type: MESSAGE_TYPES.KEEPALIVE }), { type: MESSAGE_TYPES.KEEPALIVE });
  assert.equal(receiver.isReceiving, false);
});

test('file pause and resume continue from the next chunk and preserve SHA-256', async () => {
  const bytes = Uint8Array.from({ length: CHUNK_SIZE * 3 + 17 }, (_, i) => i % 239);
  const channel = new MockDataChannel();
  let sender;
  let paused = false;
  const senderControl = (message) => {
    const control = typeof message === 'string' ? JSON.parse(message) : undefined;
    if (control?.type === MESSAGE_TYPES.FILE_META) sender.handleControlMessage({ type: MESSAGE_TYPES.FILE_READY, transferId: control.transferId });
    if (control?.type === MESSAGE_TYPES.FILE_PAUSE) paused = true;
    if (control?.type === MESSAGE_TYPES.FILE_RESUME) paused = false;
    if (message instanceof Uint8Array || message instanceof ArrayBuffer) {
      const index = binaryMessages(channel.messages).length - 1;
      sender.handleControlMessage({ type: MESSAGE_TYPES.FILE_CHUNK_ACK, transferId: 'pause-test', chunkIndex: index });
    }
  };
  channel.onSend = senderControl;
  sender = new ChunkedSender(channel, { onProgress: ({ sentBytes }) => { if (sentBytes === CHUNK_SIZE) sender.pause(); } });
  const pending = sender.send(bytes, { transferId: 'pause-test', filename: 'pause.bin' });
  while (!paused) await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(binaryMessages(channel.messages).length, 1);
  sender.resume();
  const result = await pending;
  assert.equal(binaryMessages(channel.messages).length, 4);
  assert.equal(result.sha256, await computeSha256Hex(bytes));
});

test('burn-after-reading and scratchpad payloads validate and preserve their framing', async () => {
  const burn = createClipboardTextMessage('secret note', { burnAfterSeconds: 15 });
  assert.deepEqual(parseClipboardTextMessage(JSON.stringify(burn)), burn);
  assert.throws(() => parseClipboardTextMessage({ ...burn, burnAfterSeconds: 30 }), /burn timer/i);
  const receiver = new ChunkedReceiver();
  assert.deepEqual(await receiver.handle({ type: MESSAGE_TYPES.SCRATCHPAD_UPDATE, text: 'shared edit' }), {
    type: MESSAGE_TYPES.SCRATCHPAD_UPDATE,
    text: 'shared edit',
  });
  await assert.rejects(receiver.handle({ type: MESSAGE_TYPES.SCRATCHPAD_UPDATE, text: 3 }), /scratchpad/i);
});
