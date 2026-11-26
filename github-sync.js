'use strict';

/**
 * Compatibility shim for CommonJS callers.
 * The canonical GitHub sync implementation lives in ./src/github-sync.js (ESM),
 * shared by both Cloudflare Workers and the local Node runtime.
 */

const path = require('node:path');
const { pathToFileURL } = require('node:url');

async function loadGitHubSync() {
  return import(pathToFileURL(path.join(__dirname, 'src', 'github-sync.js')).href);
}

module.exports = { loadGitHubSync };
