'use strict';

const path = require('path');

const BYTENODE_PRELOAD = path.resolve(__dirname, 'index.js');

function hasBytecodePreload (execArgv) {
  return execArgv.some((arg, index) => {
    if (arg === BYTENODE_PRELOAD || arg === 'bytenode') return true;
    if (arg === `--require=${BYTENODE_PRELOAD}` || arg === '--require=bytenode') return true;
    if (arg !== '-r' && arg !== '--require') return false;
    const value = execArgv[index + 1];
    return value === BYTENODE_PRELOAD || value === 'bytenode';
  });
}

function withBytecodePreload (execArgv) {
  if (!Array.isArray(execArgv) || hasBytecodePreload(execArgv)) return execArgv;
  return execArgv.concat(['-r', BYTENODE_PRELOAD]);
}

// Cluster workers start a fresh Node process. When `setupMaster()` (or
// `setupPrimary()`) replaces `execArgv`, the worker loses the `-r bytenode`
// preload and tries to parse the `.jsc` file as JavaScript. Add the preload back
// to the worker options so forked `.jsc` scripts keep working.
function installClusterSupport () {
  let cluster;
  try {
    cluster = require('cluster');
  } catch (error) {
    return;
  }

  if (cluster.__bytenodeClusterSupport) return;
  const originalSetup = cluster.setupPrimary || cluster.setupMaster;
  if (typeof originalSetup !== 'function') return;

  function setupCluster (options) {
    const settings = Object.assign({}, options);
    const current = cluster.settings || {};
    settings.execArgv = withBytecodePreload(
      settings.execArgv || current.execArgv || process.execArgv
    );
    return originalSetup.call(cluster, settings);
  }

  cluster.setupPrimary = setupCluster;
  cluster.setupMaster = setupCluster;
  cluster.__bytenodeClusterSupport = true;
}

module.exports = installClusterSupport;
