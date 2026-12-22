// the Proxmox host's SSH key is pinned on the first login
// (same mechanism as the UDM, real ssh2 server on loopback).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { NodeSSH } from 'node-ssh';
// @ts-expect-error ssh2 ships no types; dependency of node-ssh
import ssh2 from 'ssh2';

const store = vi.hoisted(() => new Map<string, string>());
vi.mock('./settings', () => ({
	UDM_HOST_KEY_SETTING: 'udm_ssh_host_key',
	PROXMOX_HOST_KEY_SETTING: 'proxmox_ssh_host_key',
	getSetting: async (k: string) => store.get(k) ?? null,
	saveSetting: async (k: string, v: string) => void store.set(k, v)
}));
import { connectProxmoxPinned, ProxmoxHostKeyChanged } from './proxmox-host-key';

const LOGIN = randomBytes(12).toString('hex');
const hostKey = () => generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs1', format: 'pem' });
const KEY_A = hostKey();
const KEY_B = hostKey();

let servers: Array<{ close: () => void }> = [];
let received: string[] = [];
function serve(key: string | Buffer): Promise<number> {
	return new Promise((resolve) => {
		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		const server = new ssh2.Server({ hostKeys: [key] }, (client: any) => {
			client.on('error', () => {});
			// eslint-disable-next-line @typescript-eslint/no-explicit-any
			client.on('authentication', (ctx: any) => {
				if (ctx.method !== 'password') return ctx.reject(['password']);
				received.push(ctx.password);
				ctx.accept();
			});
		});
		servers.push(server);
		server.listen(0, '127.0.0.1', () => resolve(server.address().port));
	});
}
async function login(port: number) {
	const ssh = new NodeSSH();
	try {
		await connectProxmoxPinned(ssh, { host: '127.0.0.1', port, username: 'root', password: LOGIN, readyTimeout: 5000 });
	} finally {
		ssh.dispose();
	}
}

beforeEach(() => {
	store.clear();
	received = [];
});
afterEach(() => {
	servers.forEach((s) => s.close());
	servers = [];
});

describe('connectProxmoxPinned', () => {
	it('stores the fingerprint on the first login and accepts it again', async () => {
		const port = await serve(KEY_A);
		await login(port);
		expect(store.get('proxmox_ssh_host_key')).toMatch(/^127\.0\.0\.1 SHA256:[A-Za-z0-9+/]{43}$/);
		await login(port);
		expect(received).toEqual([LOGIN, LOGIN]);
	});

	it('another key under the same host: refused with a fixed text before the password is sent, pin kept', async () => {
		await login(await serve(KEY_A));
		const pinned = store.get('proxmox_ssh_host_key');
		received = [];
		const err = await login(await serve(KEY_B)).catch((e) => e);
		expect(err).toBeInstanceOf(ProxmoxHostKeyChanged);
		expect(err.message).toBe('Host-Schlüssel des Proxmox-Hosts stimmt nicht mit dem gespeicherten überein');
		expect(received).toEqual([]);
		expect(store.get('proxmox_ssh_host_key')).toBe(pinned);
	});

	it('two parallel first logins, the second shown a foreign key: refused before its password is sent', async () => {
		const [real, foreign] = await Promise.all([serve(KEY_A), serve(KEY_B)]);
		const [a, b] = await Promise.allSettled([login(real), login(foreign)]);
		expect(a.status).toBe('fulfilled');
		expect(b.status === 'rejected' && b.reason).toBeInstanceOf(ProxmoxHostKeyChanged);
		expect(received).toEqual([LOGIN]);
		const pinned = store.get('proxmox_ssh_host_key');
		await login(real);
		expect(store.get('proxmox_ssh_host_key')).toBe(pinned);
	});

	it('a failed first login releases the chain for the next one', async () => {
		const closed = await serve(KEY_A);
		servers.forEach((s) => s.close());
		servers = [];
		const port = await serve(KEY_A);
		const [a, b] = await Promise.allSettled([login(closed), login(port)]);
		expect(a.status).toBe('rejected');
		expect(b.status).toBe('fulfilled');
		expect(store.get('proxmox_ssh_host_key')).toMatch(/^127\.0\.0\.1 SHA256:/);
		expect(received).toEqual([LOGIN]);
	});

	it('does not touch the UDM pin', async () => {
		await login(await serve(KEY_A));
		expect(store.has('udm_ssh_host_key')).toBe(false);
	});
});
