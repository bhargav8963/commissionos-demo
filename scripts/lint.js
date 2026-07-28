'use strict';
/**
 * Dependency-free lint gate (spec H2 asks for lint + typecheck in CI).
 *
 * Runs `node --check` over every tracked .js file — this catches syntax errors,
 * strict-mode violations and unparseable code before the test suite spends time
 * on a database. It is intentionally not a style linter: adding eslint is a
 * separate decision, and a broken parse is the failure worth gating on today.
 */
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');

function trackedJsFiles() {
  // --others --exclude-standard includes new files that are not committed yet,
  // so a syntax error is caught on the branch that introduces it.
  const out = execFileSync(
    'git',
    ['ls-files', '--cached', '--others', '--exclude-standard', '*.js'],
    { cwd: root, encoding: 'utf8' }
  );
  return out
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean)
    .filter((f) => !f.startsWith('node_modules/'))
    // Tracked-but-deleted files (a removal not yet committed) are not ours to check.
    .filter((f) => fs.existsSync(path.join(root, f)));
}

const files = trackedJsFiles();
if (!files.length) {
  console.error('lint: no tracked .js files found (is this a git checkout?)');
  process.exit(1);
}

const failures = [];
for (const file of files) {
  try {
    execFileSync(process.execPath, ['--check', file], { cwd: root, stdio: 'pipe' });
  } catch (err) {
    failures.push(`${file}\n${String(err.stderr || err.message).trim()}`);
  }
}

if (failures.length) {
  console.error(`lint: ${failures.length} file(s) failed to parse:\n\n${failures.join('\n\n')}`);
  process.exit(1);
}
console.log(`lint: ${files.length} files OK`);
