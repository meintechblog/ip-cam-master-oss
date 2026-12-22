// every writing request
// (POST, PUT, PATCH, DELETE) needs a same-origin Origin header, in YOLO mode
// too, before any route runs; addresses from ALLOWED_HOSTS count as the box.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const auth = vi.hoisted(() => ({ yolo: true, user: null as null | { id: number } }));
vi.mock('$app/environment', () => ({ building: true, browser: false, dev: false, version: 'test' }));
vi.mock('$lib/server/services/settings', () => ({ importInstallSettings: vi.fn() }));
vi.mock('$lib/server/services/update-state-store', () => ({ initUpdateStateStore: vi.fn() }));
vi.mock('$lib/server/services/scheduler', () => ({ startScheduler: vi.fn() }));
vi.mock('$lib/server/services/update-runner', () => ({
	ensureUpdateScriptInstalled: vi.fn(),
	ensureUpdaterUnitInstalled: vi.fn()
}));
vi.mock('$lib/server/services/update-history', () => ({ reconcileRunningEntries: vi.fn() }));
vi.mock('$lib/server/services/update-checker', () => ({ startUpdateChecker: vi.fn() }));
vi.mock('$lib/server/services/metrics', () => ({ startMetricsFlusher: vi.fn(), stopMetricsFlusher: vi.fn(), recordMetric: vi.fn() }));
vi.mock('$lib/server/services/stream-health-sampler', () => ({ startStreamHealthSampler: vi.fn(), stopStreamHealthSampler: vi.fn() }));
vi.mock('$lib/server/services/auth', () => ({
	validateSession: (id: string) => (id === 'gut' ? { id: 1 } : null),
	isYoloMode: () => auth.yolo,
	getUser: () => auth.user
}));
vi.mock('$lib/server/orchestration/protect-hub/reconcile', () => ({ isReconcilerBusy: () => false }));

import { handle } from './hooks.server';
import { isSameOrigin, isTrustedRead } from '$lib/server/same-origin';

const BOX = '192.168.3.50';
const STOP = '/api/proxmox/containers/101/stop';

type Req = { method?: string; host?: string; client?: string; headers?: Record<string, string>; session?: string };
async function ask(path: string, { method = 'POST', host = BOX, client = '192.168.3.9', headers = {}, session }: Req = {}) {
	const resolve = vi.fn(async () => new Response('route'));
	const url = new URL(`http://${BOX}${path}`); // adapter-node: url from ORIGIN
	const res = await handle({
		event: {
			url,
			request: new Request(url, { method, headers: { host, ...headers } }),
			getClientAddress: () => client,
			cookies: { get: () => session, delete: () => {} },
			locals: {}
		},
		resolve
	} as never);
	return { status: res.status, reached: resolve.mock.calls.length === 1 };
}

beforeEach(() => {
	vi.stubEnv('ORIGIN', `http://${BOX}`);
	vi.stubEnv('ALLOWED_HOSTS', '');
	auth.yolo = true;
	auth.user = null;
});
afterEach(() => vi.unstubAllEnvs());

