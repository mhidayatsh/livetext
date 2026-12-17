// Build a browser-uploadable copy without dependencies, secrets or local artifacts.
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const output = path.join(root, 'upload-ready', 'share text live');
const entries = ['.gitignore', 'LICENSE', 'README.md', 'SECURITY.md',
  'package.json', 'package-lock.json', 'server.js', 'public', 'lib', 'scripts', 'test', 'deploy'];
const files = [];
function collect(relative) {
  const source = path.join(root, relative);
  const stat = fs.lstatSync(source);
  if (stat.isSymbolicLink()) throw new Error(`Unexpected symlink: ${relative}`);
  if (stat.isDirectory()) {
    for (const name of fs.readdirSync(source).sort()) {
      if (name.startsWith('.') || name === 'node_modules') continue;
      collect(path.join(relative, name));
    }
  } else {
    if (stat.size > 25 * 1024 * 1024) throw new Error(`Too large for browser upload: ${relative}`);
    files.push(relative);
  }
}
entries.forEach(collect);
if (files.length > 100) throw new Error(`Upload has ${files.length} files; use Git instead.`);
// Only replace the generated copy, never project source files.
fs.rmSync(output, { recursive: true, force: true });
for (const relative of files) {
  const destination = path.join(output, relative);
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  fs.copyFileSync(path.join(root, relative), destination);
}
console.log(`Prepared ${files.length} files: ${output}`);
console.log('Check deploy/ENZONIC-PREVIEW.md for database isolation, branch and upload paths before deploying.');
