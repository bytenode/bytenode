'use strict';

const assert = require('assert').strict;
const vm = require('vm');
const { brotliDecompressSync } = require('zlib');
const {
  isBytecode,
  detectHeaderLayout,
  readSourceHash,
  readStoredSourceLength,
  guessSourceLength,
  patchRuntimeHeader
} = require('./cache-format');
const { hasSourceMap, installStackMapper } = require('./source-maps');

function createBytecodeRuntime (compileCode, debug) {
  function dumpHeader (label, buffer, layout) {
    const lines = [`[bytenode] ${label} (buffer length = ${buffer.length})`];
    if (layout.extended) {
      const fields = [
        ['magic', 0, 4],
        ['versionHash', 4, 4],
        ['sourceHash', layout.sourceHashOffset, layout.sourceHashSize],
        ['flagHash', layout.flagHashOffset, 4],
        ['roChecksum', layout.readOnlySnapshotChecksumOffset, 4],
        ['payloadLen', layout.payloadLengthOffset, 4]
      ];
      if (layout.trustedPayloadLengthOffset !== null) {
        fields.push(['trustedLen', layout.trustedPayloadLengthOffset, 4]);
      }
      fields.push(['checksum', layout.checksumOffset, 4]);
      if (layout.sourceLengthOffset !== null) {
        fields.push(['sourceLen', layout.sourceLengthOffset, 4]);
      }
      for (const [name, offset, size] of fields) {
        if (offset + size > buffer.length) continue;
        const value = size === 4
          ? buffer.readUInt32LE(offset)
          : buffer.subarray(offset, offset + size).toString('hex');
        lines.push(`  ${name.padEnd(12)} @${offset} = ${typeof value === 'number' ? `0x${value.toString(16).padStart(8, '0')} (${value})` : value}`);
      }
    } else {
      const fields = ['magic', 'versionHash', 'sourceHash', 'flagHash', 'roChecksum', 'payloadLen', 'checksum'];
      for (let i = 0; i < fields.length && i * 4 + 4 <= buffer.length; i++) {
        const offset = i * 4;
        const value = buffer.readUInt32LE(offset);
        lines.push(`  ${fields[i].padEnd(12)} @${offset} = 0x${value.toString(16).padStart(8, '0')} (${value})`);
      }
    }
    console.error(lines.join('\n'));
  }

  function createDummyCode (buffer, layout) {
    if (layout.extended) {
      let length = readStoredSourceLength(buffer, layout);
      if (length === null) length = guessSourceLength(buffer);
      return length > 0 ? ';'.repeat(length) : '';
    }

    // Before the SHA-256 source hash, the hash was the source length (plus a
    // couple of metadata bits), so the legacy trick of generating a string
    // with that exact length still works.
    const length = readSourceHash(buffer);
    return length > 1 ? '"' + '\u200b'.repeat(length - 2) + '"' : '';
  }

  let dummyCounter = 0;

  function fixBytecode (buffer) {
    const layout = detectHeaderLayout(buffer);
    const dummyCode = createDummyCode(buffer, layout);

    let dummy;
    if (layout.extended) {
      // SHA-256 hashes the source text, so the dummy used to patch the header
      // must contain the exact same text that we pass to vm.Script below.
      // Compile it under a unique script name: V8's compilation cache is keyed
      // by source *and* name, and a cache hit for the dummy would make
      // vm.Script return the dummy instead of deserializing the cached
      // bytecode.
      dummy = compileCode(dummyCode, false,
        `bytenode-runtime-dummy-${process.pid}-${++dummyCounter}`);
    } else {
      // The legacy source hash only depends on the source length, so a short
      // fixed dummy is enough to obtain the runtime flag hash.
      dummy = compileCode('"ಠ_ಠ"');
    }

    const info = patchRuntimeHeader(buffer, dummy);
    return { ...info, dummyCode, dummy, header: info.header };
  }

  function generateScript (cachedData, filename) {
    if (hasSourceMap(filename)) installStackMapper();
    if (!isBytecode(cachedData)) {
      cachedData = brotliDecompressSync(cachedData);
      assert.ok(isBytecode(cachedData), 'Invalid bytecode buffer');
    }

    const layout = detectHeaderLayout(cachedData);
    if (debug) {
      console.error(`[bytenode] loading ${filename || '<buffer>'}`);
      console.error(`[bytenode] runtime: node ${process.version}` +
        (process.versions.electron ? `, electron ${process.versions.electron}` : '') +
        `, v8 ${process.versions.v8}`);
      dumpHeader('on-disk .jsc header (before fixBytecode)', cachedData, layout);
    }

    const runtime = fixBytecode(cachedData);
    if (debug) {
      try {
        dumpHeader('runtime dummy header (what V8 expects)', runtime.dummy, runtime.header);
      } catch (error) {
        console.error('[bytenode] failed to compile runtime dummy:', error && error.message);
      }
      dumpHeader('on-disk .jsc header (after fixBytecode)', cachedData, runtime.header);
      console.error(`[bytenode] dummy source length = ${runtime.dummyCode.length}; about to call new vm.Script(...)`);
    }

    const script = new vm.Script(runtime.dummyCode, { cachedData, filename });
    if (script.cachedDataRejected) throw new Error('Invalid or incompatible cached data (cachedDataRejected)');
    if (debug) console.error('[bytenode] vm.Script created, cachedData accepted.');
    return script;
  }

  function runBytecode (buffer) {
    if (!Buffer.isBuffer(buffer)) throw new Error('bytecodeBuffer must be a buffer object.');
    return generateScript(buffer).runInThisContext();
  }

  return { generateScript, fixBytecode, readSourceHash, runBytecode };
}

module.exports = createBytecodeRuntime;
