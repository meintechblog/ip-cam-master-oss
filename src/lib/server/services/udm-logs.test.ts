import { beforeEach, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({ connect: vi.fn(), execCommand: vi.fn(), dispose: vi.fn(), host: '192.0.2.1' }));
vi.mock('node-ssh', () => ({ NodeSSH: class {
	connect = mocks.connect; execCommand = mocks.execCommand; dispose = mocks.dispose;
} }));
vi.mock('./settings', () => ({
	getSettings: async () => ({ unifi_host: mocks.host }),
	udmKeyPath: async () => '/example.invalid/a"$(touch /tmp/x)"`id`'
}));
// Host key pinning has its own test against a real server (udm-host-key.test.ts).
vi.mock('./udm-host-key', () => ({
	connectUdm: (ssh: { connect: (c: unknown) => Promise<void> }, config: unknown) => ssh.connect(config)
}));
import { fetchRawProtectLogs, scanUdmLogs } from './udm-logs';

beforeEach(() => {
	vi.clearAllMocks();
	mocks.host = '192.0.2.1';
	mocks.execCommand.mockResolvedValue({ stdout: 'logs', code: 0 });
});

it('passes the key path to the SSH library and the line count through stdin', async () => {
	expect(await fetchRawProtectLogs(20)).toBe('logs');
	expect(mocks.connect).toHaveBeenCalledWith(expect.objectContaining({ privateKeyPath: '/example.invalid/a"$(touch /tmp/x)"`id`' }));
	const [command, options] = mocks.execCommand.mock.calls[0];
	expect(command).not.toContain('20');
	expect(options.stdin).toBe('20\n');
});

it.each(['1.2.3.4;id', '$(id)'])('rejects invalid host %s', async (host) => {
	mocks.host = host;
	await expect(fetchRawProtectLogs()).rejects.toThrow();
	expect(mocks.connect).not.toHaveBeenCalled();
});

it('a read ended by a signal (no exit code) is a failure', async () => {
	const error = vi.spyOn(console, 'error').mockImplementation(() => {});
	mocks.execCommand.mockResolvedValue({ stdout: 'halb', stderr: '', code: null, signal: 'SIGKILL' });
	await expect(fetchRawProtectLogs()).rejects.toThrow('Failed to read UDM logs');
	expect(await scanUdmLogs()).toEqual([]);
	expect(error).toHaveBeenCalledWith('UDM log read failed:', '');
	error.mockRestore();
});

it('rejects a shell-looking line count', async () => {
	await expect(fetchRawProtectLogs('$(id)' as unknown as number)).rejects.toThrow();
	expect(mocks.execCommand).not.toHaveBeenCalled();
});
