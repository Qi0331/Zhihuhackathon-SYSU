import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'));
const source = readFileSync(resolve(root, 'src/client/index.js'), 'utf8');

// Strip ES module export keywords into CommonJS exports inside DSH's lazy-CJS factory.
const transformed = source
  .replace(/^\s*export\s+const\s+(\w+)\s*=/gm, 'const $1 = exports.$1 =')
  .replace(/^\s*export\s+function\s+(\w+)\s*\(/gm, 'exports.$1 = function $1(');

const bundle = [
  `window.__ModuleLoader__.load({`,
  `  id: ${JSON.stringify(pkg.name)},`,
  `  factory: (require) => {`,
  `    var module = { exports: {} };`,
  `    var exports = module.exports;`,
  `    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' });`,
  transformed
    .split('\n')
    .map((line) => (line.length > 0 ? '    ' + line : ''))
    .join('\n'),
  `    return module.exports;`,
  `  }`,
  `});`,
  '',
].join('\n');

mkdirSync(resolve(root, 'lib'), { recursive: true });
writeFileSync(resolve(root, 'lib/client.js'), bundle, 'utf8');
