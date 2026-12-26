/**
 * Every local (file:) dependency in package.json ships in both release
 * packages. In a checkout npm links such a dependency to its folder in this
 * repository, but neither package carries the repository along:
 * - the npm package publishes package.json's "files" only: the folder has to
 *   be there, and the dependency bundled (bundleDependencies), or a user's
 *   install links it to a folder that doesn't exist;
 * - the MCPB bundle (scripts/build-mcpb.cjs) copies a fixed list of files and
 *   runs npm install in the bundle: the folder has to be on that list, and
 *   installed with --install-links so the bundle holds real files, not a link.
 *
 * Reads package.json and build-mcpb.cjs only: no build, no network.
 * test/repro/test-release-packages-load-telemetry.js builds both packages.
 */
import assert from 'assert';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { runIfMain } from './helpers/run-if-main.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** A folder as package.json and the copy list write it: a/b/c */
const folder = (value) => path.posix.normalize(value.replace(/\\/g, '/')).replace(/^\.\//, '').replace(/\/$/, '');
/** True when the listed folder is dir or one of its parents */
const covers = (listed, dir) => dir === listed || dir.startsWith(`${listed}/`);

async function runTests() {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const local = Object.entries({ ...pkg.dependencies, ...pkg.optionalDependencies })
    .filter(([, spec]) => typeof spec === 'string' && spec.startsWith('file:'))
    .map(([name, spec]) => ({ name, dir: folder(spec.slice('file:'.length)) }));
  const files = (pkg.files ?? []).map(folder);
  const bundled = pkg.bundleDependencies ?? pkg.bundledDependencies ?? [];

  assert.ok(files.some((listed) => covers(listed, 'dist')), 'the npm package includes the compiled dist directory');
  assert.strictEqual(pkg.bin?.['myriad-commander'], 'dist/index.js', 'the published CLI points to the MC entry point');

  const missing = [];
  for (const { name, dir } of local) {
    if (!files.some((listed) => covers(listed, dir))) missing.push(`npm: ${dir} is not in package.json \"files\"`);
    if (!bundled.includes(name)) missing.push(`npm: ${name} is not in bundleDependencies`);
  }

  // MC currently publishes the npm package, not the upstream MCPB bundle.
  const mcpbPath = path.join(ROOT, 'scripts', 'build-mcpb.cjs');
  if (fs.existsSync(mcpbPath)) {
    const build = fs.readFileSync(mcpbPath, 'utf8');
    const copyList = build.match(/const filesToCopy = \[([\s\S]*?)\];/);
    assert.ok(copyList, 'scripts/build-mcpb.cjs has no filesToCopy list');
    const copied = [...copyList[1].matchAll(/['\"]([^'\"]+)['\"]/g)].map((match) => folder(match[1]));
    const install = build.match(/execSync\(\s*['\"`](npm install[^'\"`]*)['\"`]/);
    assert.ok(install, 'scripts/build-mcpb.cjs has no npm install for the bundle');
    for (const { name, dir } of local) {
      if (!copied.some((listed) => covers(listed, dir))) missing.push(`MCPB: ${dir} is not in build-mcpb.cjs's filesToCopy`);
    }
    if (local.length > 0 && !/--install-links\b/.test(install[1])) {
      missing.push(`MCPB: the bundle install does not copy local dependencies: ${local.map(({ name }) => name).join(', ')}`);
    }
  } else {
    assert.ok(!Object.keys(pkg.scripts ?? {}).some((name) => /mcpb/i.test(name)), 'no active MCPB build script should be advertised');
  }

  assert.deepEqual(missing, [], `local dependencies the release package leaves out:\n  ${missing.join('\n  ')}`);
  console.log(`✅ PASS  npm package includes the compiled MC CLI; local file dependencies: ${local.map(({ name }) => name).join(', ') || 'none'}`);
}

runIfMain(import.meta.url, runTests);
