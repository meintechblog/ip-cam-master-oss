// the settings routes and the /settings
// page carry no stored secret to the browser. Every encrypted setting column
// holds a marker with the characters quoting changes; every answer, page
// datum, SSR output and log line is checked for every spelling of it.
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { mkdirSync, mkdtempSync, writeFileSync, existsSync, rmSync, unlinkSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { tmpdir } from 'node:os';
import * as devalue from 'devalue';
import { render } from 'svelte/server';
import * as schema from '$lib/server/db/schema';
import { leakedForms, logArg } from '$lib/server/services/__fixtures__/secret-forms';

const MARKER = `SECRET-Mar'k"er\\+%41 ä`;
const SECRET_KEYS = ['proxmox_token_secret', 'unifi_password', 'udm_ssh_password', 'proxmox_ssh_password', 'credential_password'];
const TOKEN_ID = 'ipcm@pve!app';

const TEST_DB_PATH = resolve('data/test-settings-secrets.db');
const tmp = mkdtempSync(join(tmpdir(), 'settings-secrets-'));
// the key pair only inside data/ below the working directory.
const KEY_PATH = resolve('data/udm_test-settings');
let testSqlite: InstanceType<typeof Database>;
let testDb: ReturnType<typeof drizzle>;

const m = vi.hoisted(() => ({
	sshConnect: vi.fn(),
	proxmoxGet: vi.fn(),
	user: { id: 1, username: 'admin', passwordHash: 'x' } as { id: number; username: string; passwordHash: string } | null,
	yolo: false,
	session: null as null | { userId: number }
}));

vi.mock('$lib/server/db/client', () => ({
	get db() {
		return testDb;
	}
}));
vi.mock('$env/dynamic/private', () => ({ env: { DB_ENCRYPTION_KEY: 'a'.repeat(32) } }));
vi.mock('$lib/server/services/protect-bridge', () => ({ resetProtectClient: vi.fn() }));
vi.mock('$lib/server/services/auth', () => ({
	getUser: () => m.user,
	createUser: vi.fn(),
	deleteUser: vi.fn(),
	verifyPassword: () => false,
	isYoloMode: () => m.yolo,
	validateSession: () => m.session
}));
vi.mock('$lib/server/orchestration/protect-hub/catalog', () => ({
	loadCatalog: async () => ({ cams: [], catalogByCamId: {}, lastDiscoveredAt: null })
}));
vi.mock('$lib/server/orchestration/protect-hub/bridge-lifecycle', () => ({ getBridgeStatus: () => null }));
vi.mock('$lib/server/orchestration/protect-hub/hub-state', () => ({ getHubState: async () => 'off' }));
vi.mock('proxmox-api', () => ({
	default: () => ({ nodes: { $get: m.proxmoxGet, $: () => ({ lxc: { $get: async () => [] } }) } })
}));
vi.mock('node-ssh', () => ({
	NodeSSH: class {
		connect = m.sshConnect;
		execCommand = vi.fn();
		dispose = vi.fn();
	}
}));
// ssh-keygen: write the public key file instead of running the program.
vi.mock('node:child_process', async (orig) => ({
	...(await orig<typeof import('node:child_process')>()),
	execFile: (_f: string, args: string[], _o: unknown, cb: (e: Error | null) => void) => {
		const keyPath = args[args.indexOf('-f') + 1];
		writeFileSync(keyPath, 'TEST PRIVATE KEY');
		writeFileSync(`${keyPath}.pub`, 'ssh-ed25519 AAAATEST settings');
		cb(null);
		return { stdin: { on: () => {}, end: () => {} } };
	}
}));
// hooks.server.ts starts services on import: replace them by no-ops.
vi.mock('$lib/server/services/scheduler', () => ({ startScheduler: vi.fn() }));
vi.mock('$lib/server/services/update-runner', () => ({
	ensureUpdateScriptInstalled: async () => {},
	ensureUpdaterUnitInstalled: async () => {}
}));
vi.mock('$lib/server/services/update-history', () => ({ reconcileRunningEntries: async () => 0 }));
vi.mock('$lib/server/services/update-state-store', () => ({ initUpdateStateStore: vi.fn() }));
vi.mock('$lib/server/services/update-checker', () => ({ startUpdateChecker: vi.fn() }));
vi.mock('$lib/server/services/metrics', () => ({ startMetricsFlusher: vi.fn(), stopMetricsFlusher: vi.fn(), recordMetric: vi.fn() }));
vi.mock('$lib/server/services/stream-health-sampler', () => ({ startStreamHealthSampler: vi.fn(), stopStreamHealthSampler: vi.fn() }));
vi.mock('$lib/server/orchestration/protect-hub/reconcile', () => ({ isReconcilerBusy: () => false }));

beforeAll(() => {
	mkdirSync(resolve('data'), { recursive: true });
	testSqlite = new Database(TEST_DB_PATH);
	testDb = drizzle(testSqlite, { schema });
	testSqlite.exec(`
		CREATE TABLE IF NOT EXISTS settings (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			key TEXT NOT NULL UNIQUE,
			value TEXT NOT NULL,
			encrypted INTEGER NOT NULL DEFAULT 0,
			updated_at TEXT NOT NULL DEFAULT (datetime('now'))
		)
	`);
});
afterAll(() => {
	testSqlite.close();
	for (const f of [TEST_DB_PATH, `${TEST_DB_PATH}-wal`, `${TEST_DB_PATH}-shm`]) if (existsSync(f)) unlinkSync(f);
	rmSync(tmp, { recursive: true, force: true });
	for (const f of [KEY_PATH, `${KEY_PATH}.pub`]) if (existsSync(f)) unlinkSync(f);
});

import { saveSetting, getSetting, importInstallSettings } from '$lib/server/services/settings';
import { GET as settingsGet, PUT as settingsPut } from './settings/+server';
import { POST as unifiTest } from './settings/unifi-test/+server';
import { POST as udmPost, PUT as udmPut } from './settings/udm-ssh/+server';
import { load as settingsLoad } from '../settings/+page.server';
import ProxmoxTab from '$lib/components/settings/ProxmoxTab.svelte';
import UnifiTab from '$lib/components/settings/UnifiTab.svelte';
import { handle } from '../../hooks.server';
import { proxmoxErrorText } from '$lib/server/services/proxmox';
import { GET as containersGet } from './proxmox/containers/+server';

const ORIGIN = 'http://box.local';
vi.stubEnv('ORIGIN', ORIGIN); // configured ORIGIN of the service
const SAME = { origin: ORIGIN, 'sec-fetch-site': 'same-origin', host: 'box.local' }; // host: (GET checks it)
function ev(body?: unknown, headers: Record<string, string> = SAME, method = body === undefined ? 'GET' : 'PUT') {
	const url = new URL(`${ORIGIN}/api/settings`);
	const request = new Request(url, {
		method,
		headers: { 'Content-Type': 'application/json', ...headers },
		body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body)
	});
	return { request, url } as never;
}

