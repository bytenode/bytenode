'use strict';

const assert = require('assert').strict;
const { describe, it } = require('mocha');
const {
  detectHeaderLayout,
  readStoredSourceLength,
  writeSourceLength,
  guessSourceLength,
  patchRuntimeHeader
} = require('../lib/cache-format');

const SIXTY_FOUR_BIT_ARCHES = new Set([
  'x64', 'arm64', 'ppc64', 's390x', 'mips64el', 'riscv64', 'loong64'
]);
const WORD_SIZE = SIXTY_FOUR_BIT_ARCHES.has(process.arch) ? 8 : 4;
const align = (value, alignment) => Math.ceil(value / alignment) * alignment;

const TRUSTED_HEADER_SIZE = align(60, WORD_SIZE);
const NO_TRUSTED_HEADER_SIZE = align(56, WORD_SIZE);
const LEGACY_HEADER_SIZE = align(28, WORD_SIZE);

function createCache ({ kind, payloadLength = 128, checksum = 0 }) {
  let headerSize;
  if (kind === 'legacy') headerSize = LEGACY_HEADER_SIZE;
  else if (kind === 'sha256') headerSize = NO_TRUSTED_HEADER_SIZE;
  else if (kind === 'trusted') headerSize = TRUSTED_HEADER_SIZE;
  else throw new Error(`Unknown cache kind: ${kind}`);

  const buffer = Buffer.alloc(headerSize + payloadLength);

  if (kind === 'legacy') {
    buffer.writeUInt32LE(payloadLength, 20);
  } else {
    buffer.writeUInt32LE(payloadLength, 48);
    if (kind === 'trusted') {
      buffer.writeUInt32LE(0, 52); // trusted payload length
      buffer.writeUInt32LE(checksum, 56);
    } else {
      buffer.writeUInt32LE(checksum, 52);
    }
  }

  return buffer;
}

