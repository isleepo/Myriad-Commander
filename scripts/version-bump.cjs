'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { nextStableVersion, nextAlphaVersion } = require('./release-version.cjs');

function parseArgs(argv) {
    const options = { bump: 'patch', alpha: false, sync: false, dryRun: false, root: process.cwd() };
    for (let i = 0; i < argv.length; i += 1) {
        const arg = argv[i];
        if (['patch', 'minor', 'major'].includes(arg)) options.bump = arg;
        else if (arg === '--alpha') options.alpha = true;
        else if (arg === '--sync') options.sync = true;
        else if (arg === '--dry-run') options.dryRun = true;
        else if (arg === '--root') {
            if (!argv[i + 1]) throw new Error('--root requires a directory');
            options.root = path.resolve(argv[++i]);
        } else {
            throw new Error(`Unknown argument: ${arg}`);
        }
    }
    if (options.alpha && options.sync) throw new Error('--alpha and --sync cannot be combined');
    return options;
}

function readJson(file) {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function planVersionUpdate(root, options) {
    const packagePath = path.join(root, 'package.json');
    const lockPath = path.join(root, 'package-lock.json');
    const versionPath = path.join(root, 'src/version.ts');
    const manifestPath = path.join(root, 'manifest.json');
    const templatePath = path.join(root, 'manifest.template.json');

    for (const file of [packagePath, versionPath, manifestPath, templatePath]) {
        if (!fs.existsSync(file)) throw new Error(`Required version file is missing: ${path.relative(root, file)}`);
    }

    const pkg = readJson(packagePath);
    const current = pkg.version;
    if (typeof current !== 'string') throw new Error('package.json must contain a string version');
    const next = options.sync
        ? current
        : options.alpha
            ? nextAlphaVersion(current)
            : nextStableVersion(current, options.bump);

    const updates = new Map();
    pkg.version = next;
    updates.set(packagePath, JSON.stringify(pkg, null, 2) + '\n');

    if (fs.existsSync(lockPath)) {
        const lock = readJson(lockPath);
        lock.version = next;
        if (lock.packages && lock.packages['']) lock.packages[''].version = next;
        updates.set(lockPath, JSON.stringify(lock, null, 2) + '\n');
    }

    updates.set(versionPath, `export const VERSION = '${next}';\n`);

    // The root manifest is the discoverable stable snapshot. Keep it unchanged
    // for prereleases so directory crawlers never mistake an alpha for stable.
    if (!next.includes('-')) {
        const templateText = fs.readFileSync(templatePath, 'utf8');
        const template = JSON.parse(templateText.replace('"{{VERSION}}"', JSON.stringify(next)));
        delete template.$schema;
        updates.set(manifestPath, JSON.stringify(template, null, 2) + '\n');
    }

    return { current, next, updates };
}

function applyUpdates(updates) {
    const staged = [];
    try {
        for (const [file, content] of updates) {
            const temporary = `${file}.version-tmp-${process.pid}`;
            fs.writeFileSync(temporary, content, { flag: 'wx' });
            staged.push({ file, temporary });
        }
        for (const item of staged) fs.renameSync(item.temporary, item.file);
    } catch (error) {
        for (const item of staged) {
            try { fs.rmSync(item.temporary, { force: true }); } catch {}
        }
        throw error;
    }
}

function main(argv = process.argv.slice(2)) {
    const options = parseArgs(argv);
    const { current, next, updates } = planVersionUpdate(options.root, options);
    if (options.dryRun) {
        process.stdout.write(`Would update ${current} -> ${next}:\n`);
        for (const file of updates.keys()) process.stdout.write(`  ${path.relative(options.root, file)}\n`);
        return;
    }
    applyUpdates(updates);
    process.stdout.write(`Version synchronized: ${current} -> ${next}\n`);
}

if (require.main === module) {
    try { main(); }
    catch (error) {
        process.stderr.write(`Version update failed: ${error.message}\n`);
        process.exitCode = 1;
    }
}

module.exports = { parseArgs, planVersionUpdate, applyUpdates };
