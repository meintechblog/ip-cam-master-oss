// update.sh calls the drain route and the health check from the box
// itself, without a session. The login check must let exactly these two pass,
// otherwise the drain does nothing and every update is rolled back.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const auth = vi.hoisted(() => ({ user: null as null | { id: number } }));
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
vi.mock('$lib/server/services/auth', () => ({ validateSession: () => null, isYoloMode: () => false, getUser: () => auth.user }));
vi.mock('$lib/server/orchestration/protect-hub/reconcile', () => ({ isReconcilerBusy: () => false }));

import { handle } from './hooks.server';

const DRAIN = '/api/internal/prepare-for-shutdown';
const VERSION = '/api/version';
const ORIGIN_HOST = '192.168.3.50';

type Req = { method?: string; host?: string; client?: string; headers?: Record<string, string> };
async function ask(path: string, { method = 'GET', host = '127.0.0.1', client = '127.0.0.1', headers = {} }: Req = {}) {
	const resolve = vi.fn(async () => new Response('route'));
	const url = new URL(`http://${host}${path}`);
	const res = await handle({
		event: {
			url,
			request: new Request(url, { method, headers: { host, ...headers } }),
			getClientAddress: () => client,
			cookies: { get: () => undefined, delete: () => {} },
			locals: {}
		},
		resolve
	} as never);
	return { status: res.status, reached: resolve.mock.calls.length === 1 };
}

describe('update.sh reaches its two routes without a session', () => {
	beforeEach(() => {
		process.env.ORIGIN = `http://${ORIGIN_HOST}`;
		auth.user = { id: 1 };
	});

	it.each([
		['with a user', { id: 1 }],
		['before the setup', null]
	])('drain and health check from loopback, %s', async (_name, user) => {
		auth.user = user;
		expect(await ask(DRAIN, { method: 'POST' })).toEqual({ status: 200, reached: true });
		expect(await ask(VERSION)).toEqual({ status: 200, reached: true });
	});

	it('from the LAN both still need a login', async () => {
		for (const [path, method] of [[DRAIN, 'POST'], [VERSION, 'GET']]) {
			// a POST without Origin ends at the same-origin check (403) before the login (303).
			expect(await ask(path, { method, host: ORIGIN_HOST, client: '192.168.3.9' })).toEqual({ status: method === 'GET' ? 303 : 403, reached: false });
			expect(await ask(path, { method, host: '127.0.0.1', client: '192.168.3.9' })).toEqual({ status: 403, reached: false });
		}
	});

	it('a proxy on the box does not pass', async () => {
		const headers = { 'x-forwarded-for': '192.168.3.9' };
		expect((await ask(DRAIN, { method: 'POST', headers })).reached).toBe(false);
		expect((await ask(DRAIN, { method: 'POST', host: ORIGIN_HOST, headers })).reached).toBe(false);
	});

	it('a page in a browser on the box does not pass', async () => {
		expect((await ask(DRAIN, { method: 'POST', headers: { origin: 'http://evil.example' } })).reached).toBe(false);
		expect((await ask(DRAIN, { method: 'POST', headers: { 'sec-fetch-site': 'cross-site' } })).reached).toBe(false);
	});

	it.each([
		[DRAIN, 'GET'],
		[VERSION, 'POST'],
		[`${DRAIN}/x`, 'POST'],
		[`${VERSION}/__data.json`, 'GET'],
		['/api/update/run', 'POST'],
		['/api/update/ack-rollback', 'POST'],
		['/api/settings', 'GET'],
		['/', 'GET']
	])('nothing else from loopback: %s %s', async (path, method) => {
		expect(await ask(path, { method })).toEqual({ status: method === 'GET' ? 303 : 403, reached: false });
	});
});
