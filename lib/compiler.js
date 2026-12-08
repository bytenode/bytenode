'use strict';

const vm = require('vm');
const { brotliCompressSync } = require('zlib');
const { writeSourceLength } = require('./cache-format');

function compileCode (javascriptCode, compress, filename) {
  if (typeof javascriptCode !== 'string') {
    throw new Error(`javascriptCode must be string. ${typeof javascriptCode} was given.`);
  }

  const scriptOptions = { produceCachedData: true };
  if (filename !== undefined) scriptOptions.filename = filename;
  const script = new vm.Script(javascriptCode, scriptOptions);
  let bytecodeBuffer = (script.createCachedData && script.createCachedData.call)
    ? script.createCachedData()
    : script.cachedData;
  // V8 15.8+ hashes the complete source with SHA-256, so the loader can no
  // longer derive a dummy source length from the header. Store it in the
  // header padding before compression; the loader uses it to synthesize a
  // dummy source that is long enough for the serialized source positions.
  bytecodeBuffer = writeSourceLength(bytecodeBuffer, javascriptCode.length);
  if (compress) bytecodeBuffer = brotliCompressSync(bytecodeBuffer);
  return bytecodeBuffer;
}

module.exports = compileCode;
