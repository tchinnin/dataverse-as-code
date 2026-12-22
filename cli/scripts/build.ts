/** Bundles the CLI and its libraries in one file: dist/dvac.mjs. */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { build } from 'esbuild';

const root = path.resolve(import.meta.dirname, '..');
const out = path.join(root, 'dist', 'dvac.mjs');

const result = await build({
  absWorkingDir: root,
  entryPoints: ['src/main.ts'],
  outfile: out,
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  charset: 'utf8',
  legalComments: 'none',
  metafile: true,
  banner: { js: '#!/usr/bin/env node' },
});

/** Licences of the code that is not ours, at the end of the file. */
const bundled = Object.keys(result.metafile.inputs)
  .map((file) => /^(node_modules\/(?:@[^/]+\/)?[^/]+)\//.exec(file)?.[1])
  .filter((folder) => folder !== undefined);
const notices = [...new Set(bundled)].sort().map((folder) => {
  const { name, version, license, author } = JSON.parse(fs.readFileSync(path.join(root, folder, 'package.json'), 'utf8')) as Record<string, string>;
  const file = fs.readdirSync(path.join(root, folder)).find((f) => /^licen[cs]e/i.test(f));
  const text = file ? fs.readFileSync(path.join(root, folder, file), 'utf8') : `Licence: ${license ?? 'unknown'}, copyright ${author ?? 'its authors'}`;
  return `${name ?? folder} ${version ?? ''}\n\n${text.trim()}`;
});
notices.unshift(`PyYAML (src/core/yaml is a port of it)\n\n${fs.readFileSync(path.join(root, 'src/core/yaml/LICENSE-PyYAML'), 'utf8').trim()}`);
fs.appendFileSync(out, `\n/*\nThird-party licences\n\n${notices.join('\n\n---\n\n').replaceAll('*/', '* /').replaceAll('\r\n', '\n')}\n*/\n`);
fs.chmodSync(out, 0o755);
// npm packs the licence of the package folder: the one of the repository.
fs.copyFileSync(path.join(root, '..', 'LICENSE'), path.join(root, 'LICENSE'));
console.log(`${path.relative(process.cwd(), out)}: ${(fs.statSync(out).size / 1024).toFixed(0)} kB`);
