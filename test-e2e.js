'use strict';

/**
 * Legacy script entry point forwarding to the full automated test suite.
 */

const { execFileSync } = require('node:child_process');
const path = require('node:path');

execFileSync(
  process.execPath,
  ['--test', path.join(__dirname, 'test', 'e2e-hub.test.js'), path.join(__dirname, 'test', 'github-sync.test.js'), path.join(__dirname, 'test', 'storage-sql.test.js')],
  { stdio: 'inherit' }
);
