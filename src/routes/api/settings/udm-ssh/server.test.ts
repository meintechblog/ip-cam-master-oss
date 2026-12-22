import { beforeEach, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({
	writePub: vi.fn(),
	exec: vi.fn(), execSync: vi.fn(), execFile: vi.fn(), spawn: vi.fn(), end: vi.fn(),
	connect: vi.fn(), execCommand: vi.fn(), dispose: vi.fn(), errorText: vi.fn(),
	host: '192.0.2.1', path: '/example.invalid/a"$(touch /tmp/x)"`id`', keyPathError: false, keyExists: false, pubExists: false
}));
vi.mock('node:child_process', () => mocks);
vi.mock('node:fs', () => ({
	mkdirSync: vi.fn(), writeFileSync: mocks.writePub,
	existsSync: (p: string) => (String(p).endsWith('.pub') ? mocks.pubExists : mocks.keyExists),
	readFileSync: () => 'ssh-ed25519 example.invalid `id` a"$(touch /tmp/x)"'
}));
vi.mock('node-ssh', () => ({ NodeSSH: class {
	connect = mocks.connect; execCommand = mocks.execCommand; dispose = mocks.dispose;
} }));
vi.mock('$lib/server/services/settings', () => ({
	getSetting: async (key: string) => ({
		udm_ssh_key_path: mocks.path, unifi_host: mocks.host, udm_ssh_password: 'a"$(touch /tmp/x)"'
	} as Record<string, string>)[key],
	getSettings: async () => ({ unifi_host: mocks.host }),
	// The route takes the path only from udmKeyPath(); the
	// quoting probe stays: whatever it returns goes as one argv element.
	udmKeyPath: async () => {
		if (mocks.keyPathError) throw new Error('outside');
		return mocks.path;
	},
	UDM_KEY_DIR: '/opt/ip-cam-master/data/',
	settingsErrorText: mocks.errorText
}));
// Host key pinning has its own test against a real server (udm-host-key.test.ts).
vi.mock('$lib/server/services/udm-host-key', () => ({
	UdmHostKeyChanged: class UdmHostKeyChanged extends Error {},
	connectUdm: (ssh: { connect: (c: unknown) => Promise<void> }, config: unknown) => ssh.connect(config)
}));
import { UdmHostKeyChanged } from '$lib/server/services/udm-host-key';
import { POST, PUT } from './+server';

// both handlers need the same origin (configured ORIGIN).
vi.stubEnv('ORIGIN', 'http://box.local');
const url = new URL('http://box.local/api/settings/udm-ssh');
const ev = (headers: Record<string, string> = { origin: 'http://box.local', 'sec-fetch-site': 'same-origin' }) =>
	({ request: new Request(url, { method: 'POST', headers }), url }) as never;

beforeEach(() => {
	vi.clearAllMocks();
	mocks.host = '192.0.2.1';
	mocks.keyPathError = false;
	mocks.keyExists = false;
	mocks.pubExists = false;
	mocks.execCommand.mockResolvedValue({ code: 0, stdout: 'ok' });
	mocks.execFile.mockImplementation((_file, _args, _options, callback) => {
		callback(null);
		return { stdin: { on: vi.fn(), end: mocks.end } };
	});
});

it('passes the key path as an argv element and the public key as SSH stdin', async () => {
	expect(await (await POST(ev())).json()).toMatchObject({ success: true, deployed: true });
	expect(mocks.execFile).toHaveBeenCalledWith('ssh-keygen',
		['-t', 'ed25519', '-f', mocks.path, '-N', '', '-q'],
		expect.not.objectContaining({ shell: expect.anything() }), expect.any(Function));
	expect(mocks.end).toHaveBeenCalledWith('y\n');
	expect(mocks.connect).toHaveBeenCalledWith(expect.objectContaining({ password: 'a"$(touch /tmp/x)"' }));
	const [command, options] = mocks.execCommand.mock.calls[1];
	expect(command).not.toContain('$(touch');
	expect(options.stdin).toContain('a"$(touch /tmp/x)"');
	expect(mocks.exec).not.toHaveBeenCalled();
	expect(mocks.execSync).not.toHaveBeenCalled();
	expect(mocks.spawn).not.toHaveBeenCalled();
	expect(mocks.dispose).toHaveBeenCalledOnce();
});

it.each(['1.2.3.4;id', '$(id)'])('rejects invalid SSH host %s', async (host) => {
	mocks.host = host;
	expect((await (await PUT(ev())).json()).success).toBe(false);
	expect(mocks.connect).not.toHaveBeenCalled();
});

it.each([
	['foreign origin', { origin: 'http://evil.example' }],
	['no origin', {}],
	['cross-site', { origin: 'http://box.local', 'sec-fetch-site': 'cross-site' }]
])('%s → 403, no key generated, no ssh', async (_n, headers) => {
	for (const handler of [POST, PUT]) {
		const res = await handler(ev(headers as Record<string, string>));
		expect(res.status).toBe(403);
		expect(res.headers.get('cache-control')).toBe('no-store');
	}
	expect(mocks.execFile).not.toHaveBeenCalled();
	expect(mocks.connect).not.toHaveBeenCalled();
});