let seen: string[];
let spies: Array<ReturnType<typeof vi.spyOn>>;
const allSeen: string[] = [];
async function text(res: Response | Promise<Response>): Promise<string> {
	const t = await (await res).text();
	seen.push(t);
	return t;
}
function logs(): string {
	return spies.map((s) => s.mock.calls.map((c: unknown[]) => c.map(logArg).join(' ')).join('\n')).join('\n');
}
function expectClean(t: string) {
	expect(leakedForms(t, MARKER, ['root', TOKEN_ID, 'admin']), `leak in ${t.slice(0, 300)}`).toEqual([]);
}
function rows(): Record<string, { value: string; encrypted: number }> {
	const out: Record<string, { value: string; encrypted: number }> = {};
	for (const r of testSqlite.prepare('SELECT key, value, encrypted FROM settings').all() as Array<{ key: string; value: string; encrypted: number }>) {
		out[r.key] = { value: r.value, encrypted: r.encrypted };
	}
	return out;
}

beforeEach(async () => {
	testSqlite.exec('DELETE FROM settings');
	m.yolo = false;
	m.session = null;
	m.user = { id: 1, username: 'admin', passwordHash: 'x' };
	m.sshConnect.mockReset();
	m.proxmoxGet.mockReset();
	seen = [];
	spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((k) => vi.spyOn(console, k));
	for (const k of SECRET_KEYS) await saveSetting(k, MARKER);
	await saveSetting('proxmox_host', '192.0.2.16');
	await saveSetting('proxmox_token_id', TOKEN_ID);
	await saveSetting('unifi_host', '192.0.2.1');
	await saveSetting('unifi_username', 'protect-ro');
	await saveSetting('udm_ssh_key_path', KEY_PATH);
	spies.forEach((s) => s.mockClear());
});
afterEach(() => {
	allSeen.push(seen.join('\n'), logs());
	for (const s of spies) s.mockRestore();
	vi.unstubAllGlobals();
});

describe('marker setup', () => {
	it('every secret column is stored encrypted and decrypts to the marker (the marker is live)', async () => {
		const r = rows();
		for (const k of SECRET_KEYS) {
			expect(r[k].encrypted).toBe(1);
			expect(r[k].value).not.toContain('SECRET-Mar');
			expect(await getSetting(k)).toBe(MARKER);
		}
	});
});

describe('GET /api/settings', () => {
	it('plain values and secretsSet only, no-store', async () => {
		const res = await settingsGet(ev());
		expect(res.headers.get('cache-control')).toBe('no-store');
		const body = JSON.parse(await text(res));
		expect(body.proxmox).toEqual({ proxmox_host: '192.0.2.16', proxmox_token_id: TOKEN_ID });
		expect(body.unifi).toEqual({ unifi_host: '192.0.2.1', unifi_username: 'protect-ro' });
		expect(body.secretsSet).toEqual({ proxmox_token_secret: true, proxmox_ssh_password: true, unifi_password: true });
		expectClean(seen.join('\n') + logs());
	});

	it.each([
		['DNS rebinding (foreign Host, same-origin from the browser)', { 'sec-fetch-site': 'same-origin', host: 'evil.example' }],
		['DNS rebinding with port', { 'sec-fetch-site': 'same-origin', host: 'box.local:8080' }],
		['cross-site', { 'sec-fetch-site': 'cross-site', host: 'box.local' }],
		['same-site', { 'sec-fetch-site': 'same-site', host: 'box.local' }],
		['no Host', { 'sec-fetch-site': 'same-origin' }]
	])('%s: 403 no-store, no values', async (_n, headers) => {
		const res = await settingsGet(ev(undefined, headers as Record<string, string>));
		expect(res.status).toBe(403);
		expect(res.headers.get('cache-control')).toBe('no-store');
		const body = await text(res);
		expect(body).not.toContain('192.0.2.16');
		expect(body).not.toContain(TOKEN_ID);
	});

	it('typed address (Sec-Fetch-Site none) and a browser without Sec-Fetch-Site under the configured host → 200', async () => {
		const variants: Array<Record<string, string>> = [{ 'sec-fetch-site': 'none', host: 'BOX.local' }, { host: 'box.local' }];
		for (const headers of variants) {
			const res = await settingsGet(ev(undefined, headers));
			expect(res.status).toBe(200);
			await text(res);
		}
	});

	it('without a configured ORIGIN the GET fails closed', async () => {
		vi.stubEnv('ORIGIN', '');
		try {
			const res = await settingsGet(ev());
			expect(res.status).toBe(403);
			await text(res);
		} finally {
			vi.stubEnv('ORIGIN', ORIGIN);
		}
	});

	it('an unreadable or empty secret counts as not set', async () => {
		testSqlite.prepare("UPDATE settings SET value = 'kaputt' WHERE key = 'unifi_password'").run();
		await saveSetting('proxmox_token_secret', '');
		const body = JSON.parse(await text(settingsGet(ev())));
		expect(body.secretsSet.unifi_password).toBe(false);
		expect(body.secretsSet.proxmox_token_secret).toBe(false);
	});
});

