// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 Edgars Grinvalds
//
// Collects the license texts of every production dependency bundled into
// dist/index.js and writes them to dist/THIRD_PARTY_LICENSES.txt, so the
// published action carries the notices its dependencies' licenses require.

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const ALLOWED = new Set(['MIT', 'ISC', 'Apache-2.0', 'BSD-2-Clause', 'BSD-3-Clause', '0BSD']);
const OUT = 'dist/THIRD_PARTY_LICENSES.txt';

const packages = JSON.parse(execFileSync('npm', ['query', '.prod'], { encoding: 'utf8' }))
    .filter((p) => !p.isProjectRoot && p.location)
    .sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));

const problems = [];
const sections = packages.map((p) => {
    const license = typeof p.license === 'string' ? p.license : p.license?.type ?? 'UNKNOWN';
    if (!ALLOWED.has(license)) problems.push(`${p.name}@${p.version}: license "${license}" is not on the GPL-3.0-compatible allow-list`);

    const file = readdirSync(p.path).find((f) => /^(licen[cs]e|copying)(\.|$)/i.test(f));
    if (!file) problems.push(`${p.name}@${p.version}: no LICENSE file found`);
    const text = file ? readFileSync(join(p.path, file), 'utf8').trim() : '(license text not shipped with package)';

    return `${'='.repeat(78)}\n${p.name}@${p.version} — ${license}\n${'='.repeat(78)}\n\n${text}\n`;
});

if (problems.length) {
    console.error('Third-party license check failed:\n  ' + problems.join('\n  '));
    process.exit(1);
}

if (!existsSync('dist')) mkdirSync('dist');
writeFileSync(
    OUT,
    'build-release-candidate bundles the following third-party software in dist/index.js.\n' +
        'Each component is distributed under its own license, reproduced below.\n\n' +
        sections.join('\n'),
);
console.log(`Wrote ${OUT} (${packages.length} packages)`);
