'use strict';

const MAGIC_NUMBER = Buffer.from([0xde, 0xc0]);
const ZERO_LENGTH_EXTERNAL_REFERENCE_TABLE = Buffer.alloc(2);
const HEADER_LENGTH = 24;

// V8 15.8 changed the cached-code header from a 32-bit source hash to a
// 256-bit SHA-256 digest, moved the flag hash to offset 40 and added a
// trusted-payload length field:
//
//   offset  size  field
//   0       4     magic number
//   4       4     version hash
//   8       32    source hash (SHA-256)
//   40      4     flag hash
//   44      4     read-only snapshot checksum
//   48      4     payload length
//   52      4     trusted payload length (not present in earlier revisions)
//   56      4     checksum
//   60      4     padding (unused by V8)
//
// Some V8 15.6 builds (notably the one shipped in Electron 45) already use the
// SHA-256 source hash, but not the trusted-payload field. The SHA-256 code
// cache change was backported onto the 15.6 branch in 15.6.75.74; Node v27
// alpha pinned 15.6.75.60 (old header), while Electron 45.6.1 bundled
// 15.6.75.95 (SHA-256 header). Their header is 56 bytes on 64-bit:
//
//   0 magic, 4 version, 8 source hash (32), 40 flag hash, 44 ro checksum,
//   48 payload length, 52 checksum
//
// The exact revision cannot be identified reliably from `process.versions.v8`
// alone, so the layout is detected from the cached data itself.
const SHA256_SOURCE_HASH_SIZE = 32;
const SHA256_SOURCE_HASH_OFFSET = 8;
const SHA256_FLAG_HASH_OFFSET = SHA256_SOURCE_HASH_OFFSET + SHA256_SOURCE_HASH_SIZE;
const SHA256_READ_ONLY_CHECKSUM_OFFSET = SHA256_FLAG_HASH_OFFSET + 4;
const SHA256_PAYLOAD_LENGTH_OFFSET = SHA256_READ_ONLY_CHECKSUM_OFFSET + 4;
const SHA256_TRUSTED_LENGTH_OFFSET = SHA256_PAYLOAD_LENGTH_OFFSET + 4;
const SHA256_CHECKSUM_OFFSET = SHA256_TRUSTED_LENGTH_OFFSET + 4;
const SHA256_TRUSTED_UNALIGNED_HEADER_SIZE = SHA256_CHECKSUM_OFFSET + 4;
const SHA256_NO_TRUSTED_CHECKSUM_OFFSET = SHA256_PAYLOAD_LENGTH_OFFSET + 4;
const SHA256_NO_TRUSTED_UNALIGNED_HEADER_SIZE = SHA256_NO_TRUSTED_CHECKSUM_OFFSET + 4;
const SOURCE_LENGTH_OFFSET = 60;

// bytenode stores the original source length in V8's header padding so the
// loader can synthesize a dummy source of the exact same length. V8 only uses
// that padding for alignment and never includes it in the payload checksum.
// Zero means "not stored" (e.g. a .jsc produced by an older bytenode).
const SOURCE_LENGTH_SENTINEL = 1;
const SOURCE_LENGTH_MAX = 0xfffffffe;
const SOURCE_LENGTH_TRAILER_MAGIC = Buffer.from('BTSL', 'ascii');
const SOURCE_LENGTH_TRAILER_SIZE = 8;

// Serialized absolute source end positions are plain int32 fields. A common
// pattern for the top-level script is a zero start position followed by the
// source length. The marker below is the fixed tail of an UncompiledData
// header; when present, the four bytes before it are an end position too.
// These are only used as a fallback for .jsc files that have no stored source
// length in the header padding.
const SERIALIZED_END_POSITION_MARKER = Buffer.from(
  '456000000000ffffffff', 'hex');
const FALLBACK_SOURCE_LENGTH_CAP = 64 * 1024 * 1024;

const SIXTY_FOUR_BIT_ARCHES = new Set([
  'x64', 'arm64', 'ppc64', 's390x', 'mips64el', 'riscv64', 'loong64'
]);

function isBytecode (buffer) {
  return Buffer.isBuffer(buffer) &&
    !buffer.subarray(0, 2).equals(ZERO_LENGTH_EXTERNAL_REFERENCE_TABLE) &&
    buffer.subarray(2, 4).equals(MAGIC_NUMBER);
}

function getNodeVersion (version = process.versions.node) {
  const [major, minor] = version.split('.').map(Number);
  return { major, minor };
}

function pointerSize () {
  return SIXTY_FOUR_BIT_ARCHES.has(process.arch) ? 8 : 4;
}

function align (value, alignment) {
  return Math.ceil(value / alignment) * alignment;
}

function sourceHashOffset (version = process.versions.node) {
  const { major, minor } = getNodeVersion(version);
  return major === 8 && minor >= 8 && minor <= 9 ? 12 : 8;
}