describe('V8 code-cache header formats', function () {
  it('detects the legacy 32-bit source hash layout', () => {
    const buffer = createCache({ kind: 'legacy' });
    const layout = detectHeaderLayout(buffer, '26.14.0');

    assert.equal(layout.extended, false);
    assert.equal(layout.headerSize, LEGACY_HEADER_SIZE);
    assert.equal(layout.sourceHashOffset, 8);
    assert.equal(layout.flagHashOffset, 12);
    assert.equal(layout.payloadLengthOffset, 20);
    assert.equal(readStoredSourceLength(buffer, layout), null);
  });

  it('detects the older V8 8.8/8.9 offset shift', () => {
    const buffer = createCache({ kind: 'legacy' });
    const layout = detectHeaderLayout(buffer, '8.9.0');

    assert.equal(layout.extended, false);
    assert.equal(layout.sourceHashOffset, 12);
    assert.equal(layout.flagHashOffset, 16);
    assert.equal(layout.payloadLengthOffset, 24);
  });

  it('detects the SHA-256 layout without a trusted payload length', () => {
    const buffer = createCache({ kind: 'sha256' });
    const layout = detectHeaderLayout(buffer, '27.0.0');

    assert.equal(layout.layout, 'v8-sha256');
    assert.equal(layout.extended, true);
    assert.equal(layout.headerSize, NO_TRUSTED_HEADER_SIZE);
    assert.equal(layout.sourceHashOffset, 8);
    assert.equal(layout.sourceHashSize, 32);
    assert.equal(layout.flagHashOffset, 40);
    assert.equal(layout.payloadLengthOffset, 48);
    assert.equal(layout.trustedPayloadLengthOffset, null);
    assert.equal(layout.checksumOffset, 52);
  });

  it('detects the SHA-256 layout with a trusted payload length', () => {
    const buffer = createCache({ kind: 'trusted' });
    const layout = detectHeaderLayout(buffer, '28.0.0');

    assert.equal(layout.layout, 'v8-sha256-trusted');
    assert.equal(layout.extended, true);
    assert.equal(layout.headerSize, TRUSTED_HEADER_SIZE);
    assert.equal(layout.sourceHashOffset, 8);
    assert.equal(layout.sourceHashSize, 32);
    assert.equal(layout.flagHashOffset, 40);
    assert.equal(layout.payloadLengthOffset, 48);
    assert.equal(layout.trustedPayloadLengthOffset, 52);
    assert.equal(layout.checksumOffset, 56);
  });

  it('stores the source length in header padding when it exists', function () {
    const buffer = createCache({ kind: 'trusted' });
    const layout = detectHeaderLayout(buffer);
    if (layout.sourceLengthOffset === null) this.skip();

    const result = writeSourceLength(buffer, 12345);

    assert.strictEqual(result, buffer);
    assert.equal(result.readUInt32LE(layout.sourceLengthOffset), 12346);
    assert.equal(readStoredSourceLength(result, layout), 12345);
  });

  it('stores the source length in a trailer when the header has no padding', () => {
    const buffer = createCache({ kind: 'sha256' });
    const layout = detectHeaderLayout(buffer);

    assert.equal(layout.sourceLengthOffset, null);

    const result = writeSourceLength(buffer, 12345);

    assert.notStrictEqual(result, buffer);
    assert.equal(result.length, buffer.length + 8);
    assert.equal(result.subarray(-8, -4).toString('ascii'), 'BTSL');
    assert.equal(result.readUInt32LE(result.length - 4), 12345);

    const detected = detectHeaderLayout(result);
    assert.equal(detected.layout, 'v8-sha256');
    assert.equal(detected.headerSize, NO_TRUSTED_HEADER_SIZE);
    assert.equal(readStoredSourceLength(result, detected), 12345);
  });

  it('does not add a trailer when the payload checksum is enforced', () => {
    const buffer = createCache({ kind: 'sha256', checksum: 0x12345678 });
    const layout = detectHeaderLayout(buffer);

    const result = writeSourceLength(buffer, 12345);

    assert.strictEqual(result, buffer);
    assert.equal(readStoredSourceLength(result, layout), null);
  });

  it('copies the SHA-256 source hash and flag hash for extended headers', () => {
    const target = createCache({ kind: 'sha256' });
    const dummy = Buffer.alloc(target.length, 0xcc);
    dummy.fill(0xaa, 8, 44);

    const result = patchRuntimeHeader(target, dummy, '26.14.0');

    assert.equal(result.extended, true);
    assert.deepEqual(result.ranges, [[8, 44]]);
    assert.deepEqual(target.subarray(8, 44), Buffer.alloc(36, 0xaa));
    assert.equal(target[44], 0, 'bytes after the flag hash must not be copied');
  });

  it('copies the legacy flag hash without overwriting the source hash', () => {
    const target = createCache({ kind: 'legacy' });
    const dummy = Buffer.alloc(target.length, 0xcc);
    dummy.fill(0xaa, 12, 16);

    const result = patchRuntimeHeader(target, dummy, '26.14.0');

    assert.equal(result.extended, false);
    assert.deepEqual(result.ranges, [[12, 16]]);
    assert.deepEqual(target.subarray(8, 12), Buffer.alloc(4));
    assert.deepEqual(target.subarray(12, 16), Buffer.alloc(4, 0xaa));
    assert.deepEqual(target.subarray(16, 20), Buffer.alloc(4));
  });

  it('copies both legacy ranges for V8 8.8/8.9 caches', () => {
    const target = createCache({ kind: 'legacy' });
    const dummy = Buffer.alloc(target.length, 0xcc);
    dummy.fill(0xaa, 16, 24);

    patchRuntimeHeader(target, dummy, '8.9.0');

    assert.deepEqual(target.subarray(16, 24), Buffer.alloc(8, 0xaa));
    assert.deepEqual(target.subarray(12, 16), Buffer.alloc(4));
  });

  it('falls back to a serialized end position when no length is stored', () => {
    const buffer = Buffer.alloc(256);
    buffer.writeUInt32LE(1234, 100);
    Buffer.from('456000000000ffffffff', 'hex').copy(buffer, 104);

    assert.equal(guessSourceLength(buffer), 1234);
  });
});
