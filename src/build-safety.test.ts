// `npm run build` loads every route once (SvelteKit's analyse step) and
// with it db/client.ts. That must neither need nor touch a database: install.sh
// builds before `drizzle-kit push`, so on a fresh box data/ has no tables yet.
// hooks.server.ts is loaded by a build only once a route is prerendered.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const env = vi.hoisted(() => ({ building: false }));
vi.mock('$app/environment', () => ({
	get building() {
		return env.building;
	},
	browser: false,
	dev: false,
	version: 'test'
}));

const started = vi.hoisted(() => ({ names: [] as string[] }));
const spy = vi.hoisted(() => (name: string, result?: unknown) => () => {
	started.names.push(name);
	return result;
});
vi.mock('$lib/server/services/settings', () => ({
	importInstallSettings: spy('importInstallSettings', Promise.resolve('none'))
}));
vi.mock('$lib/server/services/update-state-store', () => ({ initUpdateStateStore: spy('initUpdateStateStore') }));
vi.mock('$lib/server/services/scheduler', () => ({ startScheduler: spy('startScheduler') }));
vi.mock('$lib/server/services/update-runner', () => ({
	ensureUpdateScriptInstalled: spy('ensureUpdateScriptInstalled', Promise.resolve()),
	ensureUpdaterUnitInstalled: spy('ensureUpdaterUnitInstalled', Promise.resolve())
}));
vi.mock('$lib/server/services/update-history', () => ({
	reconcileRunningEntries: spy('reconcileRunningEntries', Promise.resolve(0))
}));
vi.mock('$lib/server/services/update-checker', () => ({ startUpdateChecker: spy('startUpdateChecker') }));
vi.mock('$lib/server/services/metrics', () => ({
	startMetricsFlusher: spy('startMetricsFlusher'),
	stopMetricsFlusher: () => {},
	recordMetric: spy('recordMetric')
}));
vi.mock('$lib/server/services/stream-health-sampler', () => ({
	startStreamHealthSampler: spy('startStreamHealthSampler'),
	stopStreamHealthSampler: () => {}
}));
vi.mock('$lib/server/services/auth', () => ({
	validateSession: () => null,
	isYoloMode: () => false,
	getUser: () => null
}));
vi.mock('$lib/server/orchestration/protect-hub/reconcile', () => ({ isReconcilerBusy: () => false }));
// ensureOriginOrRestart ends the process when it added ORIGIN.
const origin = vi.hoisted(() => ({ restart: false }));
vi.mock('$lib/server/ensure-origin', () => ({
	ensureOriginOrRestart: () => {
		started.names.push('ensureOriginOrRestart');
		if (origin.restart) process.exit(1);
	}
}));

const ALL = [
	'ensureOriginOrRestart',
	'importInstallSettings',
	'initUpdateStateStore',
	'startScheduler',
	'ensureUpdateScriptInstalled',
	'ensureUpdaterUnitInstalled',
	'reconcileRunningEntries',
	'startUpdateChecker',
	'startMetricsFlusher',
	'recordMetric',
	'startStreamHealthSampler'
];

let dir: string;
const home = process.cwd();

beforeEach(() => {
	vi.resetModules();
	started.names = [];
	dir = mkdtempSync(join(tmpdir(), 'build-safety-'));
});
afterEach(() => {
	process.chdir(home);
	process.removeAllListeners('SIGTERM');
	process.removeAllListeners('SIGINT');
	rmSync(dir, { recursive: true, force: true });
});

describe('build without a database', () => {
	it('loads the db client while building without creating data/', async () => {
		env.building = true;
		process.chdir(dir);
		const { sqlite } = await import('$lib/server/db/client');
		expect(sqlite.memory).toBe(true);
		expect(existsSync(join(dir, 'data'))).toBe(false);
		sqlite.close();
	});

	it('still fails loudly at runtime when the schema was never pushed', async () => {
		env.building = false;
		process.chdir(dir);
		await expect(import('$lib/server/db/client')).rejects.toThrow(/no such table: cameras/);
	});

	it('starts no background service while building', async () => {
		env.building = true;
		const hooks = await import('./hooks.server');
		expect(hooks.handle).toBeTypeOf('function');
		expect(started.names).toEqual([]);
	});

	it('starts every background service once at runtime, ORIGIN check and install settings first', async () => {
		env.building = false;
		origin.restart = false;
		await import('./hooks.server');
		expect(started.names.slice(0, 2)).toEqual(['ensureOriginOrRestart', 'importInstallSettings']);
		expect([...started.names].sort()).toEqual([...ALL].sort());
	});

	it('starts no service when the ORIGIN check ends the process', async () => {
		env.building = false;
		origin.restart = true;
		const exit = vi.spyOn(process, 'exit').mockImplementation(() => {
			throw new Error('process.exit');
		});
		try {
			await expect(import('./hooks.server')).rejects.toThrow('process.exit');
			expect(exit.mock.calls).toEqual([[1]]);
		} finally {
			origin.restart = false;
			exit.mockRestore();
		}
		expect(started.names).toEqual(['ensureOriginOrRestart']);
	});
});
