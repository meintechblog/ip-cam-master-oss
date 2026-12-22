import { expect, it, vi } from 'vitest';
import type { NodeSSH } from 'node-ssh';
import { remoteFile, containerId } from './remote-process';
import { spawnSync } from 'node:child_process';

it('sends variable arguments and file content over stdin with a constant SSH command', async () => {
	const execCommand = vi.fn().mockResolvedValue({ code: 0 });
	const ssh = { execCommand } as unknown as NodeSSH;
	const hostile = 'a"$(touch /tmp/x)"`id`\nIPCAMEOF\n';
	await remoteFile(ssh, ['tee', hostile], hostile);
	await remoteFile(ssh, ['echo', 'example.invalid']);
	const [command, options] = execCommand.mock.calls[0];
	expect(command).toBe(execCommand.mock.calls[1][0]);
	expect(command).not.toContain(hostile);
	expect(JSON.parse(options.stdin)).toEqual({ argv: ['tee', hostile], stdin: hostile });
	expect(command).not.toContain('shell=True');
});

it.each([NaN, -1, 1.5, '200;id'])('rejects invalid container ID %s', (value) => {
	expect(() => containerId(value as number)).toThrow();
});

const python = spawnSync('python3', ['-I', '--version'], { encoding: 'utf8' });
it.skipIf((python.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT').each([false, true])(
	'round-trips UTF-8 bytes under the C locale (ASCII stdin wrapper: %s)', async (asciiStdin) => {
		const execCommand = vi.fn().mockResolvedValue({ code: 0 });
		const input = 'äöü €\n';
		await remoteFile({ execCommand } as unknown as NodeSSH, ['cat'], input);
		const [command, options] = execCommand.mock.calls[0];
		const runner = /^python3 -I -c '([^']+)'$/.exec(command)![1];
		// Modern Python may enable UTF-8 even under LANG=C. Also exercise an
		// explicitly ASCII text stream, while retaining the real binary stdin.
		const prefix = asciiStdin ? 'import io,sys\nsys.stdin=io.TextIOWrapper(sys.stdin.buffer,encoding="ascii")\n' : '';
		const result = spawnSync('python3', ['-I', '-X', 'utf8=0', '-c', prefix + runner], {
			env: { ...process.env, LANG: 'C', LC_ALL: 'C', PYTHONIOENCODING: '' },
			input: Buffer.from(options.stdin, 'utf8'), timeout: 5000
		});
		expect(result.error).toBeUndefined();
		expect(result.status, result.stderr.toString()).toBe(0);
		expect(result.stdout).toEqual(Buffer.from(input, 'utf8'));
	}
);

it.skipIf((python.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT')('executes the actual Python runner with hostile JSON without a shell', async () => {
	const hostile = ['a"$(touch /tmp/x)"', '`id`', '; exit 9', 'line\nIPCAMEOF\n', 'example.invalid'];
	const stdin = hostile.join('\n');
	const execCommand = vi.fn().mockResolvedValue({ code: 0 });
	await remoteFile({ execCommand } as unknown as NodeSSH,
		['python3', '-I', '-c', 'import json,sys; print(json.dumps({"argv":sys.argv[1:],"stdin":sys.stdin.read()}))', ...hostile], stdin);
	const [command, options] = execCommand.mock.calls[0];
	const match = /^python3 -I -c '([^']+)'$/.exec(command);
	expect(match).not.toBeNull();
	const result = spawnSync('python3', ['-I', '-c', match![1]], {
		input: options.stdin, encoding: 'utf8', timeout: 5000
	});
	expect(result.error).toBeUndefined();
	expect(result.status, result.stderr).toBe(0);
	expect(JSON.parse(result.stdout)).toEqual({ argv: hostile, stdin });
});

it('aborts a hanging remote process: rejects at once, terminates and closes the channel', async () => {
	const channel = { signal: vi.fn(), close: vi.fn() };
	const execCommand = vi.fn((_c: string, o: { onChannel?: (c: unknown) => void }) => {
		o.onChannel?.(channel);
		return new Promise(() => {});
	});
	const controller = new AbortController();
	const pending = remoteFile({ execCommand } as unknown as NodeSSH, ['sleep', '99'], '', { signal: controller.signal });
	controller.abort(new Error('deadline'));
	await expect(pending).rejects.toThrow('deadline');
	expect(channel.signal).toHaveBeenCalledWith('TERM');
	expect(channel.close).toHaveBeenCalled();
});

it('an already aborted signal never starts the process', async () => {
	const execCommand = vi.fn();
	await expect(remoteFile({ execCommand } as unknown as NodeSSH, ['true'], '', { signal: AbortSignal.abort(new Error('late')) })).rejects.toThrow('late');
	expect(execCommand).not.toHaveBeenCalled();
});