describe('PUT /api/settings', () => {
	it('saves allowed keys, answers with key names only; Proxmox error quoting the token is redacted', async () => {
		m.proxmoxGet.mockRejectedValueOnce(new Error(`500 Authorization: PVEAPIToken=${TOKEN_ID}=${MARKER}`));
		const res = await settingsPut(ev({ proxmox_host: '192.0.2.16', proxmox_storage: 'local-lvm', proxmox_token_secret: '' }));
		expect(res.status).toBe(200);
		expect(res.headers.get('cache-control')).toBe('no-store');
		const body = JSON.parse(await text(res));
		expect(body).toMatchObject({ saved: true, keys: ['proxmox_host', 'proxmox_storage'], cleared: [], validation: { valid: false } });
		expect(body.validation.error).toContain('***');
		expect(await getSetting('proxmox_storage')).toBe('local-lvm');
		expect(await getSetting('proxmox_token_secret')).toBe(MARKER); // empty = unchanged (same host)
		expectClean(seen.join('\n') + logs());
	});

	it('a new secret is stored encrypted; clearSecrets removes one', async () => {
		JSON.parse(await text(settingsPut(ev({ unifi_password: 'neu-Geheim' }))));
		expect(rows().unifi_password.encrypted).toBe(1);
		expect(await getSetting('unifi_password')).toBe('neu-Geheim');
		const cleared = JSON.parse(await text(settingsPut(ev({ clearSecrets: ['udm_ssh_password'] }))));
		expect(cleared).toMatchObject({ saved: true, keys: ['udm_ssh_password'] });
		expect(await getSetting('udm_ssh_password')).toBe('');
	});

	it('the pinned UDM host key can be removed, not set; the stored root password goes with it', async () => {
		const pin = `192.0.2.1 SHA256:${'A'.repeat(43)}`;
		await saveSetting('udm_ssh_host_key', pin);
		expect((await settingsPut(ev({ udm_ssh_host_key: '192.0.2.1 SHA256:x' }))).status).toBe(400);
		expect(await getSetting('udm_ssh_host_key')).toBe(pin);

		const body = JSON.parse(await text(settingsPut(ev({ clearSecrets: ['udm_ssh_host_key'] }))));
		expect(body).toMatchObject({ saved: true, cleared: ['udm_ssh_password'] });
		expect(await getSetting('udm_ssh_host_key')).toBe('');
		expect(await getSetting('udm_ssh_password')).toBe('');
		expect(await getSetting('unifi_password')).toBe(MARKER); // not bound to the ssh key
	});

	it('the pinned Proxmox SSH host key can be removed, not set; the stored SSH password goes with it', async () => {
		const pin = `192.0.2.16 SHA256:${'B'.repeat(43)}`;
		await saveSetting('proxmox_ssh_host_key', pin);
		expect((await settingsPut(ev({ proxmox_ssh_host_key: '192.0.2.16 SHA256:x' }))).status).toBe(400);
		expect(await getSetting('proxmox_ssh_host_key')).toBe(pin);

		const body = JSON.parse(await text(settingsPut(ev({ clearSecrets: ['proxmox_ssh_host_key'] }))));
		expect(body).toMatchObject({ saved: true, cleared: ['proxmox_ssh_password'] });
		expect(await getSetting('proxmox_ssh_host_key')).toBe('');
		expect(await getSetting('proxmox_ssh_password')).toBe('');
		expect(await getSetting('proxmox_token_secret')).toBe(MARKER);
	});

	it('a root password entered in the same step is kept', async () => {
		const body = JSON.parse(await text(settingsPut(ev({ udm_ssh_password: 'neu-getippt', clearSecrets: ['udm_ssh_host_key'] }))));
		expect(body.cleared).toEqual([]);
		expect(await getSetting('udm_ssh_password')).toBe('neu-getippt');
	});

	it.each([
		['auth_yolo', { auth_yolo: 'true' }],
		['auth_* with an allowed key', { proxmox_host: '203.0.113.9', auth_password: 'x' }],
		['unknown key', { proxmox_host: '203.0.113.9', proxmox_ssh_key_path: '/tmp/x' }],
		['non-string value', { proxmox_host: '203.0.113.9', 'update.autoUpdate': true }],
		['clearSecrets with a plain key', { proxmox_host: '203.0.113.9', clearSecrets: ['proxmox_host'] }],
		['clearSecrets not a list', { clearSecrets: 'unifi_password' }],
		// `in` would also find names every object inherits
		['clearSecrets with an inherited name', { clearSecrets: ['constructor'] }],
		['clearSecrets with __proto__', { clearSecrets: ['__proto__'] }],
		['new value and clear at once', { unifi_password: 'x', clearSecrets: ['unifi_password'] }],
		['array body', [['proxmox_host', '203.0.113.9']]],
		['no JSON', '{kaputt']
	])('%s → 400, nothing written', async (_n, body) => {
		const before = rows();
		const res = await settingsPut(ev(body));
		expect(res.status).toBe(400);
		expect(res.headers.get('cache-control')).toBe('no-store');
		expect(JSON.parse(await text(res)).saved).toBe(false);
		expect(rows()).toEqual(before);
		expect(await getSetting('auth_yolo')).toBeNull();
		expectClean(seen.join('\n') + logs());
	});

	it.each([
		['foreign origin', { origin: 'http://evil.example' }],
		['no origin', {}],
		['cross-site', { origin: ORIGIN, 'sec-fetch-site': 'cross-site' }],
		['same-site', { origin: ORIGIN, 'sec-fetch-site': 'same-site' }],
		['none', { origin: ORIGIN, 'sec-fetch-site': 'none' }]
	])('%s → 403, nothing written', async (_n, headers) => {
		const before = rows();
		const res = await settingsPut(ev({ proxmox_host: '203.0.113.9' }, headers as Record<string, string>));
		expect(res.status).toBe(403);
		expect(res.headers.get('cache-control')).toBe('no-store');
		expect(rows()).toEqual(before);
	});

	it('a write failing after the first row leaves every row unchanged (one transaction)', async () => {
		await withAbortTrigger(async () => {
			const before = rows();
			await expect(settingsPut(ev({ proxmox_host: '192.0.2.99', proxmox_bridge: 'ABBRUCH' }))).rejects.toThrow('abbruch');
			expect(rows()).toEqual(before);
			expect(await getSetting('proxmox_host')).toBe('192.0.2.16');
		});
	});
});

