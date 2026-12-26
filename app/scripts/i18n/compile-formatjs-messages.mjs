// The reviewed catalogs are the single runtime catalog source. FormatJS
// `compile --format simple` is idempotent for these files today, so shipping a
// second committed copy under `compiled/` duplicated ~10 MB with zero runtime
// difference. This step now enforces that the reviewed files stay in that
// runtime-ready simple format: CI fails if a catalog needs normalization, and
// `--write` rewrites the reviewed file in place when a contributor needs to
// normalize a fresh edit.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const appDir = path.resolve(scriptDir, '../..');
const reviewedDir = path.join(appDir, 'src/i18n/messages/reviewed');
const formatJsBin = path.join(appDir, 'node_modules/@formatjs/cli/bin/formatjs');
const MAX_COMPILE_ATTEMPTS = 3;
const writeMode = process.argv.includes('--write');

const waitForFileRelease = (attempt) => {
    Atomics.wait(
        new Int32Array(new SharedArrayBuffer(4)),
        0,
        0,
        200 * attempt,
    );
};

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aura-i18n-compile-'));
const driftedFiles = [];

try {
    for (const fileName of fs.readdirSync(reviewedDir).filter((entry) => entry.endsWith('.json')).sort()) {
        const inputPath = path.join(reviewedDir, fileName);
        const outputPath = path.join(tempDir, fileName);
        let result;

        for (let attempt = 1; attempt <= MAX_COMPILE_ATTEMPTS; attempt += 1) {
            result = spawnSync(process.execPath, [
                formatJsBin,
                'compile',
                inputPath,
                '--format',
                'simple',
                '--out-file',
                outputPath,
            ], {
                cwd: appDir,
                encoding: 'utf8',
            });

            if (!result.error && result.status === 0) {
                break;
            }

            if (attempt < MAX_COMPILE_ATTEMPTS) {
                waitForFileRelease(attempt);
            }
        }

        if (result?.error || result?.status !== 0) {
            const message = result?.error?.message || result?.stderr || `Compilation failed for ${fileName}`;
            console.error(String(message).trim());
            process.exit(result?.status ?? 1);
        }

        const compiled = fs.readFileSync(outputPath, 'utf8');
        const reviewed = fs.readFileSync(inputPath, 'utf8');
        if (compiled !== reviewed) {
            driftedFiles.push(fileName);
            if (writeMode) {
                fs.writeFileSync(inputPath, compiled, 'utf8');
            }
        }
    }
} finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
}

if (driftedFiles.length > 0 && !writeMode) {
    console.error(
        `Reviewed ICU catalogs are not in runtime-ready FormatJS simple format: ${driftedFiles.join(', ')}. `
        + 'Run `npm --prefix app run i18n:compile -- --write` and commit the normalized reviewed catalogs.'
    );
    process.exit(1);
}

if (driftedFiles.length > 0) {
    console.log(`Normalized reviewed ICU catalogs: ${driftedFiles.join(', ')}`);
} else {
    console.log('Reviewed ICU catalogs are runtime-ready; no separate compiled copies are required.');
}
