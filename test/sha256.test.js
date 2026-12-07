import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { test } from 'node:test';
import { Sha256, createSha256 } from '../public/js/sha256.js';

async function nativeDigest(bytes) {
  const digest = await webcrypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

test('incremental SHA-256 matches Web Crypto for empty, small, and multi-chunk input', async () => {
  const inputs = [
    new Uint8Array(),
    new TextEncoder().encode('DropBeam streaming digest ✓'),
    Uint8Array.from({ length: 3 * 1024 * 1024 + 77 }, (_, index) => (index * 29 + 7) % 256),
  ];

  for (const input of inputs) {
    const hasher = createSha256();
    const step = 19_337;
    for (let offset = 0; offset < input.byteLength; offset += step) {
      hasher.update(input.subarray(offset, Math.min(offset + step, input.byteLength)));
    }
    assert.equal(hasher.digestHex(), await nativeDigest(input));
  }
});

test('incremental SHA-256 handles block boundaries and rejects updates after digest', async () => {
  for (const size of [55, 56, 63, 64, 65, 127, 128, 129]) {
    const input = Uint8Array.from({ length: size }, (_, index) => index % 256);
    const hasher = new Sha256();
    for (const byte of input) hasher.update(Uint8Array.of(byte));
    assert.equal(hasher.digestHex(), await nativeDigest(input));
    assert.throws(() => hasher.update(new Uint8Array([1])), /already finalized/);
  }
});
