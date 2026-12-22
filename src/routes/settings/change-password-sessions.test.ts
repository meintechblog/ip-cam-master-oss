// a new password ends every session; only the
// browser that changed it gets a fresh one. Real auth on an in-memory database.
import { beforeEach, expect, it, vi } from 'vitest';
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
vi.mock('$lib/server/orchestration/protect-hub/catalog', () => ({ loadCatalog: vi.fn() }));
vi.mock('$lib/server/orchestration/protect-hub/bridge-lifecycle', () => ({ getBridgeStatus: vi.fn() }));
vi.mock('$lib/server/orchestration/protect-hub/hub-state', () => ({ getHubState: vi.fn() }));

import { createSession, createUser, validateSession, verifyPassword, getUser } from '$lib/server/services/auth';
import { actions } from './+page.server';

beforeEach(() => {
	const sqlite = new Database(':memory:');
	sqlite.exec(`
		CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL, password_hash TEXT NOT NULL, created_at TEXT NOT NULL);
		CREATE TABLE settings (id INTEGER PRIMARY KEY AUTOINCREMENT, key TEXT NOT NULL UNIQUE, value TEXT NOT NULL,
			encrypted INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL);
	`);
	h.db = drizzle(sqlite, { schema });
});

it('changePassword ends other sessions and logs the acting browser in again', async () => {
	createUser('besitzer', 'altes-kennwort');
	const eigene = createSession('besitzer');
	const fremde = createSession('besitzer');
	const gesetzt: string[] = [];
	const body = new URLSearchParams({ currentPassword: 'altes-kennwort', newPassword: 'neues-kennwort' });
	const result = await actions.changePassword({
		request: new Request('http://box/settings?/changePassword', { method: 'POST', body }),
		cookies: { set: (name: string, value: string) => gesetzt.push(`${name}=${value}`) }
	} as never);
	expect(result).toMatchObject({ authSuccess: expect.any(String) });
	expect(verifyPassword('neues-kennwort', getUser()!.passwordHash)).toBe(true);
	expect(validateSession(eigene)).toBeNull();
	expect(validateSession(fremde)).toBeNull();
	expect(gesetzt).toHaveLength(1);
	const [name, neu] = gesetzt[0].split('=');
	expect(name).toBe('session');
	expect(validateSession(neu)?.username).toBe('besitzer');
});