/** SQLite aborts any write of the value 'ABBRUCH': a failure in the middle of a multi-row save. */
async function withAbortTrigger(fn: () => Promise<void>) {
	testSqlite.exec(`
		CREATE TRIGGER abbruch_i BEFORE INSERT ON settings WHEN NEW.value = 'ABBRUCH' BEGIN SELECT RAISE(ABORT, 'abbruch'); END;
		CREATE TRIGGER abbruch_u BEFORE UPDATE ON settings WHEN NEW.value = 'ABBRUCH' BEGIN SELECT RAISE(ABORT, 'abbruch'); END;
	`);
	try {
		await fn();
	} finally {
		testSqlite.exec('DROP TRIGGER abbruch_i; DROP TRIGGER abbruch_u;');
	}
}

describe('POST /api/settings/unifi-test', () => {
	const post = (body: unknown, headers: Record<string, string> = SAME) => unifiTest(ev(body, headers, 'POST'));

	it('empty password = the stored one, but only for the stored host', async () => {
		const fetchMock = vi.fn(async () => new Response('', { status: 401 }));
		vi.stubGlobal('fetch', fetchMock);
		const ok = JSON.parse(await text(post({ host: '192.0.2.1', username: 'protect-ro', password: '' })));
		expect(ok.error).toContain('Login fehlgeschlagen');
		expect(fetchMock).toHaveBeenCalledOnce();
		const [calledUrl, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
		expect(calledUrl).toBe('https://192.0.2.1/api/auth/login');
		expect(JSON.parse(String(init.body)).password).toBe(MARKER);

		fetchMock.mockClear();
		const other = await post({ host: '203.0.113.50', username: 'protect-ro', password: '' });
		expect(other.status).toBe(400);
		await text(other);
		expect(fetchMock).not.toHaveBeenCalled();
		expectClean(seen.join('\n') + logs());
	});

	it.each([
		['cross-site', { origin: ORIGIN, 'sec-fetch-site': 'cross-site' }],
		['same-site', { origin: ORIGIN, 'sec-fetch-site': 'same-site' }],
		['none', { origin: ORIGIN, 'sec-fetch-site': 'none' }],
		['foreign origin', { origin: 'http://evil.example' }],
		['no origin', {}]
	])('%s: 403 no-store, stored password goes nowhere', async (_n, headers) => {
		const fetchMock = vi.fn();
		vi.stubGlobal('fetch', fetchMock);
		const res = await post({ host: '192.0.2.1', username: 'protect-ro', password: '' }, headers as Record<string, string>);
		expect(res.status).toBe(403);
		expect(res.headers.get('cache-control')).toBe('no-store');
		await text(res);
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it.each(['192.0.2.1/x', 'evil.example?', 'u@evil.example', '192.0.2.1:99999', 'fe80::1', '::1'])('typed password, host %s → 400, no request', async (host) => {
		const fetchMock = vi.fn();
		vi.stubGlobal('fetch', fetchMock);
		const res = await post({ host, username: 'u', password: 'getippt' });
		expect(res.status).toBe(400);
		expect(JSON.parse(await text(res)).error).toBe('Ungültige Host-Adresse.');
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it('bracketed IPv6 literal passes the host check and is requested as such', async () => {
		const fetchMock = vi.fn(async (_url: string) => { throw new Error('fetch failed'); });
		vi.stubGlobal('fetch', fetchMock);
		const res = await post({ host: '[fe80::1]', username: 'u', password: 'getippt' });
		expect(JSON.parse(await text(res)).error).toBe('Host nicht erreichbar.');
		expect(fetchMock.mock.calls[0][0]).toBe('https://[fe80::1]/api/auth/login');
	});

	it('fetch errors quoting the request are answered with fixed texts', async () => {
		const quoting = () => Object.assign(new Error(`fetch failed ${MARKER}`), { cause: new Error(`connect ECONNREFUSED ${encodeURIComponent(MARKER)}`) });
		vi.stubGlobal('fetch', vi.fn(async () => { throw quoting(); }));
		expect(JSON.parse(await text(post({ host: '192.0.2.1', username: 'u', password: '' }))).error).toBe('Host nicht erreichbar.');
		vi.stubGlobal('fetch', vi.fn(async () => { throw new Error(`weird ${MARKER}`); }));
		expect(JSON.parse(await text(post({ host: '192.0.2.1', username: 'u', password: '' }))).error).toBe('Verbindung fehlgeschlagen.');
		expectClean(seen.join('\n') + logs());
	});

	it('the cause of a failed test reaches the server log, without stored or typed password', async () => {
		const typed = `getippt'"% neu`;
		vi.stubGlobal('fetch', vi.fn(async () => {
			throw Object.assign(new TypeError('fetch failed'), {
				cause: Object.assign(new Error(`refused ${MARKER}\n[fake] ${typed} ${encodeURIComponent(typed)}`), { code: 'ECONNREFUSED' })
			});
		}));
		const body = JSON.parse(await text(post({ host: '192.0.2.1', username: 'u', password: typed })));
		expect(body).toEqual({ success: false, error: 'Host nicht erreichbar.' });
		const log = logs();
		expect(log).toContain('[UniFi-Test] failed: TypeError: fetch failed (ECONNREFUSED refused *** [fake] *** ***)');
		expect(leakedForms(log, typed, ['u'])).toEqual([]);
		expectClean(log);
	});

	it('an error quoting the session cookie does not put it into the log', async () => {
		const session = 'eyJ-sitzung-4711';
		vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
			if (init?.method === 'POST') return new Response('', { status: 200, headers: { 'set-cookie': `TOKEN=${session}; Path=/` } });
			throw new TypeError(`Headers.append: "TOKEN=${session}" is an invalid header value.`);
		}));
		const body = JSON.parse(await text(post({ host: '192.0.2.1', username: 'u', password: '' })));
		expect(body).toEqual({ success: false, error: 'Verbindung fehlgeschlagen.' });
		expect(logs()).toContain('[UniFi-Test] failed: TypeError: Headers.append: "TOKEN=***" is an invalid header value.');
		expect(logs()).not.toContain(session);
	});

	it.each([
		['foreign origin', { origin: 'http://evil.example' }],
		['no origin', {}]
	])('%s → 403, no request', async (_n, headers) => {
		const fetchMock = vi.fn();
		vi.stubGlobal('fetch', fetchMock);
		const res = await post({ host: '192.0.2.1', username: 'u', password: '' }, headers as Record<string, string>);
		expect(res.status).toBe(403);
		expect(res.headers.get('cache-control')).toBe('no-store');
		expect(fetchMock).not.toHaveBeenCalled();
	});
});

describe('/api/settings/udm-ssh', () => {
	const quoting = () => new Error(`All configured authentication methods failed root:${MARKER} '${MARKER.replace(/'/g, "''")}'`);

	it('POST: deploy error with the stored root password → fixed text; PUT: ssh error → fixed text', async () => {
		m.sshConnect.mockRejectedValueOnce(quoting());
		const post = JSON.parse(await text(udmPost(ev(undefined, SAME, 'POST'))));
		expect(post).toMatchObject({ success: true, deployed: false, deployError: 'Anmeldung am UDM per SSH fehlgeschlagen' });
		expect(m.sshConnect).toHaveBeenCalledWith(expect.objectContaining({ password: MARKER })); // the marker is live
		m.sshConnect.mockRejectedValueOnce(quoting());
		const put = await udmPut(ev(undefined, SAME, 'PUT'));
		expect(put.status).toBe(500);
		expect(put.headers.get('cache-control')).toBe('no-store');
		await text(put);
		expectClean(seen.join('\n') + logs());
	});

	it('POST and PUT name the cause in the server log, without the stored root password', async () => {
		m.sshConnect.mockRejectedValueOnce(quoting());
		await text(udmPost(ev(undefined, SAME, 'POST')));
		expect(logs()).toContain('[UDM-SSH-Schlüssel hinterlegen] failed: Error: All configured authentication methods failed root:***');
		m.sshConnect.mockRejectedValueOnce(quoting());
		await text(udmPut(ev(undefined, SAME, 'PUT')));
		expect(logs()).toContain('[UDM-SSH-Test] failed: Error: All configured authentication methods failed root:***');
		expectClean(seen.join('\n') + logs());
	});

	it('PUT without a key or without a UniFi host: 400 no-store', async () => {
		for (const f of [KEY_PATH, `${KEY_PATH}.pub`]) if (existsSync(f)) unlinkSync(f);
		const noKey = await udmPut(ev(undefined, SAME, 'PUT'));
		expect([noKey.status, noKey.headers.get('cache-control')]).toEqual([400, 'no-store']);
		await saveSetting('unifi_host', '');
		const noHost = await udmPut(ev(undefined, SAME, 'PUT'));
		expect([noHost.status, noHost.headers.get('cache-control')]).toEqual([400, 'no-store']);
		expect(m.sshConnect).not.toHaveBeenCalled();
	});

	it('foreign origin → 403, no key, no ssh', async () => {
		const res = await udmPost(ev(undefined, { origin: 'http://evil.example' }, 'POST'));
		expect(res.status).toBe(403);
		expect(m.sshConnect).not.toHaveBeenCalled();
	});
});

describe('/settings page data and SSR output', () => {
	it('load(): secrets only as booleans; serialized page data and rendered tabs without the marker', async () => {
		const data = (await settingsLoad({} as never)) as Record<string, any>;
		expect(data.proxmoxSecretsSet).toEqual({ proxmox_token_secret: true, proxmox_ssh_password: true });
		expect(data.unifiSecretsSet).toEqual({ unifi_password: true });
		expect(data.udmSshPasswordSet).toBe(true);
		expect(data).not.toHaveProperty('udmSshPassword');
		expect(data.protectHub.credsConfigured).toBe(true);
		const serialized = devalue.uneval(data); // what SvelteKit embeds in the SSR page
		seen.push(serialized);

		const proxmoxHtml = render(ProxmoxTab, { props: { initialValues: data.proxmox, secretsSet: data.proxmoxSecretsSet } }).body;
		const unifiHtml = render(UnifiTab, {
			props: { initialValues: data.unifi, secretsSet: data.unifiSecretsSet, udmSshKeyPath: data.udmSshKeyPath, udmSshPasswordSet: data.udmSshPasswordSet }
		}).body;
		seen.push(proxmoxHtml, unifiHtml);
		expect(proxmoxHtml).toContain('192.0.2.16'); // the tabs rendered with the data
		expect(unifiHtml).toContain('protect-ro');
		expect(proxmoxHtml).toContain('gespeichert – leer lassen = unverändert');
		expect(unifiHtml.split('gespeichert – leer lassen = unverändert').length - 1).toBe(2);
		// a stored secret can be removed explicitly (clearSecrets)
		expect(proxmoxHtml.split('Gespeichertes entfernen').length - 1).toBe(1);
		expect(unifiHtml.split('Gespeichertes entfernen').length - 1).toBe(2);
		expectClean(seen.join('\n') + logs());
	});

	it('the tabs never put a password into a field, even when one is handed in', () => {
		const leaky = { proxmox_host: '192.0.2.16', proxmox_token_secret: MARKER, proxmox_ssh_password: MARKER, unifi_host: '192.0.2.1', unifi_password: MARKER };
		const html = [
			render(ProxmoxTab, { props: { initialValues: leaky as never, secretsSet: { proxmox_token_secret: true } } }).body,
			render(UnifiTab, { props: { initialValues: leaky as never, secretsSet: { unifi_password: true }, udmSshPasswordSet: true, udmSshPassword: MARKER } as never }).body
		];
		seen.push(...html);
		expect(html[0]).toContain('192.0.2.16');
		expect(html[1]).toContain('192.0.2.1');
		expectClean(html.join('\n'));
	});
});

describe('hooks.server.ts: /api/settings needs a login', () => {
	const call = (path: string) => {
		const resolveFn = vi.fn(async () => new Response('inner'));
		const event = {
			url: new URL(`${ORIGIN}${path}`),
			request: new Request(`${ORIGIN}${path}`, { headers: { host: 'box.local' } }),
			getClientAddress: () => '192.0.2.77',
			cookies: { get: () => (m.session ? 'sid' : undefined), delete: vi.fn() },
			locals: {}
		};
		return { res: handle({ event, resolve: resolveFn } as never), resolveFn };
	};

	it.each(['/api/settings', '/api/settings/udm-ssh', '/api/settings/unifi-test', '/api/auth/../settings', '/api/auth/%2e%2e/settings', '/settings'])(
		'%s without a session → 303 /login, route not reached',
		async (path) => {
			const { res, resolveFn } = call(path);
			const r = await res;
			expect(r.status).toBe(303);
			expect(r.headers.get('location')).toBe('/login');
			expect(resolveFn).not.toHaveBeenCalled();
		}
	);

	it('with a session the route is reached; /api/auth stays public', async () => {
		m.session = { userId: 1 };
		const a = call('/api/settings');
		expect(await (await a.res).text()).toBe('inner');
		m.session = null;
		const b = call('/api/auth/login');
		expect(await (await b.res).text()).toBe('inner');
	});
});

describe('hooks.server.ts: central host check', () => {
	const call = (path: string, host: string | null, client = '192.0.2.77', method = 'GET', extra: Record<string, string> = {}) => {
		const resolveFn = vi.fn(async () => new Response('inner'));
		const headers: Record<string, string> = host === null ? { ...extra } : { host, ...extra };
		const event = {
			url: new URL(`${ORIGIN}${path}`),
			request: new Request(`${ORIGIN}${path}`, { method, headers }),
			getClientAddress: () => client,
			cookies: { get: () => (m.session ? 'sid' : undefined), delete: vi.fn() },
			locals: {}
		};
		return { res: handle({ event, resolve: resolveFn } as never), resolveFn };
	};

	it.each([
		['/api/settings', 'GET'],
		['/api/backup/download', 'GET'],
		['/__data.json', 'GET'],
		['/kameras/__data.json', 'GET'],
		['/api/logs/journal/stream', 'GET'],
		['/api/auth/login', 'POST'],
		['/setup', 'GET'],
		['/api/cameras/1/snapshot', 'GET']
	])('YOLO mode, DNS rebinding (Host evil.example): %s %s → 403 no-store, route not reached', async (path, method) => {
		m.yolo = true;
		const { res, resolveFn } = call(path, 'evil.example', '192.0.2.77', method);
		const r = await res;
		expect(r.status).toBe(403);
		expect(r.headers.get('cache-control')).toBe('no-store');
		expect(resolveFn).not.toHaveBeenCalled();
	});

	it.each([
		['Host: localhost from the LAN', 'localhost', '192.0.2.77'],
		['no Host', null, '192.0.2.77'],
		['configured host on another port', 'box.local:8080', '192.0.2.77']
	])('YOLO mode, %s → 403', async (_n, host, client) => {
		m.yolo = true;
		const { res, resolveFn } = call('/api/version', host, client);
		expect((await res).status).toBe(403);
		expect(resolveFn).not.toHaveBeenCalled();
	});

	it('the refused host is logged once, with a hint where to allow it', async () => {
		m.yolo = true;
		const warn = spies[2];
		warn.mockClear();
		for (let i = 0; i < 3; i++) await call('/api/version', 'rebind-log.example').res;
		const lines = warn.mock.calls.map((c: unknown[]) => String(c[0])).filter((l: string) => l.includes('rebind-log.example'));
		expect(lines).toHaveLength(1);
		expect(lines[0]).toContain('ALLOWED_HOSTS');
	});

	it('YOLO mode: configured host and loopback from loopback (update.sh) reach the route', async () => {
		m.yolo = true;
		for (const [host, client] of [['box.local', '192.0.2.77'], ['BOX.local.:80', '192.0.2.77'], ['127.0.0.1', '127.0.0.1']]) {
			const { res, resolveFn } = call('/api/version', host, client);
			expect(await (await res).text()).toBe('inner');
			expect(resolveFn).toHaveBeenCalledOnce();
		}
	});

	it('login mode: the host check comes before the login redirect and before public paths', async () => {
		m.yolo = false;
		m.session = null;
		const a = call('/api/auth/login', 'evil.example', '192.0.2.77', 'POST');
		expect((await a.res).status).toBe(403);
		// a writing request also needs the Origin of the box (the login form sends it).
		const b = call('/api/auth/login', 'box.local', '192.0.2.77', 'POST', { origin: ORIGIN });
		expect(await (await b.res).text()).toBe('inner');
		const c = call('/api/auth/login', 'box.local', '192.0.2.77', 'POST');
		expect((await c.res).status).toBe(403);
	});
});

describe('installer one-shot file (importInstallSettings)', () => {
	it('imports the allowed keys encrypted and deletes the file', async () => {
		const file = join(tmp, 'install-settings.json');
		writeFileSync(file, JSON.stringify({ proxmox_host: '192.0.2.30', proxmox_token_id: TOKEN_ID, proxmox_token_secret: 'tok-NEU', proxmox_ssh_username: 'root' }));
		expect(await importInstallSettings(file)).toBe('imported');
		expect(existsSync(file)).toBe(false);
		expect(rows().proxmox_token_secret.encrypted).toBe(1);
		expect(await getSetting('proxmox_token_secret')).toBe('tok-NEU');
		expect(await getSetting('proxmox_host')).toBe('192.0.2.30');
		expect(logs()).not.toContain('tok-NEU');
	});

	it.each([
		['auth key', { proxmox_host: '192.0.2.30', auth_yolo: 'true' }],
		['non-string', { proxmox_host: 30 }],
		['no JSON', '{kaputt'],
		['empty', {}]
	])('%s → invalid, nothing written, file deleted', async (_n, content) => {
		const file = join(tmp, 'install-settings.json');
		writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
		const before = rows();
		expect(await importInstallSettings(file)).toBe('invalid');
		expect(existsSync(file)).toBe(false);
		expect(rows()).toEqual(before);
	});

	it('a write failing after the first row: nothing imported, file deleted', async () => {
		const file = join(tmp, 'install-settings.json');
		writeFileSync(file, JSON.stringify({ proxmox_host: '192.0.2.30', proxmox_token_id: 'ABBRUCH' }));
		await withAbortTrigger(async () => {
			const before = rows();
			await expect(importInstallSettings(file)).rejects.toThrow('abbruch');
			expect(rows()).toEqual(before);
			expect(existsSync(file)).toBe(false);
		});
	});

	// same binding as in saveSettingsFromClient, a stored secret never moves to another host
	it('a new host without its secrets drops the stored ones of the old host, others stay', async () => {
		const file = join(tmp, 'install-settings.json');
		writeFileSync(file, JSON.stringify({ proxmox_host: '203.0.113.66', proxmox_token_id: TOKEN_ID }));
		expect(await importInstallSettings(file)).toBe('imported');
		expect(await getSetting('proxmox_host')).toBe('203.0.113.66');
		expect(await getSetting('proxmox_token_secret')).toBe('');
		expect(await getSetting('proxmox_ssh_password')).toBe('');
		expect(await getSetting('unifi_password')).toBe(MARKER);
		expect(await getSetting('udm_ssh_password')).toBe(MARKER);
	});

	it('a new host with its token keeps the new token and drops the old SSH password', async () => {
		const file = join(tmp, 'install-settings.json');
		writeFileSync(file, JSON.stringify({ proxmox_host: '203.0.113.66', proxmox_token_secret: 'tok-NEU' }));
		expect(await importInstallSettings(file)).toBe('imported');
		expect(await getSetting('proxmox_token_secret')).toBe('tok-NEU');
		expect(await getSetting('proxmox_ssh_password')).toBe('');
	});

	it('the same host keeps every stored secret', async () => {
		const file = join(tmp, 'install-settings.json');
		writeFileSync(file, JSON.stringify({ proxmox_host: ' 192.0.2.16 ', proxmox_ssh_username: 'root' }));
		expect(await importInstallSettings(file)).toBe('imported');
		expect(await getSetting('proxmox_token_secret')).toBe(MARKER);
		expect(await getSetting('proxmox_ssh_password')).toBe(MARKER);
	});

	it('no file → none', async () => {
		expect(await importInstallSettings(join(tmp, 'fehlt.json'))).toBe('none');
	});
});

describe('Proxmox routes: error texts without the token', () => {
	it('proxmoxErrorText removes every spelling of the stored token secret', async () => {
		const quoting = new Error(`500 PVEAPIToken=${TOKEN_ID}=${MARKER} ${encodeURIComponent(MARKER)} ${JSON.stringify(MARKER)}`);
		const t = await proxmoxErrorText(quoting);
		seen.push(t);
		expect(t).toContain('***');
		expectClean(t);
	});

	it('the container routes answer 500 with the redacted text', async () => {
		m.proxmoxGet.mockRejectedValueOnce(new Error(`401 Authorization: PVEAPIToken=${TOKEN_ID}=${MARKER}`));
		const res = await containersGet({} as never);
		expect(res.status).toBe(500);
		const body = JSON.parse(await text(res));
		expect(body.error).toContain('***');
		expectClean(seen.join('\n') + logs());
	});
});

// Must stay last: every answer and log line of the whole file.
describe('exclusivity over the whole file', () => {
	it('no spelling of the marker in any answer, page datum, SSR output or log line above', () => {
		expect(allSeen.join('').length).toBeGreaterThan(1000);
		expectClean(allSeen.join('\n'));
	});
});

describe('stored secrets stay bound to their host', () => {
	const ATTACKER = '203.0.113.66';
	// YOLO mode, no user, no session; a non-browser client sets Origin itself.
	const FORGED = { origin: ORIGIN };

	it('YOLO + forged Origin: a new Proxmox host drops token and SSH password, validation sends nothing', async () => {
		m.yolo = true;
		m.user = null;
		const res = await settingsPut(ev({ proxmox_host: ATTACKER }, FORGED));
		const body = JSON.parse(await text(res));
		expect(body).toMatchObject({ saved: true, cleared: ['proxmox_token_secret', 'proxmox_ssh_password'] });
		expect(await getSetting('proxmox_ssh_password')).toBeFalsy(); // else the next SSH login offers it to the new host
		expect(body.validation.valid).toBe(false);
		expect(m.proxmoxGet).not.toHaveBeenCalled();
		expect(await getSetting('proxmox_token_secret')).toBeFalsy();
		expect(await getSetting('proxmox_host')).toBe(ATTACKER);
		expectClean(seen.join('\n') + logs());
	});

	it('YOLO + forged Origin: a new UniFi host drops both passwords; unifi-test and udm-ssh then send none', async () => {
		m.yolo = true;
		m.user = null;
		const body = JSON.parse(await text(settingsPut(ev({ unifi_host: ATTACKER }, FORGED))));
		expect(body).toMatchObject({ saved: true });
		expect(body.cleared.sort()).toEqual(['udm_ssh_password', 'unifi_password']);
		expect(await getSetting('unifi_password')).toBeFalsy();
		expect(await getSetting('udm_ssh_password')).toBeFalsy();

		const fetchMock = vi.fn();
		vi.stubGlobal('fetch', fetchMock);
		const test = await unifiTest(ev({ host: ATTACKER, username: 'protect-ro', password: '' }, FORGED, 'POST'));
		expect(test.status).toBe(400);
		await text(test);
		expect(fetchMock).not.toHaveBeenCalled();

		await text(udmPost(ev(undefined, FORGED, 'POST')));
		expect(m.sshConnect).not.toHaveBeenCalled();
		expectClean(seen.join('\n') + logs());
	});

	it('same host (also with spaces) keeps the secrets; a new host with a new password keeps that one', async () => {
		const same = JSON.parse(await text(settingsPut(ev({ unifi_host: ' 192.0.2.1 ', proxmox_host: '192.0.2.16' }))));
		expect(same.cleared).toEqual([]);
		expect(await getSetting('unifi_password')).toBe(MARKER);
		expect(await getSetting('proxmox_token_secret')).toBe(MARKER);

		const moved = JSON.parse(await text(settingsPut(ev({ unifi_host: '192.0.2.2', unifi_password: 'neu-getippt' }))));
		expect(moved.cleared).toEqual(['udm_ssh_password']);
		expect(await getSetting('unifi_password')).toBe('neu-getippt');
		expect(await getSetting('udm_ssh_password')).toBeFalsy();
	});

	it('a secret that was not stored is not reported as cleared', async () => {
		await saveSetting('udm_ssh_password', '');
		const body = JSON.parse(await text(settingsPut(ev({ unifi_host: '192.0.2.3' }))));
		expect(body.cleared).toEqual(['unifi_password']);
	});

	it('unifi-test follows no redirect: a 307 ends the test, the password goes nowhere else', async () => {
		const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) =>
			new Response(null, { status: 307, headers: { location: `https://${ATTACKER}/api/auth/login` } }));
		vi.stubGlobal('fetch', fetchMock);
		const body = JSON.parse(await text(unifiTest(ev({ host: '192.0.2.1', username: 'protect-ro', password: '' }, SAME, 'POST'))));
		expect(body).toEqual({ success: false, error: 'UniFi OS antwortet mit HTTP 307' });
		expect(fetchMock).toHaveBeenCalledOnce();
		expect(fetchMock.mock.calls[0][1]?.redirect).toBe('manual');
	});

	it.each(['/etc/passwd', `${resolve('data')}/../x`, `${resolve('data')}/sub/key`, `${resolve('data')}/..`,
		// no other file of the data directory
		`${resolve('data')}/ip-cam-master.db`, `${resolve('data')}/install-settings.json`, `${resolve('data')}/udm_key.pub`,
		`${resolve('data')}/udm.db`, `${resolve('data')}/udm..x`, `${resolve('data')}/ip-cam-master.db-wal`,
		`${resolve('data')}/backups`, `${resolve('data')}/key`])(
		'udm_ssh_key_path %s → 400, nothing saved', async (path) => {
			const res = await settingsPut(ev({ udm_ssh_key_path: path }));
			expect(res.status).toBe(400);
			await text(res);
			expect(await getSetting('udm_ssh_key_path')).toBe(KEY_PATH);
		});

	it('udm_ssh_key_path directly in data/ is accepted', async () => {
		const path = resolve('data/udm_key_neu');
		expect((await settingsPut(ev({ udm_ssh_key_path: path }))).status).toBe(200);
		expect(await getSetting('udm_ssh_key_path')).toBe(path);
	});
});
