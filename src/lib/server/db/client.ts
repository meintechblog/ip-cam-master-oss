import { building } from '$app/environment';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import * as schema from './schema';
import { applyStartupSchema } from './startup-schema';
import { resolve } from 'node:path';
import { mkdirSync } from 'node:fs';

const DB_PATH = resolve('data/ip-cam-master.db');
if (!building) mkdirSync(resolve('data'), { recursive: true });

export const DB_ABS_PATH = DB_PATH;

// `npm run build` loads this module too (SvelteKit's analyse step). It gets an
// empty in-memory database: install.sh builds before `drizzle-kit push`, and an
// update must not migrate the live database before the new version starts.
export const sqlite = new Database(building ? ':memory:' : DB_PATH);
sqlite.pragma('journal_mode = WAL');
sqlite.pragma('foreign_keys = ON');

export const db = drizzle(sqlite, { schema });

// Auto-create tables that don't exist yet (lightweight migration for new tables)
applyStartupSchema(sqlite, { building });
