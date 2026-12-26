import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const updater = path.join(projectRoot, 'scripts/version-bump.cjs');

function fixture(version = '0.1.0') {
    const root = mkdtempSync(path.join(os.tmpdir(), 'myriad-version-test-'));
    mkdirSync(path.join(root, 'src'));
    const writeJson = (name, value) => writeFileSync(path.join(root, name), JSON.stringify(value, null, 2) + '\n');
    writeJson('package.json', { name: 'myriad-dummy', version, private: true });
    writeJson('package-lock.json', {
        name: 'myriad-dummy', version, lockfileVersion: 3,
        packages: { '': { name: 'myriad-dummy', version }, 'node_modules/example': { version: '9.8.7' } },
    });
    writeFileSync(path.join(root, 'src/version.ts'), `export const VERSION = '${version}';\n`);
    writeJson('manifest.template.json', { name: 'myriad-dummy', version: '{{VERSION}}', $schema: 'local-schema' });
    writeJson('manifest.json', { name: 'myriad-dummy', version, unchanged: 'stable snapshot' });
    return root;
}

function run(root, ...args) {
    return execFileSync(process.execPath, [updater, ...args, '--root', root], { encoding: 'utf8' });
}
function json(root, file) {
    return JSON.parse(readFileSync(path.join(root, file), 'utf8'));
}

test('dummy project patch bump synchronizes package, lockfile, source and manifest', (t) => {
    const root = fixture();
    t.after(() => rmSync(root, { recursive: true, force: true }));
    run(root, 'patch');
    assert.equal(json(root, 'package.json').version, '0.1.1');
    assert.equal(json(root, 'package-lock.json').version, '0.1.1');
    assert.equal(json(root, 'package-lock.json').packages[''].version, '0.1.1');
    assert.equal(json(root, 'package-lock.json').packages['node_modules/example'].version, '9.8.7');
    assert.equal(readFileSync(path.join(root, 'src/version.ts'), 'utf8'), "export const VERSION = '0.1.1';\n");
    assert.equal(json(root, 'manifest.json').version, '0.1.1');
    assert.equal(json(root, 'manifest.json').$schema, undefined);
});

test('dry run reports changes but does not modify the dummy project', (t) => {
    const root = fixture();
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const before = readFileSync(path.join(root, 'package.json'), 'utf8');
    assert.match(run(root, 'minor', '--dry-run'), /0.1.0 -> 0.2.0/);
    assert.equal(readFileSync(path.join(root, 'package.json'), 'utf8'), before);
});

test('alpha bump keeps the stable root manifest untouched', (t) => {
    const root = fixture();
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const manifestBefore = readFileSync(path.join(root, 'manifest.json'), 'utf8');
    run(root, '--alpha');
    assert.equal(json(root, 'package.json').version, '0.1.1-alpha.0');
    assert.equal(json(root, 'package-lock.json').version, '0.1.1-alpha.0');
    assert.equal(readFileSync(path.join(root, 'manifest.json'), 'utf8'), manifestBefore);
});

test('major and minor bumps follow SemVer reset rules', (t) => {
    const minorRoot = fixture('0.4.9');
    const majorRoot = fixture('0.4.9');
    try {
        run(minorRoot, 'minor');
        run(majorRoot, 'major');
        assert.equal(json(minorRoot, 'package.json').version, '0.5.0');
        assert.equal(json(majorRoot, 'package.json').version, '1.0.0');
    } finally {
        rmSync(minorRoot, { recursive: true, force: true });
        rmSync(majorRoot, { recursive: true, force: true });
    }
});
