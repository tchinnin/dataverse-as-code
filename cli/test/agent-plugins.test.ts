/** The plugins of the repo against the CLI they call. */
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, test } from 'node:test';
import pkg from '../package.json' with { type: 'json' };
import { versionGap } from '../src/core/doctor.ts';
import { loadYaml } from '../src/core/yaml/load.ts';
import { CLI, capture, dvac, json } from './support.ts';

const PLUGINS = path.join(CLI, '..', 'plugins');
const read = (file: string): string => fs.readFileSync(file, 'utf8').replaceAll('\r\n', '\n');
const files = fs.readdirSync(PLUGINS, { recursive: true, encoding: 'utf8' }).map((f) => path.join(PLUGINS, f));
const plugins = fs.readdirSync(PLUGINS).map((name) => path.join(PLUGINS, name));
const documents = [...files.filter((f) => f.endsWith('.md')), path.join(CLI, '..', 'README.md'), path.join(CLI, 'README.md')];
const short = (file: string): string => path.relative(path.dirname(PLUGINS), file);

interface Front { name: string; description: string; compatibility?: string }
function frontOf(file: string): Front {
  const [, front = ''] = /^---\n(.*?)\n---\n/s.exec(read(file)) ?? [];
  return Object.fromEntries(loadYaml(front) as Map<string, unknown>) as unknown as Front;
}

describe('agent plugins', () => {
  test('descriptions are short and start with their trigger', () => {
    for (const file of files.filter((f) => /SKILL\.md$|\.agent\.md$/.test(f))) {
      const { name, description } = frontOf(file);
      assert.ok(description.length < 250, `${short(file)}: ${description.length} characters`);
      assert.match(description, /^Use (when|for) /, short(file));
      assert.equal(name, file.endsWith('SKILL.md') ? path.basename(path.dirname(file)) : path.basename(file, '.agent.md'));
    }
  });

  test('every skill names a CLI version that this one suits, and installs one that suits it', () => {
    for (const file of files.filter((f) => f.endsWith('SKILL.md'))) {
      const [, needed = ''] = /dvac CLI (\S+) or later/.exec(frontOf(file).compatibility ?? '') ?? [];
      assert.equal(versionGap(needed), null, short(file));
      const [, version = ''] = /npm install [^\n]*@tchinnin\/dataverse-as-code@(\d[\w.-]*)/.exec(read(file)) ?? [];
      assert.notEqual(version, '', short(file));
      assert.equal(versionGap(needed, version), null, short(file));
      for (const [, min] of read(file).matchAll(/--min-cli (\d\S*?)`/g)) assert.equal(min, needed, short(file));
    }
  });

  test('documents only name commands that exist, and never let npx download one', async () => {
    const known = new Map<string, boolean>();
    for (const file of documents) {
      for (const [call, domain = '', command = ''] of read(file).matchAll(/npx [^`\n]*?dvac (\w+) (\w+)/g)) {
        assert.match(call, /^npx --no-install dvac /, short(file));
        const key = `${domain} ${command}`;
        if (!known.has(key)) known.set(key, (await capture(() => dvac(domain, command, '--help').then(({ code }) => code))).code === 0);
        assert.ok(known.get(key), `${short(file)}: ${call}`);
      }
    }
    assert.ok(known.size > 10);
  });

  test('relative links lead somewhere', () => {
    for (const file of documents) {
      for (const [, target = ''] of read(file).matchAll(/\]\((?!https?:|#)([^)\s]+)\)/g)) {
        const [name = '', anchor] = target.split('#');
        const linked = path.join(path.dirname(file), name);
        assert.ok(fs.existsSync(linked), `${short(file)}: ${target}`);
        if (anchor === undefined) continue;
        const anchors = [...read(linked).matchAll(/^#+ (.*)$/gm)].map(([, title = '']) => title.toLowerCase().replace(/[^\p{L}\p{N} _-]/gu, '').replaceAll(' ', '-'));
        assert.ok(anchors.includes(anchor), `${short(file)}: ${target}`);
      }
    }
  });

  test('both manifests of a plugin say the same, and the marketplace lists it', () => {
    const market = JSON.parse(read(path.join(CLI, '..', '.claude-plugin', 'marketplace.json'))) as { plugins: { name: string; source: string; description: string }[] };
    assert.deepEqual(market.plugins.map((p) => path.basename(p.source)).sort(), plugins.map((p) => path.basename(p)).sort());
    for (const plugin of plugins) {
      const claude = JSON.parse(read(path.join(plugin, '.claude-plugin', 'plugin.json'))) as { name: string; description: string };
      const copilot = JSON.parse(read(path.join(plugin, '.github', 'plugin', 'plugin.json'))) as object;
      assert.deepEqual(copilot, { ...claude, skills: ['skills/'], agents: 'agents/', hooks: 'hooks/hooks.json' });
      assert.equal(claude.name, path.basename(plugin));
      assert.equal(market.plugins.find((p) => p.name === claude.name)?.description, claude.description);
    }
  });

  test('the hook is the same file in every plugin', () => {
    const [first, ...others] = plugins.map((plugin) => read(path.join(plugin, 'hooks', 'validate.mjs')));
    for (const other of others) assert.equal(other, first);
  });

  test('the command, the plugins, the skills and the marketplace carry one version', () => {
    const versions = new Map<string, string>([['marketplace', (/"version": "([^"]+)"/.exec(read(path.join(CLI, '..', '.claude-plugin', 'marketplace.json'))) ?? [])[1] ?? '']]);
    for (const file of files.filter((f) => f.endsWith('SKILL.md'))) versions.set(short(file), (/^ {2}version: "([^"]+)"$/m.exec(read(file)) ?? [])[1] ?? '');
    for (const file of files.filter((f) => path.basename(f) === 'plugin.json')) versions.set(short(file), (JSON.parse(read(file)) as { version: string }).version);
    assert.deepEqual([...versions].filter(([, version]) => version !== pkg.version), []);
  });

  test('the version of the lock file follows the package', () => {
    assert.equal(json(JSON.parse(read(path.join(CLI, 'package-lock.json')))).get('version'), pkg.version);
  });
});
