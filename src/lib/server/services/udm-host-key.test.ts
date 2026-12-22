// the UDM's SSH host key is pinned on the first successful login
// and bound to unifi_host. Real ssh2 server on loopback: what reaches it counts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { NodeSSH } from 'node-ssh';
// @ts-expect-error ssh2 ships no types; dependency of node-ssh
import ssh2 from 'ssh2';

const store = vi.hoisted(() => new Map<string, string>());
const fail = vi.hoisted(() => ({ save: false }));
vi.mock('./settings', () => ({
	UDM_HOST_KEY_SETTING: 'udm_ssh_host_key',
	getSetting: async (k: string) => store.get(k) ?? null,
	saveSetting: async (k: string, v: string) => {
		if (fail.save) throw new Error('database is locked');
		store.set(k, v);
	}
}));
import { connectUdm, UdmHostKeyChanged } from './udm-host-key';

const LOGIN = randomBytes(12).toString('hex');
const hostKey = () =>
	generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs1', format: 'pem' });
const KEY_A = hostKey();
const KEY_B = hostKey();

let servers: Array<{ close: () => void }> = [];
let received: string[] = [];
function serve(key: string | Buffer, accept = true): Promise<number> {
	return new Promise((resolve) => {
		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		const server = new ssh2.Server({ hostKeys: [key] }, (client: any) => {
			client.on('error', () => {});
			// eslint-disable-next-line @typescript-eslint/no-explicit-any
			client.on('authentication', (ctx: any) => {
				if (ctx.method === 'publickey') return ctx.accept();
				if (ctx.method !== 'password') return ctx.reject(['password', 'publickey']);
				received.push(ctx.password);
				if (accept) ctx.accept();
				else ctx.reject(['password']);
			});
		});
		servers.push(server);
		server.listen(0, '127.0.0.1', () => resolve(server.address().port));
	});
}
async function login(port: number) {
	const ssh = new NodeSSH();
	try {
		await connectUdm(ssh, { host: '127.0.0.1', port, username: 'root', password: LOGIN, readyTimeout: 5000 });
	} finally {
		ssh.dispose();
	}
}

beforeEach(() => {
	store.clear();
	fail.save = false;
	received = [];
});
afterEach(() => {
	servers.forEach((s) => s.close());
	servers = [];
});

describe('connectUdm', () => {
	it('stores the fingerprint with the host on the first login and accepts it again', async () => {
		const port = await serve(KEY_A);
		await login(port);
		const pinned = store.get('udm_ssh_host_key');
		expect(pinned).toMatch(/^127\.0\.0\.1 SHA256:[A-Za-z0-9+/]{43}$/);
		await login(port);
		expect(store.get('udm_ssh_host_key')).toBe(pinned);
		expect(received).toEqual([LOGIN, LOGIN]);
	});

	it('another key under the same host: refused before the password is sent, pin kept', async () => {
		await login(await serve(KEY_A));
		const pinned = store.get('udm_ssh_host_key');
		received = [];
		await expect(login(await serve(KEY_B))).rejects.toBeInstanceOf(UdmHostKeyChanged);
		expect(received).toEqual([]);
		expect(store.get('udm_ssh_host_key')).toBe(pinned);
	});

	it('key login (log scan, connection test) is pinned and refused the same way', async () => {
		const byKey = async (port: number) => {
			const ssh = new NodeSSH();
			try {
				await connectUdm(ssh, { host: '127.0.0.1', port, username: 'root', privateKey: String(KEY_A), readyTimeout: 5000 });
			} finally {
				ssh.dispose();
			}
		};
		await byKey(await serve(KEY_A));
		expect(store.get('udm_ssh_host_key')).toMatch(/^127\.0\.0\.1 SHA256:/);
		await expect(byKey(await serve(KEY_B))).rejects.toBeInstanceOf(UdmHostKeyChanged);
	});

	it('closes the session when the pin cannot be stored', async () => {
		fail.save = true;
		const ssh = new NodeSSH();
		const port = await serve(KEY_A);
		await expect(connectUdm(ssh, { host: '127.0.0.1', port, username: 'root', password: LOGIN })).rejects.toThrow('database is locked');
		expect(ssh.isConnected()).toBe(false);
	});

	it('a failed login pins nothing', async () => {
		const err = await login(await serve(KEY_A, false)).catch((e) => e);
		expect(err).toBeInstanceOf(Error);
		expect(err).not.toBeInstanceOf(UdmHostKeyChanged);
		expect(store.has('udm_ssh_host_key')).toBe(false);
	});

	it('a wrong password with the right key is not reported as a changed key', async () => {
		await login(await serve(KEY_A));
		const err = await login(await serve(KEY_A, false)).catch((e) => e);
		expect(err).toBeInstanceOf(Error);
		expect(err).not.toBeInstanceOf(UdmHostKeyChanged);
	});

	it('a pin of another host does not apply and is replaced', async () => {
		store.set('udm_ssh_host_key', `192.0.2.1 SHA256:${'A'.repeat(43)}`);
		await login(await serve(KEY_A));
		expect(store.get('udm_ssh_host_key')).toMatch(/^127\.0\.0\.1 SHA256:/);
	});

	it('two first logins at once never overwrite a different pin', async () => {
		const [a, b] = [await serve(KEY_A), await serve(KEY_B)];
		const results = await Promise.allSettled([login(a), login(b)]);
		const failed = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
		expect(failed).toHaveLength(1);
		expect(failed[0].reason).toBeInstanceOf(UdmHostKeyChanged);
	});

	it('an unreadable value stored for this host refuses instead of trusting anew', async () => {
		store.set('udm_ssh_host_key', '127.0.0.1 kaputt');
		await expect(login(await serve(KEY_A))).rejects.toBeInstanceOf(UdmHostKeyChanged);
		expect(received).toEqual([]);
	});
});
