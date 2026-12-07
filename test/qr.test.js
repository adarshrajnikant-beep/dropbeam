import assert from 'node:assert/strict';
import { test } from 'node:test';
import { encodeQrMatrix } from '../public/js/qr.js';

test('QR encoder returns valid-sized binary matrices for room URLs', () => {
  const matrix = encodeQrMatrix('https://dropbeam.example/?room=ABC234');
  assert.ok([21, 25, 29, 33, 37].includes(matrix.length));
  assert.ok(matrix.every((row) => row.length === matrix.length));
  assert.ok(matrix.flat().every((module) => typeof module === 'boolean'));
  assert.deepEqual(matrix.slice(0, 7).map((row) => row.slice(0, 7)), [
    [true, true, true, true, true, true, true],
    [true, false, false, false, false, false, true],
    [true, false, true, true, true, false, true],
    [true, false, true, true, true, false, true],
    [true, false, true, true, true, false, true],
    [true, false, false, false, false, false, true],
    [true, true, true, true, true, true, true],
  ]);
});

test('QR encoder rejects non-text and unsupported long payloads', () => {
  assert.throws(() => encodeQrMatrix(new Uint8Array([1])), /must be text/);
  assert.throws(() => encodeQrMatrix('x'.repeat(107)), /too long/);
});
