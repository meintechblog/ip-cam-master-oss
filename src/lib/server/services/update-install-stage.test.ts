import { afterEach, beforeEach, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';

// install.sh removes the build tools at its end (npm prune). On a
// VM that left vite and rollup in place but not esbuild and the native rollup
// package, so "dependencies unchanged and vite there" still failed the build.
const script = readFileSync(path.join(process.cwd(), 'scripts', 'update.sh'), 'utf8');
const section = script.slice(script.indexOf('# --- Install stage'), script.indexOf('# Schema-hash compare'));

let dir: string;
beforeEach(() => {
	dir = mkdtempSync(path.join(tmpdir(), 'stage-'));
	writeFileSync(path.join(dir, 'package.json'), '{}');
	writeFileSync(path.join(dir, 'package-lock.json'), 'old');
});
afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

/** Runs the real stage; the new version changes the lock file or not. */
function npmCalls(lockAfter: string, npmFails = false): string[] {
	const stubs = `set -o pipefail
LOG=/dev/null
stage() { :; }
log() { :; }
rollback() { echo "rollback $*"; exit 1; }
git() { if [ "$1" = reset ]; then printf '%s' "$LOCK_AFTER" > package-lock.json; else echo abc; fi; }
npm() { echo "npm $*"; [ -z "$NPM_FAILS" ]; }
`;
	const r = spawnSync('bash', ['-c', stubs + section], {
		cwd: dir,
		encoding: 'utf8',
		env: { ...process.env, LOCK_AFTER: lockAfter, NPM_FAILS: npmFails ? '1' : '' }
	});
	return r.stdout.split('\n').filter((l) => l.startsWith('npm ') || l.startsWith('rollback'));
}

/** What npm prune --omit=dev left on the VM: vite with its link, no esbuild. */
function prunedTree(): void {
	mkdirSync(path.join(dir, 'node_modules', '.bin'), { recursive: true });
	mkdirSync(path.join(dir, 'node_modules', 'vite'));
	writeFileSync(path.join(dir, 'node_modules', '.bin', 'vite'), '', { mode: 0o755 });
}

it('installs the packages although no dependency changed and vite is still there', () => {
	prunedTree();
	expect(npmCalls('old')).toEqual(['npm ci']);
});

it('installs the packages when a dependency changed', () => {
	expect(npmCalls('new')).toEqual(['npm ci']);
});

it('rolls back when the installation fails', () => {
	expect(npmCalls('old', true)).toEqual(['npm ci', 'rollback npm ci failed']);
});