it('an existing key pair is reused, not overwritten', async () => {
	mocks.keyExists = true;
	mocks.pubExists = true;
	mocks.connect.mockRejectedValueOnce(new UdmHostKeyChanged());
	expect(await (await POST(ev())).json()).toMatchObject({ success: true, deployed: false });
	expect(mocks.execFile).not.toHaveBeenCalled();
});

it('ssh errors reach the browser only as fixed texts (no stored password)', async () => {
	mocks.connect.mockRejectedValueOnce(new Error('auth failed for root:a"$(touch /tmp/x)"'));
	const post = await (await POST(ev())).json();
	expect(post).toMatchObject({ success: true, deployed: false, deployError: 'Anmeldung am UDM per SSH fehlgeschlagen' });
	mocks.connect.mockRejectedValueOnce(new Error('auth failed for root:a"$(touch /tmp/x)"'));
	mocks.keyExists = true;
	const put = await PUT(ev());
	expect(put.status).toBe(500);
	// (the public key fixture itself contains the test string, so only the error texts are compared)
	expect(await put.json()).toEqual({ success: false, hostKeyChanged: false, error: 'SSH-Verbindung zum UDM fehlgeschlagen' });
});

it('a stored key path outside the data directory: 400, no mkdir, no ssh-keygen, no ssh', async () => {
	mocks.keyPathError = true;
	for (const handler of [POST, PUT]) {
		const res = await handler(ev());
		expect(res.status).toBe(400);
		expect((await res.json()).error).toBe('Schlüsselpfad nur direkt unter /opt/ip-cam-master/data/');
	}
	expect(mocks.execFile).not.toHaveBeenCalled();
	expect(mocks.connect).not.toHaveBeenCalled();
});

it('a changed host key is named to the browser', async () => {
	mocks.connect.mockRejectedValue(new UdmHostKeyChanged());
	const text = 'Der UDM meldet sich mit einem anderen Host-Schlüssel als bisher';
	expect(await (await POST(ev())).json()).toMatchObject({ deployed: false, hostKeyChanged: true, deployError: text });
	mocks.keyExists = true;
	const put = await PUT(ev());
	expect(put.status).toBe(500);
	expect(await put.json()).toEqual({ success: false, hostKeyChanged: true, error: text });
	expect(mocks.execCommand).not.toHaveBeenCalled();
	// the browser already names it: nothing to look up in the log
	expect(mocks.errorText).not.toHaveBeenCalled();
	mocks.connect.mockReset();
});

it('a failed key generation names its cause only in the server log', async () => {
	mocks.execFile.mockImplementationOnce((_file, _args, _options, callback) => {
		callback(new Error('Command failed'));
		return { stdin: { on: vi.fn(), end: mocks.end } };
	});
	const res = await POST(ev());
	expect(res.status).toBe(500);
	expect(await res.json()).toEqual({ success: false, error: 'SSH-Key konnte nicht erzeugt werden' });
	expect(mocks.errorText).toHaveBeenCalledWith(expect.objectContaining({ message: 'SSH key generation failed' }), 'UDM-SSH-Schlüssel erzeugen');
});

// a working private key without its .pub must never be overwritten
it('a private key without its .pub: the public key is rebuilt with ssh-keygen -y, the key is not regenerated', async () => {
	mocks.keyExists = true;
	mocks.execFile.mockImplementation((_file, _args, _options, callback) => {
		callback(null, 'ssh-ed25519 AAAArebuilt\n');
		return { stdin: { on: vi.fn(), end: mocks.end } };
	});
	expect(await (await POST(ev())).json()).toMatchObject({ success: true, publicKey: 'ssh-ed25519 AAAArebuilt', deployed: true });
	expect(mocks.execFile).toHaveBeenCalledOnce();
	expect(mocks.execFile.mock.calls[0].slice(0, 2)).toEqual(['ssh-keygen', ['-y', '-f', mocks.path]]);
	expect(mocks.end).not.toHaveBeenCalledWith('y\n');
	expect(mocks.writePub).toHaveBeenCalledWith(`${mocks.path}.pub`, 'ssh-ed25519 AAAArebuilt\n', expect.anything());
});

it('a private key that ssh-keygen -y cannot read: 500, nothing overwritten, no login attempt', async () => {
	mocks.keyExists = true;
	mocks.execFile.mockImplementation((_file, _args, _options, callback) => {
		callback(new Error('bad passphrase'));
		return { stdin: { on: vi.fn(), end: mocks.end } };
	});
	expect((await POST(ev())).status).toBe(500);
	expect(mocks.execFile).toHaveBeenCalledOnce();
	expect(mocks.end).not.toHaveBeenCalled();
	expect(mocks.connect).not.toHaveBeenCalled();
});
