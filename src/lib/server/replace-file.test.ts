import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, promises as fsp, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { replaceFile } from './replace-file';

// bash reads a script piece by piece: overwriting a running script in place
// breaks it with "syntax error near unexpected token" (measured on a VM).
// A rename leaves the file bash is reading intact.
let dir: string;
beforeEach(() => {
	dir = mkdtempSync(path.join(tmpdir(), 'replace-'));
});
afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

it('a running update script finishes although the new version replaces it', async () => {
	const script = path.join(dir, 'update.sh');
	const next = path.join(dir, 'next.sh');
	// longer than one read of bash, so the rest is read after the replacement
	const filler = `# ${'x'.repeat(70)}\n`.repeat(400);
	writeFileSync(script, `#!/bin/bash\necho waiting\nread -r _\n${filler}echo finished\nexit 0\n`, { mode: 0o755 });
	writeFileSync(next, `#!/bin/bash\n# two more lines\n# than before\necho "wrong (file"\n${filler.replaceAll('x', ')')}exit 9\n`);

	const child = spawn('bash', [script], { stdio: ['pipe', 'pipe', 'pipe'] });
	let out = '';
	const waiting = new Promise<void>((resolve) => {
		child.stdout.on('data', (d: Buffer) => {
			out += d.toString();
			if (out.includes('waiting')) resolve();
		});
	});
	const done = new Promise<number | null>((resolve) => child.on('close', resolve));
	await waiting;
	await replaceFile(next, script, 0o755);
	child.stdin.end('\n');

	expect(await done).toBe(0);
	expect(out).toBe('waiting\nfinished\n');
	expect(readFileSync(script, 'utf8')).toBe(readFileSync(next, 'utf8'));
	expect(statSync(script).mode & 0o777).toBe(0o755);
	expect(existsSync(`${script}.new`)).toBe(false);
});

it('a failed replacement leaves the old file and no remains', async () => {
	const target = path.join(dir, 'update.sh');
	writeFileSync(target, 'old');
	await expect(replaceFile(path.join(dir, 'missing'), target, 0o755)).rejects.toThrow();
	expect(readFileSync(target, 'utf8')).toBe('old');
	expect(existsSync(`${target}.new`)).toBe(false);
});

// a failure after the copy, when the temporary file exists.
it('a replacement failing after the copy leaves the old file and removes the copy', async () => {
	const target = path.join(dir, 'update.sh');
	const next = path.join(dir, 'next.sh');
	writeFileSync(target, 'old');
	writeFileSync(next, 'new');
	const rename = vi.spyOn(fsp, 'rename').mockRejectedValueOnce(new Error('disk full'));
	try {
		await expect(replaceFile(next, target, 0o755)).rejects.toThrow('disk full');
		expect(rename).toHaveBeenCalledWith(`${target}.new`, target);
	} finally {
		rename.mockRestore();
	}
	expect(readFileSync(target, 'utf8')).toBe('old');
	expect(existsSync(`${target}.new`)).toBe(false);
});

it('no file of the updater is overwritten in place any more', () => {
	const source = readFileSync(new URL('./services/update-runner.ts', import.meta.url), 'utf8');
	expect(source.match(/copyFile\(/g)).toBeNull();
});