function readSourceHash (buffer, version = process.versions.node) {
  if (!Buffer.isBuffer(buffer)) throw new Error('bytecodeBuffer must be a buffer object.');
  const offset = sourceHashOffset(version);
  if (buffer.length < offset + 4) throw new Error('Invalid bytecode buffer: header is incomplete.');
  return buffer.readUInt32LE(offset);
}

function readSourceLengthTrailer (buffer) {
  if (buffer.length < SOURCE_LENGTH_TRAILER_SIZE) return null;
  const start = buffer.length - SOURCE_LENGTH_TRAILER_SIZE;
  if (!buffer.subarray(start, start + 4).equals(SOURCE_LENGTH_TRAILER_MAGIC)) {
    return null;
  }
  return {
    size: SOURCE_LENGTH_TRAILER_SIZE,
    length: buffer.readUInt32LE(start + 4)
  };
}

function detectHeaderLayout (buffer, version = process.versions.node) {
  if (!Buffer.isBuffer(buffer) || buffer.length < HEADER_LENGTH) {
    throw new Error('Invalid bytecode buffer: header is incomplete.');
  }

  // Layouts without header padding store the source length in a trailing
  // block appended after V8's payload. V8 ignores bytes beyond the declared
  // payload length; include only the base length when matching layouts.
  const trailer = readSourceLengthTrailer(buffer);
  const baseLength = buffer.length - (trailer ? trailer.size : 0);

  const wordSize = pointerSize();
  const trustedHeaderSize = align(SHA256_TRUSTED_UNALIGNED_HEADER_SIZE, wordSize);
  const noTrustedHeaderSize = align(SHA256_NO_TRUSTED_UNALIGNED_HEADER_SIZE, wordSize);

  // Newest layout: SHA-256 source hash plus trusted-payload length.
  if (baseLength >= trustedHeaderSize) {
    const payloadLength = buffer.readUInt32LE(SHA256_PAYLOAD_LENGTH_OFFSET);
    const trustedLength = buffer.readUInt32LE(SHA256_TRUSTED_LENGTH_OFFSET);
    if (payloadLength + trustedHeaderSize === baseLength &&
        trustedLength <= payloadLength) {
      return {
        layout: 'v8-sha256-trusted',
        extended: true,
        headerSize: trustedHeaderSize,
        sourceHashOffset: SHA256_SOURCE_HASH_OFFSET,
        sourceHashSize: SHA256_SOURCE_HASH_SIZE,
        flagHashOffset: SHA256_FLAG_HASH_OFFSET,
        readOnlySnapshotChecksumOffset: SHA256_READ_ONLY_CHECKSUM_OFFSET,
        payloadLengthOffset: SHA256_PAYLOAD_LENGTH_OFFSET,
        trustedPayloadLengthOffset: SHA256_TRUSTED_LENGTH_OFFSET,
        checksumOffset: SHA256_CHECKSUM_OFFSET,
        sourceLengthOffset: trustedHeaderSize > SOURCE_LENGTH_OFFSET
          ? SOURCE_LENGTH_OFFSET
          : null
      };
    }
  }

  // V8 15.6-era Electron layout: SHA-256 source hash, no trusted length.
  if (baseLength >= noTrustedHeaderSize) {
    const payloadLength = buffer.readUInt32LE(SHA256_PAYLOAD_LENGTH_OFFSET);
    if (payloadLength + noTrustedHeaderSize === baseLength) {
      return {
        layout: 'v8-sha256',
        extended: true,
        headerSize: noTrustedHeaderSize,
        sourceHashOffset: SHA256_SOURCE_HASH_OFFSET,
        sourceHashSize: SHA256_SOURCE_HASH_SIZE,
        flagHashOffset: SHA256_FLAG_HASH_OFFSET,
        readOnlySnapshotChecksumOffset: SHA256_READ_ONLY_CHECKSUM_OFFSET,
        payloadLengthOffset: SHA256_PAYLOAD_LENGTH_OFFSET,
        trustedPayloadLengthOffset: null,
        checksumOffset: SHA256_NO_TRUSTED_CHECKSUM_OFFSET,
        sourceLengthOffset: noTrustedHeaderSize > SOURCE_LENGTH_OFFSET
          ? SOURCE_LENGTH_OFFSET
          : null
      };
    }
  }

  const { major, minor } = getNodeVersion(version);
  const legacyV8 = major === 8 && minor >= 8 && minor <= 9;
  const modernV8 = major >= 12;
  return {
    layout: legacyV8 ? 'v8.8/v8.9' : modernV8 ? 'node>=12' : 'node 9/10/11',
    extended: false,
    headerSize: align((legacyV8 ? 28 : 24) + 4, wordSize),
    sourceHashOffset: sourceHashOffset(version),
    sourceHashSize: 4,
    flagHashOffset: legacyV8 ? 16 : 12,
    readOnlySnapshotChecksumOffset: legacyV8 ? 20 : 16,
    payloadLengthOffset: legacyV8 ? 24 : 20,
    trustedPayloadLengthOffset: null,
    checksumOffset: legacyV8 ? 28 : 24,
    sourceLengthOffset: null
  };
}

