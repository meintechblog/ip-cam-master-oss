// /setup is public and its actions do not run
// `load` first. Once a user exists, `create` (replaces the user) and `yolo`
// (turns the login off) need a valid session; a LAN client can set Host and
// Origin itself. Real auth, settings and hook on an in-memory database.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import * as schema from '$lib/server/db/schema';

const h = vi.hoisted(() => ({ db: null as unknown }));
vi.mock('$lib/server/db/client', () => ({
	get db() {
		return h.db;
	}
}));
vi.mock('$env/dynamic/private', () => ({ env: { DB_ENCRYPTION_KEY: 'a'.repeat(32) } }));
vi.mock('$app/environment', () => ({ building: true, browser: false, dev: false, version: 'test' }));
vi.mock('$lib/server/services/protect-bridge', () => ({ resetProtectClient: vi.fn() }));
vi.mock('$lib/server/services/scheduler', () => ({ startScheduler: vi.fn() }));
vi.mock('$lib/server/services/update-runner', () => ({ ensureUpdateScriptInstalled: vi.fn(), ensureUpdaterUnitInstalled: vi.fn() }));
vi.mock('$lib/server/services/update-history', () => ({ reconcileRunningEntries: vi.fn() }));
vi.mock('$lib/server/services/update-state-store', () => ({ initUpdateStateStore: vi.fn() }));
vi.mock('$lib/server/services/update-checker', () => ({ startUpdateChecker: vi.fn() }));
vi.mock('$lib/server/services/metrics', () => ({ startMetricsFlusher: vi.fn(), stopMetricsFlusher: vi.fn(), recordMetric: vi.fn() }));
vi.mock('$lib/server/services/stream-health-sampler', () => ({ startStreamHealthSampler: vi.fn(), stopStreamHealthSampler: vi.fn() }));
vi.mock('$lib/server/orchestration/protect-hub/reconcile', () => ({ isReconcilerBusy: () => false }));

import { handle } from '../../hooks.server';
import { createSession, createUser, deleteUser, getUser, isYoloMode, validateSession, verifyPassword } from '$lib/server/services/auth';
import { actions } from './+page.server';

const BOX = 'http://192.168.3.50';
const FORM = { username: 'fremd', password: 'fremd-kennwort', confirmPassword: 'fremd-kennwort' };

/** POST /setup?/<name> through the hook; HTTP status (redirect and error are thrown by SvelteKit) and cookies set. */
async function post(name: 'create' | 'yolo', session?: string) {
	const url = new URL(`${BOX}/setup?/${name}`);
	const request = new Request(url, {
		method: 'POST',
		headers: { host: '192.168.3.50', origin: BOX, 'content-type': 'application/x-www-form-urlencoded' },
		body: new URLSearchParams(FORM)
	});
	const set: string[] = [];
	const event = {
		url,
		request,
		getClientAddress: () => '192.168.3.9',
		cookies: { get: () => session, set: (key: string) => set.push(key), delete: () => {} },
		locals: {}
	};
	let reached = false;
	let status: number | undefined;
	await handle({
		event,
		resolve: async () => {
			reached = true;
			try {
				status = ((await actions[name](event as never)) as { status?: number } | undefined)?.status;
			} catch (e) {
				status = (e as { status?: number }).status;
			}
			return new Response();
		}
	} as never);
	return { reached, status, cookies: set };
}

beforeEach(() => {
	const sqlite = new Database(':memory:');
	sqlite.exec(`
		CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL, password_hash TEXT NOT NULL, created_at TEXT NOT NULL);
		CREATE TABLE settings (id INTEGER PRIMARY KEY AUTOINCREMENT, key TEXT NOT NULL UNIQUE, value TEXT NOT NULL,
			encrypted INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL);
	`);
	h.db = drizzle(sqlite, { schema });
	vi.stubEnv('ORIGIN', BOX);
	vi.stubEnv('ALLOWED_HOSTS', '');
});

describe('setup actions with an existing user', () => {
	it.each([undefined, 'f'.repeat(64)])('create without a valid session (%s) → 403, user unchanged', async (session) => {
		createUser('besitzer', 'besitzer-kennwort');
		const before = getUser();
		expect(await post('create', session)).toEqual({ reached: true, status: 403, cookies: [] });
		expect(getUser()).toEqual(before);
	});

	it.each([undefined, 'f'.repeat(64)])('yolo without a valid session (%s) → 403, login stays on', async (session) => {
		createUser('besitzer', 'besitzer-kennwort');
		expect(await post('yolo', session)).toEqual({ reached: true, status: 403, cookies: [] });
		expect(isYoloMode()).toBe(false);
	});

	it('with a valid session both still work', async () => {
		createUser('besitzer', 'besitzer-kennwort');
		expect((await post('create', createSession('besitzer'))).status).toBe(303);
		expect(verifyPassword(FORM.password, getUser()!.passwordHash)).toBe(true);
		expect((await post('yolo', createSession('fremd'))).status).toBe(303);
		expect(isYoloMode()).toBe(true);
	});

	it('a session of the replaced user is void', async () => {
		createUser('besitzer', 'besitzer-kennwort');
		const alt = createSession('besitzer');
		const anderer = createSession('besitzer');
		expect((await post('create', alt)).status).toBe(303);
		for (const session of [alt, anderer]) {
			expect(validateSession(session)).toBeNull();
			expect((await post('yolo', session)).status).toBe(403);
			expect((await post('create', session)).status).toBe(403);
		}
		expect(isYoloMode()).toBe(false);
	});

	it('new password or removed login ends every session', () => {
		createUser('besitzer', 'besitzer-kennwort');
		const a = createSession('besitzer');
		createUser('besitzer', 'neues-kennwort');
		expect(validateSession(a)).toBeNull();
		const b = createSession('besitzer');
		deleteUser();
		expect(validateSession(b)).toBeNull();
	});

	it('first setup without a user works without a session', async () => {
		expect(await post('create')).toEqual({ reached: true, status: 303, cookies: ['session'] });
		expect(getUser()?.username).toBe('fremd');
	});

	it('first setup can also choose to run without a login', async () => {
		expect((await post('yolo')).status).toBe(303);
		expect(isYoloMode()).toBe(true);
	});
});
