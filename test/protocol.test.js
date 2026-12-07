import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  BACKPRESSURE_HIGH_WATERMARK,
  BACKPRESSURE_LOW_WATERMARK,
  CHUNK_SIZE,
  MAX_TRANSFER_SIZE,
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

  send(data) {
    if (this.readyState !== 'open') throw new Error('channel is closed');
    const byteLength = typeof data === 'string'
      ? new TextEncoder().encode(data).byteLength
      : data.byteLength;
    this.messages.push(typeof data === 'string' ? data : data instanceof ArrayBuffer ? data.slice(0) : data.slice());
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

async function transferBytes(bytes, options = {}) {
  const channel = new MockDataChannel();
  const sender = new ChunkedSender(channel, options);
  const metadata = await sender.send(bytes, { transferId: 'transfer-1', filename: 'test.bin' });
  const receiver = new ChunkedReceiver();
  let completed;
  for (const message of channel.messages) {
    completed = await receiver.handle(message);
  }
  return { channel, sender, receiver, metadata, completed };
}

test('protocol constants match the v1 transfer limits and message names', () => {
  assert.equal(CHUNK_SIZE, 65_536);
  assert.equal(BACKPRESSURE_HIGH_WATERMARK, 1_048_576);
  assert.equal(BACKPRESSURE_LOW_WATERMARK, 262_144);
  assert.deepEqual(Object.values(MESSAGE_TYPES), [
    'file-meta',
    'file-complete',
    'file-abort',
    'clipboard-text',
  ]);
});

test('transfer size limit rejects oversized sender inputs and peer metadata before buffering', () => {
  assert.equal(validateTransferSize(MAX_TRANSFER_SIZE), MAX_TRANSFER_SIZE);
  assert.throws(() => validateTransferSize(MAX_TRANSFER_SIZE + 1), /128 MiB/);

  const receiver = new ChunkedReceiver();
  assert.throws(() => receiver.start({
    type: MESSAGE_TYPES.FILE_META,
    transferId: 'oversized',
    filename: 'large.bin',
    mimeType: 'application/octet-stream',
    size: MAX_TRANSFER_SIZE + 1,
    chunkSize: CHUNK_SIZE,
    chunkCount: Math.ceil((MAX_TRANSFER_SIZE + 1) / CHUNK_SIZE),
    sha256: '0'.repeat(64),
  }), /128 MiB/);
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

test('sender pauses at high bufferedAmount and resumes on bufferedamountlow', async () => {
  const highWatermark = CHUNK_SIZE * 3;
  const lowWatermark = CHUNK_SIZE;
  const channel = new MockDataChannel();
  const sender = new ChunkedSender(channel, { highWatermark, lowWatermark });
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
  receiver.addChunk(firstChunk);
  const corrupted = new Uint8Array(finalChunk);
  corrupted[0] ^= 0xff;
  receiver.addChunk(corrupted);
  await assert.rejects(receiver.complete(metadata.transferId), /SHA-256 digest does not match/);
  assert.equal(receiver.isReceiving, false, 'failed integrity check must discard partial buffers');
});

test('sender aborts cleanly while waiting for backpressure and emits file-abort', async () => {
  const channel = new MockDataChannel();
  const sender = new ChunkedSender(channel, { highWatermark: CHUNK_SIZE, lowWatermark: 0 });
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
  const originalSend = channel.send.bind(channel);
  let chunksSent = 0;
  channel.send = (data) => {
    if (typeof data !== 'string' && ++chunksSent === 2) throw new Error('mock chunk send failure');
    originalSend(data);
  };
  const sender = new ChunkedSender(channel);
  await assert.rejects(sender.send(new Uint8Array(CHUNK_SIZE * 2), { transferId: 'failed-send' }), /mock chunk send failure/);
  assert.equal(controlMessages(channel.messages).at(-1).type, MESSAGE_TYPES.FILE_ABORT);

  const receiver = new ChunkedReceiver();
  for (const message of channel.messages) await receiver.handle(message);
  assert.equal(receiver.isReceiving, false);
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
  receiver.addChunk(source.subarray(0, CHUNK_SIZE));
  assert.equal(receiver.progress.receivedBytes, CHUNK_SIZE);
  assert.deepEqual(await receiver.handle({ type: MESSAGE_TYPES.FILE_ABORT, transferId: 'partial', reason: 'cancelled' }), {
    aborted: true,
    reason: 'cancelled',
  });
  assert.equal(receiver.isReceiving, false);
  assert.throws(() => receiver.addChunk(source.subarray(CHUNK_SIZE)), /no transfer is active/);

  receiver.start(metadata);
  receiver.addChunk(source.subarray(0, CHUNK_SIZE));
  receiver.disconnect();
  assert.equal(receiver.isReceiving, false);
  assert.equal(receiver.progress, undefined);
  assert.throws(() => receiver.addChunk(source.subarray(CHUNK_SIZE)), /no transfer is active/);
});

test('receiver rejects malformed metadata and unexpected or incorrectly sized chunks', () => {
  const receiver = new ChunkedReceiver();
  const metadata = {
    type: MESSAGE_TYPES.FILE_META,
    transferId: 'bad-meta',
    filename: 'bad.bin',
    mimeType: 'application/octet-stream',
    size: CHUNK_SIZE + 1,
    chunkSize: CHUNK_SIZE,
    chunkCount: 1,
    sha256: '0'.repeat(64),
  };
  assert.throws(() => receiver.start(metadata), /chunk count does not match/);
  assert.throws(() => receiver.addChunk(new Uint8Array(1)), /no transfer is active/);

  metadata.chunkCount = 2;
  receiver.start(metadata);
  receiver.addChunk(new Uint8Array(CHUNK_SIZE));
  assert.throws(() => receiver.start({ ...metadata, transferId: 'unexpected-second-transfer' }), /already active/);
  assert.equal(receiver.isReceiving, false, 'unexpected metadata must discard an active partial transfer');

  receiver.start(metadata);
  assert.throws(() => receiver.addChunk(new Uint8Array(1)), /unexpected size/);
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