function readStoredSourceLength (buffer, layout = detectHeaderLayout(buffer)) {
  const trailer = readSourceLengthTrailer(buffer);
  if (trailer !== null) return trailer.length;

  if (layout.sourceLengthOffset === null ||
      buffer.length < layout.sourceLengthOffset + 4) {
    return null;
  }
  const value = buffer.readUInt32LE(layout.sourceLengthOffset);
  return value === 0 ? null : value - SOURCE_LENGTH_SENTINEL;
}

function writeSourceLength (buffer, sourceLength, layout = detectHeaderLayout(buffer)) {
  if (!Buffer.isBuffer(buffer) ||
      !Number.isInteger(sourceLength) ||
      sourceLength < 0 ||
      sourceLength > SOURCE_LENGTH_MAX) {
    return buffer;
  }

  if (layout.sourceLengthOffset !== null &&
      buffer.length >= layout.sourceLengthOffset + 4) {
    buffer.writeUInt32LE(
      sourceLength + SOURCE_LENGTH_SENTINEL,
      layout.sourceLengthOffset
    );
    return buffer;
  }

  // V8 15.6-era Electron headers have no padding. Append a small trailer after
  // the declared payload instead; V8 ignores trailing bytes when the payload
  // checksum is not enforced. Only do this when the header checksum is zero,
  // so we never invalidate a cache that asks V8 to verify it.
  if (layout.extended &&
      layout.checksumOffset + 4 <= buffer.length &&
      buffer.readUInt32LE(layout.checksumOffset) === 0 &&
      readSourceLengthTrailer(buffer) === null) {
    const trailer = Buffer.alloc(SOURCE_LENGTH_TRAILER_SIZE);
    SOURCE_LENGTH_TRAILER_MAGIC.copy(trailer, 0);
    trailer.writeUInt32LE(sourceLength, 4);
    return Buffer.concat([buffer, trailer]);
  }

  return buffer;
}

function guessSourceLength (buffer) {
  let best = 0;

  let markerIndex = 0;
  while ((markerIndex = buffer.indexOf(SERIALIZED_END_POSITION_MARKER, markerIndex)) !== -1) {
    if (markerIndex >= 4) {
      const value = buffer.readUInt32LE(markerIndex - 4);
      if (value > best && value <= FALLBACK_SOURCE_LENGTH_CAP) best = value;
    }
    markerIndex += 1;
  }

  const endPositions = new Set();
  for (let offset = 0; offset + 8 <= buffer.length; offset++) {
    if (buffer.readUInt32LE(offset) !== 0) continue;
    const value = buffer.readUInt32LE(offset + 4);
    if (value > 0 && value <= FALLBACK_SOURCE_LENGTH_CAP) {
      endPositions.add(value);
    }
  }
  for (const value of endPositions) {
    if (value > best && endPositions.has(value - 2)) best = value;
  }

  if (best === 0) best = Math.min(buffer.length, FALLBACK_SOURCE_LENGTH_CAP);
  return best;
}

function patchRuntimeHeader (bytecode, dummy, version = process.versions.node) {
  if (!Buffer.isBuffer(bytecode) || !Buffer.isBuffer(dummy)) {
    throw new Error('bytecodeBuffer and runtime header must be buffer objects.');
  }

  const layout = detectHeaderLayout(bytecode, version);
  const minimumLength = layout.extended
    ? layout.flagHashOffset + 4
    : HEADER_LENGTH;
  if (bytecode.length < minimumLength || dummy.length < minimumLength) {
    throw new Error('Invalid bytecode buffer: header is incomplete.');
  }

  const { major, minor } = getNodeVersion(version);
  const legacyV8 = major === 8 && minor >= 8 && minor <= 9;
  const modernV8 = major >= 12;
  const ranges = layout.extended
    // Copy both the SHA-256 source hash and the flag hash from a dummy
    // compiled by this exact V8. V8 hashes the source text with SHA-256, so a
    // dummy of arbitrary content can no longer reproduce the original hash.
    ? [[layout.sourceHashOffset, layout.flagHashOffset + 4]]
    : legacyV8 ? [[16, 20], [20, 24]]
      : modernV8 ? [[12, 16]]
        : [[12, 16], [16, 20]];

  for (const [start, end] of ranges) dummy.copy(bytecode, start, start, end);
  return {
    layout: layout.layout,
    ranges,
    extended: layout.extended,
    header: layout
  };
}

module.exports = {
  HEADER_LENGTH,
  isBytecode,
  detectHeaderLayout,
  readSourceHash,
  readStoredSourceLength,
  writeSourceLength,
  guessSourceLength,
  patchRuntimeHeader
};