describe('writing requests need the same origin, YOLO mode included', () => {
	it.each(['POST', 'PUT', 'PATCH', 'DELETE'])('%s without Origin (no-cors fetch of another page) is refused', async (method) => {
		expect(await ask(STOP, { method })).toEqual({ status: 403, reached: false });
	});

	it.each(['/start', '/restart', '/stop'])('container %s from another page is refused', async (action) => {
		const path = `/api/proxmox/containers/101${action}`;
		expect(await ask(path, { headers: { origin: 'http://192.168.3.99' } })).toEqual({ status: 403, reached: false });
		expect(await ask(path, { headers: { origin: `http://${BOX}`, 'sec-fetch-site': 'cross-site' } })).toEqual({ status: 403, reached: false });
	});

	it('the app itself (same origin) still reaches the route', async () => {
		expect(await ask(STOP, { headers: { origin: `http://${BOX}`, 'sec-fetch-site': 'same-origin' } })).toEqual({ status: 200, reached: true });
	});

	it('also with a login: a valid session does not replace the Origin', async () => {
		auth.yolo = false;
		auth.user = { id: 1 };
		expect(await ask(STOP, { session: 'gut' })).toEqual({ status: 403, reached: false });
		expect(await ask(STOP, { session: 'gut', headers: { origin: `http://${BOX}` } })).toEqual({ status: 200, reached: true });
	});

	it('login and setup forms are writing requests too', async () => {
		expect((await ask('/login', { headers: { origin: 'http://evil.example' } })).reached).toBe(false);
		expect((await ask('/login', { headers: { origin: `http://${BOX}` } })).reached).toBe(true);
	});

	it('reading requests are untouched', async () => {
		expect(await ask(STOP, { method: 'GET' })).toEqual({ status: 200, reached: true });
	});

	it('update.sh drain from loopback without Origin still passes', async () => {
		expect(await ask('/api/internal/prepare-for-shutdown', { host: '127.0.0.1', client: '127.0.0.1' })).toEqual({ status: 200, reached: true });
	});
});

describe('addresses from ALLOWED_HOSTS are usable, not only reachable', () => {
	beforeEach(() => vi.stubEnv('ALLOWED_HOSTS', 'ipcam.lan, 192.168.3.51:8080'));

	const post = (origin: string, host = 'ipcam.lan') => new Request(`http://${BOX}/api/settings`, { method: 'PUT', headers: { host, origin } });
	const get = (host: string, site?: string) => new Request(`http://${BOX}/api/settings`, { headers: { host, ...(site ? { 'sec-fetch-site': site } : {}) } });
	const url = new URL(`http://${BOX}/api/settings`);

	it('writing from an alternative address passes the hook and isSameOrigin', async () => {
		expect(await ask('/api/settings', { method: 'PUT', host: 'ipcam.lan', headers: { origin: 'http://ipcam.lan', 'sec-fetch-site': 'same-origin' } })).toEqual({ status: 200, reached: true });
		expect(isSameOrigin(post('http://ipcam.lan'), url)).toBe(true);
		expect(isSameOrigin(post('http://IPCAM.LAN.'), url)).toBe(true);
		expect(isSameOrigin(post('http://192.168.3.51:8080', '192.168.3.51:8080'), url)).toBe(true);
	});

	it('reading the settings from an alternative address passes isTrustedRead', () => {
		expect(isTrustedRead(get('ipcam.lan', 'same-origin'))).toBe(true);
		expect(isTrustedRead(get('192.168.3.51:8080'))).toBe(true);
		expect(isTrustedRead(get(BOX))).toBe(true);
	});

	it('everything else stays refused', () => {
		expect(isSameOrigin(post('http://evil.lan'), url)).toBe(false);
		expect(isSameOrigin(post('https://ipcam.lan'), url)).toBe(false); // other scheme
		expect(isSameOrigin(post('http://ipcam.lan:81'), url)).toBe(false); // other port
		expect(isSameOrigin(post('http://192.168.3.51'), url)).toBe(false); // listed with port 8080
		expect(isSameOrigin(post('http://localhost'), url)).toBe(false);
		expect(isSameOrigin(post('null'), url)).toBe(false);
		expect(isTrustedRead(get('evil.lan'))).toBe(false);
		expect(isTrustedRead(get('ipcam.lan', 'cross-site'))).toBe(false);
		expect(isTrustedRead(get('localhost'))).toBe(false);
	});

	it('without ORIGIN nothing passes, ALLOWED_HOSTS alone is not enough', () => {
		vi.stubEnv('ORIGIN', '');
		expect(isSameOrigin(post('http://ipcam.lan'), url)).toBe(false);
		expect(isTrustedRead(get('ipcam.lan'))).toBe(false);
	});
});
