// @vitest-environment node
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { chmodSync, mkdtempSync, mkdirSync, readdirSync, rmSync, writeFileSync, existsSync, statSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';

// lets a test make the n-th fsync fail (the real one runs otherwise)
const fsm = vi.hoisted(() => ({ calls: 0, failOn: 0, code: 'EIO' }));
vi.mock('node:fs', async (importOriginal) => {
	const actual = await importOriginal<typeof import('node:fs')>();
	return {
		...actual,
		fsyncSync: (fd: number) => {
			fsm.calls++;
			if (fsm.failOn === fsm.calls) throw Object.assign(new Error(fsm.code), { code: fsm.code });
			return actual.fsyncSync(fd);
		}
	};
});

// The real db client needs a pre-created schema on disk; use an in-memory DB instead.
vi.mock('$lib/server/db/client', async () => {
	const { default: Database } = await import('better-sqlite3');
	const sqlite = new Database(':memory:');
	sqlite.exec(
		"CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT, encrypted INTEGER NOT NULL DEFAULT 0); INSERT INTO settings (key, value) VALUES ('probe', 'backup-roundtrip');"
	);
	return { sqlite, db: {}, DB_ABS_PATH: ':memory:' };
});

import { sqlite as liveMock } from '$lib/server/db/client';
import {
	formatBackupTimestamp,
	validateAndRestore,
	unbindMovedSecrets,
	replaceLiveDatabase,
	backupBeforeRestore,
	createBackup,
	dropStreamLinks,
	REQUIRED_TABLES,
	MAX_BACKUP_BYTES
} from './backup';

describe('backup service', () => {
	let scratch: string;

	beforeEach(() => {
		scratch = mkdtempSync(join(tmpdir(), 'ipcam-backup-test-'));
	});

	afterEach(() => {
		try {
			rmSync(scratch, { recursive: true, force: true });
		} catch {
			/* ignore */
		}
	});

	describe('formatBackupTimestamp', () => {
		it('formats a typical date into YYYYMMDD-HHMM in local time', () => {
			const d = new Date(2026, 3, 10, 14, 32, 5); // April 10, 2026 14:32:05 local
			expect(formatBackupTimestamp(d)).toBe('20260410-1432');
		});

		it('zero-pads single-digit month/day/hour/minute', () => {
			const d = new Date(2026, 0, 5, 9, 7, 0); // Jan 5, 2026 09:07 local
			expect(formatBackupTimestamp(d)).toBe('20260105-0907');
		});

		it('zero-pads midnight', () => {
			const d = new Date(2026, 11, 31, 0, 0, 0); // Dec 31, 2026 00:00
			expect(formatBackupTimestamp(d)).toBe('20261231-0000');
		});
	});

	describe('REQUIRED_TABLES', () => {
		it('contains the core schema tables', () => {
			for (const t of ['settings', 'containers', 'cameras', 'credentials', 'users', 'events']) {
				expect(REQUIRED_TABLES).toContain(t);
			}
		});
	});

	describe('MAX_BACKUP_BYTES', () => {
		it('is 100 MB', () => {
			expect(MAX_BACKUP_BYTES).toBe(100 * 1024 * 1024);
		});
	});

	function makeValidBackupDb(path: string) {
		const db = new Database(path);
		db.exec(`
			CREATE TABLE settings (id INTEGER PRIMARY KEY, key TEXT, value TEXT);
			CREATE TABLE containers (id INTEGER PRIMARY KEY, vmid INTEGER);
			CREATE TABLE cameras (id INTEGER PRIMARY KEY, name TEXT);
			CREATE TABLE credentials (id INTEGER PRIMARY KEY, name TEXT);
			CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT);
			CREATE TABLE events (id INTEGER PRIMARY KEY, message TEXT);
		`);
		db.close();
	}

	describe('validateAndRestore', () => {
		it('rejects a file whose name does not end in .db', () => {
			const p = join(scratch, 'upload.bin');
			writeFileSync(p, Buffer.alloc(16));
			const res = validateAndRestore({ uploadedPath: p, originalFilename: 'upload.bin' });
			expect(res.ok).toBe(false);
			if (!res.ok) expect(res.error).toBe('invalid_filename');
		});

		it('rejects a file larger than MAX_BACKUP_BYTES', () => {
			const p = join(scratch, 'big.db');
			// Write a sparse-ish file by truncating past MAX_BACKUP_BYTES.
			const fs = require('node:fs') as typeof import('node:fs');
			const fd = fs.openSync(p, 'w');
			try {
				fs.ftruncateSync(fd, MAX_BACKUP_BYTES + 1);
			} finally {
				fs.closeSync(fd);
			}
			expect(statSync(p).size).toBeGreaterThan(MAX_BACKUP_BYTES);
			const res = validateAndRestore({ uploadedPath: p, originalFilename: 'big.db' });
			expect(res.ok).toBe(false);
			if (!res.ok) expect(res.error).toBe('file_too_large');
		});

		it('rejects a corrupt file with integrity_check_failed', () => {
			const p = join(scratch, 'corrupt.db');
			writeFileSync(p, Buffer.alloc(4096, 0xab));
			const res = validateAndRestore({ uploadedPath: p, originalFilename: 'corrupt.db' });
			expect(res.ok).toBe(false);
			if (!res.ok) expect(res.error).toBe('integrity_check_failed');
		});

		it('rejects a valid SQLite file missing REQUIRED_TABLES', () => {
			const p = join(scratch, 'wrong-schema.db');
			const db = new Database(p);
			db.exec(`CREATE TABLE unrelated (id INTEGER PRIMARY KEY, name TEXT);`);
			db.close();
			const res = validateAndRestore({ uploadedPath: p, originalFilename: 'wrong-schema.db' });
			expect(res.ok).toBe(false);
			if (!res.ok) expect(res.error).toBe('missing_required_table');
		});

		// a restored file must not bring code-like schema objects along.
		it.each([
			['trigger that refills cleared secrets', `CREATE TRIGGER refill AFTER UPDATE ON settings BEGIN UPDATE settings SET value = 'x' WHERE id = NEW.id; END;`, 'trigger refill'],
			['view named like a table', `ALTER TABLE settings RENAME TO settings_real; CREATE VIEW settings AS SELECT * FROM settings_real;`, 'table settings_real'],
			['view', `CREATE VIEW v AS SELECT 1;`, 'view v'],
			['unknown table', `CREATE TABLE extra (id INTEGER);`, 'table extra'],
			['index on an unknown table', `CREATE TABLE extra2 (id INTEGER); CREATE INDEX ix ON extra2(id);`, 'table extra2']
		])('rejects a file with a %s', (_n, ddl, detail) => {
			const p = join(scratch, 'schema.db');
			makeValidBackupDb(p);
			const db = new Database(p);
			db.exec(ddl);
			db.close();
			const res = validateAndRestore({ uploadedPath: p, originalFilename: 'schema.db' });
			expect(res.ok).toBe(false);
			if (!res.ok) {
				expect(['unexpected_schema_object', 'missing_required_table']).toContain(res.error);
				if (res.error === 'unexpected_schema_object') expect(res.detail).toBe(detail);
			}
		});

		it('rejects a view named settings even when the table check is fooled (only the view exists)', () => {
			const p = join(scratch, 'view-settings.db');
			makeValidBackupDb(p);
			const db = new Database(p);
			db.exec(`DROP TABLE settings; CREATE TABLE cfg (id INTEGER PRIMARY KEY, key TEXT, value TEXT); CREATE VIEW settings AS SELECT * FROM cfg;`);
			db.close();
			const res = validateAndRestore({ uploadedPath: p, originalFilename: 'view-settings.db' });
			expect(res.ok).toBe(false);
		});

		it('accepts indexes on known tables', () => {
			const p = join(scratch, 'idx.db');
			makeValidBackupDb(p);
			const db = new Database(p);
			db.exec(`CREATE UNIQUE INDEX settings_key ON settings(key); CREATE TABLE IF NOT EXISTS seq (id INTEGER PRIMARY KEY AUTOINCREMENT);`);
			db.exec(`DROP TABLE seq;`);
			db.close();
			const res = validateAndRestore({ uploadedPath: p, originalFilename: 'idx.db' });
			expect(res.ok).toBe(true);
		});

		it('accepts a valid DB containing all REQUIRED_TABLES and returns a stagedPath', () => {
			const p = join(scratch, 'good.db');
			makeValidBackupDb(p);
			const res = validateAndRestore({ uploadedPath: p, originalFilename: 'good.db' });
			expect(res.ok).toBe(true);
			if (res.ok) {
				expect(typeof res.stagedPath).toBe('string');
				expect(res.stagedPath.endsWith('.restore-pending')).toBe(true);
			}
		});

		it('does NOT rename or overwrite anything on success (caller owns the final rename)', () => {
			const p = join(scratch, 'good.db');
			makeValidBackupDb(p);
			const res = validateAndRestore({ uploadedPath: p, originalFilename: 'good.db' });
			expect(res.ok).toBe(true);
			// The staged path should not exist yet — the service only returns the path it would use.
			if (res.ok) {
				expect(existsSync(res.stagedPath)).toBe(false);
			}
		});

		// a settings secret copied elsewhere would come back in clear text via the camera reveal.
		describe('misplaced settings secrets', () => {
			const iv = 'ab12'.repeat(8);
			const cipher = `${iv}:${'0'.repeat(32)}:deadbeef`;
			const prepare = (name: string, sql: string, ...args: string[]) => {
				const p = join(scratch, name);
				makeValidBackupDb(p);
				const db = new Database(p);
				db.exec(`ALTER TABLE cameras ADD COLUMN password TEXT; ALTER TABLE credentials ADD COLUMN password TEXT;`);
				db.prepare(`INSERT INTO settings (key, value) VALUES ('proxmox_token_secret', ?)`).run(cipher);
				if (sql.startsWith('ALTER')) db.exec(sql);
				else db.prepare(sql).run(...args);
				db.close();
				return validateAndRestore({ uploadedPath: p, originalFilename: 'x.db' });
			};
			beforeEach(async () => {
				const { sqlite } = await import('$lib/server/db/client');
				sqlite.prepare(`INSERT INTO settings (key, value, encrypted) VALUES ('proxmox_token_secret', ?, 1)`).run(cipher);
			});
			afterEach(async () => {
				const { sqlite } = await import('$lib/server/db/client');
				sqlite.exec(`DELETE FROM settings WHERE key = 'proxmox_token_secret'`);
			});

			it.each([
				['camera password', `INSERT INTO cameras (password) VALUES (?)`, cipher, 'cameras.password'],
				['upper case hex', `INSERT INTO cameras (password) VALUES (?)`, cipher.toUpperCase(), 'cameras.password'],
				['credential template', `INSERT INTO credentials (password) VALUES (?)`, cipher, 'credentials.password'],
				['other setting', `INSERT INTO settings (key, value) VALUES ('mqtt_host', ?)`, cipher, 'settings.value'],
				['setting without a key', `INSERT INTO settings (key, value) VALUES (NULL, ?)`, cipher, 'settings.value'],
				['trailing text', `INSERT INTO cameras (password) VALUES (?)`, `${cipher}zz`, 'cameras.password']
			])('refuses a copy as %s', (_n, sql, value, detail) => {
				expect(prepare('copy.db', sql, value)).toEqual({ ok: false, error: 'misplaced_secret', detail });
			});

			it('refuses a generated column that assembles the copy', () => {
				const res = prepare('gen.db', `ALTER TABLE settings ADD COLUMN description TEXT GENERATED ALWAYS AS ('${iv.slice(0, 9)}' || '${iv.slice(9)}') VIRTUAL`);
				expect(res).toEqual({ ok: false, error: 'misplaced_secret', detail: 'settings.description' });
			});

			// The file's own secrets count too (other box, older state, fresh install with nothing stored).
			it('refuses a copy of a secret that only the file knows', async () => {
				const { sqlite } = await import('$lib/server/db/client');
				sqlite.exec(`DELETE FROM settings WHERE key = 'proxmox_token_secret'`);
				expect(prepare('foreign.db', `INSERT INTO cameras (password) VALUES (?)`, cipher)).toEqual({
					ok: false,
					error: 'misplaced_secret',
					detail: 'cameras.password'
				});
				expect(prepare('foreign-own.db', `INSERT INTO cameras (password) VALUES (?)`, 'klartext').ok).toBe(true);
			});

			it('stays quick however many ciphertexts the file lists, and still finds the copy', () => {
				const p = join(scratch, 'many.db');
				makeValidBackupDb(p);
				const db = new Database(p);
				db.exec(`ALTER TABLE cameras ADD COLUMN password TEXT`);
				const insert = db.prepare(`INSERT INTO settings (key, value) VALUES (?, ?)`);
				const row = (i: number) => `${i.toString(16).padStart(32, '0')}:${'0'.repeat(32)}:ab`;
				db.transaction(() => { for (let i = 1; i <= 20_000; i++) insert.run(`k${i}`, row(i)); })();
				db.prepare(`INSERT INTO cameras (password) VALUES (?)`).run(row(19_999));
				db.close();
				const start = performance.now();
				expect(validateAndRestore({ uploadedPath: p, originalFilename: 'x.db' })).toEqual({
					ok: false, error: 'misplaced_secret', detail: expect.any(String)
				});
				expect(performance.now() - start).toBeLessThan(3000);
			});

			it('finds a copy inside a longer run of hex digits', () => {
				expect(prepare('run.db', `INSERT INTO cameras (password) VALUES (?)`, `cd${cipher}`)).toEqual({
					ok: false, error: 'misplaced_secret', detail: 'cameras.password'
				});
			});

			it('accepts the secret in its own place and unrelated ciphertexts', () => {
				expect(prepare('own.db', `INSERT INTO cameras (password) VALUES (?)`, `${'cd34'.repeat(8)}:${'0'.repeat(32)}:beef`).ok).toBe(true);
			});
		});

		// only table names were checked; a hollowed-out update_runs made every later start fail
		describe('startup schema on an isolated copy', () => {
			beforeEach(async () => {
				const { sqlite } = await import('$lib/server/db/client');
				sqlite.exec('CREATE TABLE update_runs (id INTEGER)'); // the live database knows it
			});
			afterEach(async () => {
				const { sqlite } = await import('$lib/server/db/client');
				sqlite.exec('DROP TABLE update_runs');
			});

			it('refuses a backup whose update_runs lacks the columns the startup indexes need', () => {
				const p = join(scratch, 'hollow.db');
				makeValidBackupDb(p);
				const db = new Database(p);
				db.exec('CREATE TABLE update_runs (id INTEGER);');
				db.close();
				const before = readFileSync(p);
				const res = validateAndRestore({ uploadedPath: p, originalFilename: 'hollow.db' });
				expect(res).toMatchObject({ ok: false, error: 'schema_incompatible' });
				expect(readFileSync(p).equals(before)).toBe(true); // the upload itself is never migrated
				expect(readdirSync(scratch)).toEqual(['hollow.db']); // no copy left behind
			});

			it('accepts a backup whose startup schema applies (indexes find their columns)', () => {
				const p = join(scratch, 'old.db');
				makeValidBackupDb(p);
				const db = new Database(p);
				db.exec('CREATE TABLE update_runs (id INTEGER PRIMARY KEY, started_at TEXT NOT NULL);');
				db.close();
				expect(validateAndRestore({ uploadedPath: p, originalFilename: 'old.db' }).ok).toBe(true);
				expect(readdirSync(scratch)).toEqual(['old.db']);
			});
		});

		it('accepts mixed-case .DB extensions', () => {
			const p = join(scratch, 'good.DB');
			makeValidBackupDb(p);
			const res = validateAndRestore({ uploadedPath: p, originalFilename: 'good.DB' });
			expect(res.ok).toBe(true);
		});
	});

	describe('dropStreamLinks', () => {
		const ALIAS = 'AliasMarker';
		it('no stream link is left in the bytes of the copy, current or from an earlier discovery; the rest stays', () => {
			const p = join(scratch, 'copy.db');
			const d = new Database(p);
			d.pragma('journal_mode = WAL'); // as the live database the copy comes from
			d.exec(
				"CREATE TABLE protect_stream_catalog (id INTEGER PRIMARY KEY AUTOINCREMENT, quality TEXT NOT NULL, rtsp_url TEXT); CREATE TABLE settings (key TEXT, value TEXT); INSERT INTO settings VALUES ('probe', 'bleibt')"
			);
			const ins = d.prepare('INSERT INTO protect_stream_catalog (quality, rtsp_url) VALUES (?, ?)');
			for (let n = 200; n >= 50; n -= 75) {
				d.exec('DELETE FROM protect_stream_catalog'); // discover(): delete, then insert (fewer each time: free pages)
				for (let i = 0; i < n; i++) ins.run('High', `rtsps://192.0.2.1:7441/${ALIAS}${n}x${i}`);
			}
			d.close();
			expect(readFileSync(p).includes(`${ALIAS}200x`)).toBe(true); // the old links are there, though no row holds them

			dropStreamLinks(p);

			expect(readFileSync(p).includes(ALIAS)).toBe(false);
			expect(readdirSync(scratch)).toEqual(['copy.db']); // no -wal, -shm or -journal beside it
			const back = new Database(p, { readonly: true });
			expect(back.prepare('SELECT COUNT(*) AS n, COUNT(rtsp_url) AS links FROM protect_stream_catalog').get()).toEqual({ n: 50, links: 0 });
			expect(back.prepare('SELECT value FROM settings').get()).toEqual({ value: 'bleibt' });
			expect(back.pragma('integrity_check', { simple: true })).toBe('ok');
			back.close();
		});

		// texts stored before may still carry a whole link
		it('old event and error texts lose their links in the copy, other texts stay', () => {
			const p = join(scratch, 'copy.db');
			const d = new Database(p);
			d.exec(`CREATE TABLE events (id INTEGER PRIMARY KEY, message TEXT NOT NULL);
				CREATE TABLE protect_hub_reconcile_runs (id INTEGER PRIMARY KEY, error TEXT);
				CREATE TABLE stream_health (id INTEGER PRIMARY KEY, error_reason TEXT);
				CREATE TABLE update_runs (id INTEGER PRIMARY KEY, error_message TEXT);
				INSERT INTO events VALUES (1, 'Fehler bei rtsps://192.0.2.1:7441/${ALIAS}a weiter'), (2, 'nichts drin'), (3, 'kodiert rtsp%3a%2f%2fuser:pw@192.0.2.1/${ALIAS}b');
				INSERT INTO protect_hub_reconcile_runs VALUES (1, 'bridge: rtspx://192.0.2.1:7441/${ALIAS}c'), (2, NULL);
				INSERT INTO stream_health VALUES (1, 'json "rtsp:\\/\\/192.0.2.1\\/${ALIAS}d"');
				INSERT INTO update_runs VALUES (1, 'rtsp://192.0.2.1/${ALIAS}e');`);
			d.close();

			dropStreamLinks(p);

			expect(readFileSync(p).includes(ALIAS)).toBe(false);
			const back = new Database(p, { readonly: true });
			expect(back.prepare('SELECT message FROM events ORDER BY id').pluck().all()).toEqual(['Fehler bei rtsps://*** weiter', 'nichts drin', 'kodiert rtsp%3a%2f%2f***']);
			expect(back.prepare('SELECT error FROM protect_hub_reconcile_runs ORDER BY id').pluck().all()).toEqual(['bridge: rtspx://***', null]);
			back.close();
		});

		// VACUUM needs room for a second copy of the file
		describe('VACUUM without room (SQLITE_FULL)', () => {
			const full = () => {
				const real = Database.prototype.exec;
				return vi.spyOn(Database.prototype, 'exec').mockImplementation(function (this: Database.Database, sql: string) {
					if (sql === 'VACUUM') throw Object.assign(new Error('database or disk is full'), { code: 'SQLITE_FULL' });
					return real.call(this, sql);
				});
			};
			function catalogCopy(name = 'copy.db'): string {
				const p = join(scratch, name);
				const d = new Database(p);
				d.exec('CREATE TABLE protect_stream_catalog (id INTEGER PRIMARY KEY, rtsp_url TEXT)');
				// several rows: a single one is rewritten in place even without secure_delete
				const ins = d.prepare('INSERT INTO protect_stream_catalog (rtsp_url) VALUES (?)');
				for (let i = 0; i < 5; i++) ins.run(`rtsps://192.0.2.1:7441/${ALIAS}${i}`);
				d.close();
				return p;
			}

			it('a copy that stays on this disk is kept, cleaned rows without the old bytes (secure_delete)', () => {
				const p = catalogCopy();
				const spy = full();
				try {
					expect(dropStreamLinks(p, 'local')).toBe('rows');
				} finally {
					spy.mockRestore();
				}
				expect(readFileSync(p).includes(ALIAS)).toBe(false);
				const back = new Database(p, { readonly: true });
				expect(back.pragma('integrity_check', { simple: true })).toBe('ok');
				expect(back.prepare('SELECT COUNT(rtsp_url) FROM protect_stream_catalog').pluck().get()).toBe(0);
				back.close();
			});

			// the UPDATEs themselves may hit the full disk
			it('an UPDATE without room: a local copy stays intact and is kept, the download fails', () => {
				const real = Database.prototype.exec;
				const spy = vi.spyOn(Database.prototype, 'exec').mockImplementation(function (this: Database.Database, sql: string) {
					if (sql.startsWith('UPDATE')) throw Object.assign(new Error('database or disk is full'), { code: 'SQLITE_FULL' });
					return real.call(this, sql);
				});
				try {
					expect(dropStreamLinks(catalogCopy(), 'local')).toBe('none');
					expect(() => dropStreamLinks(catalogCopy('download.db'))).toThrow(/full/);
				} finally {
					spy.mockRestore();
				}
			});

			it('the cleaning writes no journal file (needs no room besides VACUUM)', () => {
				const p = catalogCopy();
				const seen: string[] = [];
				const real = Database.prototype.exec;
				const spy = vi.spyOn(Database.prototype, 'exec').mockImplementation(function (this: Database.Database, sql: string) {
					if (!sql.startsWith('UPDATE')) return real.call(this, sql);
					// inside an open transaction a rollback journal on disk would still be there
					real.call(this, 'BEGIN');
					real.call(this, sql);
					seen.push(...readdirSync(scratch));
					return real.call(this, 'COMMIT');
				});
				try {
					expect(dropStreamLinks(p, 'local')).toBe('full');
				} finally {
					spy.mockRestore();
				}
				expect(seen.length).toBeGreaterThan(0);
				expect(seen.filter((n) => n !== 'copy.db')).toEqual([]);
			});

			it('a copy for the download fails', () => {
				const p = catalogCopy();
				const spy = full();
				try {
					expect(() => dropStreamLinks(p)).toThrow(/full/);
				} finally {
					spy.mockRestore();
				}
			});

			it('any other error fails a local copy as well', () => {
				const p = catalogCopy();
				const real = Database.prototype.exec;
				const spy = vi.spyOn(Database.prototype, 'exec').mockImplementation(function (this: Database.Database, sql: string) {
					if (sql === 'VACUUM') throw Object.assign(new Error('disk I/O error'), { code: 'SQLITE_IOERR' });
					return real.call(this, sql);
				});
				try {
					expect(() => dropStreamLinks(p, 'local')).toThrow(/I\/O/);
				} finally {
					spy.mockRestore();
				}
			});

			it('createBackup for an update keeps the copy, the download version leaves no file', async () => {
				const spy = full();
				try {
					const kept = await createBackup(join(scratch, 'u'), 'local');
					expect(existsSync(kept.absPath)).toBe(true);
					expect(kept.cleaned).toBe('rows');
					await expect(createBackup(join(scratch, 'd'))).rejects.toThrow(/full/);
					expect(readdirSync(join(scratch, 'd'))).toEqual([]);
				} finally {
					spy.mockRestore();
				}
			});
		});

		it('a copy without the catalog table stays usable', async () => {
			const { absPath } = await createBackup(scratch);
			dropStreamLinks(absPath);
			const back = new Database(absPath, { readonly: true });
			expect(back.prepare("SELECT value FROM settings WHERE key = 'probe'").get()).toEqual({ value: 'backup-roundtrip' });
			back.close();
		});
	});

	describe('createBackup', () => {
		it('creates a file named ip-cam-master-YYYYMMDD-HHMM.db in the destination dir', async () => {
			const { filename, absPath } = await createBackup(scratch);
			expect(filename).toMatch(/^ip-cam-master-\d{8}-\d{4}\.db$/);
			expect(absPath.endsWith(filename)).toBe(true);
			expect(existsSync(absPath)).toBe(true);
			expect(statSync(absPath).size).toBeGreaterThan(0);
		});

		it('produces a file that passes PRAGMA integrity_check', async () => {
			const { absPath } = await createBackup(scratch);
			const db = new Database(absPath, { readonly: true, fileMustExist: true });
			try {
				const result = db.pragma('integrity_check', { simple: true });
				expect(result).toBe('ok');
			} finally {
				db.close();
			}
		});

		it('copies the live data into the backup file', async () => {
			const { absPath } = await createBackup(scratch);
			const db = new Database(absPath, { readonly: true, fileMustExist: true });
			try {
				const row = db.prepare("SELECT value FROM settings WHERE key = 'probe'").get() as
					| { value: string }
					| undefined;
				expect(row?.value).toBe('backup-roundtrip');
			} finally {
				db.close();
			}
		});

		// update backups stay on disk
		it('directory 0700 and file 0600 from the start, also where the directory was open before', async () => {
			const dir = join(scratch, 'backups');
			mkdirSync(dir);
			chmodSync(dir, 0o755);
			const real = liveMock.backup.bind(liveMock);
			const during: number[] = [];
			const spy = vi.spyOn(liveMock, 'backup').mockImplementation((async (p: string) => {
				during.push(statSync(dir).mode & 0o777, statSync(p).mode & 0o777);
				return real(p);
			}) as never);
			try {
				const { absPath } = await createBackup(dir);
				expect(during).toEqual([0o700, 0o600]);
				expect(statSync(absPath).mode & 0o777).toBe(0o600);
				expect(statSync(dir).mode & 0o777).toBe(0o700);
				expect(readdirSync(dir)).toHaveLength(1);
			} finally {
				spy.mockRestore();
			}
		});

		it('the copy holds no stream link, the live database keeps it', async () => {
			liveMock.exec("CREATE TABLE protect_stream_catalog (quality TEXT, rtsp_url TEXT); INSERT INTO protect_stream_catalog VALUES ('High', 'rtsps://192.0.2.1:7441/AliasMarker')");
			try {
				const { absPath } = await createBackup(scratch);
				expect(readFileSync(absPath).includes('AliasMarker')).toBe(false);
				expect(liveMock.prepare('SELECT rtsp_url AS u FROM protect_stream_catalog').get()).toEqual({ u: 'rtsps://192.0.2.1:7441/AliasMarker' });
			} finally {
				liveMock.exec('DROP TABLE protect_stream_catalog');
			}
		});

		it('a second backup in the same minute does not replace the first', async () => {
			vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 11, 14, 5, 30, 10) });
			try {
				const first = await createBackup(scratch);
				const second = await createBackup(scratch);
				expect(first.filename).toBe('ip-cam-master-20261214-0530.db');
				expect(second.filename).toBe('ip-cam-master-20261214-0530-2.db');
				expect(readdirSync(scratch).sort()).toEqual([second.filename, first.filename].sort());
			} finally {
				vi.useRealTimers();
			}
		});

		it('a failing copy or cleaning throws and leaves no file', async () => {
			const spy = vi.spyOn(liveMock, 'backup').mockRejectedValueOnce(new Error('disk full') as never);
			await expect(createBackup(scratch)).rejects.toThrow('disk full');
			expect(readdirSync(scratch)).toEqual([]);
			// the copy is no database: dropStreamLinks fails
			spy.mockImplementationOnce((async (p: string) => writeFileSync(p, 'x'.repeat(4096))) as never);
			await expect(createBackup(scratch)).rejects.toThrow(/not a database/);
			expect(readdirSync(scratch)).toEqual([]);
			spy.mockRestore();
		});
	});
});

describe('unbindMovedSecrets', () => {
	const BOUND = { proxmox_host: ['proxmox_token_secret'], unifi_host: ['unifi_password', 'udm_ssh_password'] };
	let scratch: string;
	beforeEach(() => {
		scratch = mkdtempSync(join(tmpdir(), 'ipcam-unbind-test-'));
	});
	afterEach(() => rmSync(scratch, { recursive: true, force: true }));

	function backup(rows: Array<[string, string, number]>): string {
		const p = join(scratch, 'upload.db');
		const d = new Database(p);
		d.exec('CREATE TABLE settings (id INTEGER PRIMARY KEY AUTOINCREMENT, key TEXT NOT NULL UNIQUE, value TEXT NOT NULL, encrypted INTEGER NOT NULL DEFAULT 0)');
		const ins = d.prepare('INSERT INTO settings (key, value, encrypted) VALUES (?, ?, ?)');
		for (const r of rows) ins.run(...r);
		d.close();
		return p;
	}
	function values(p: string): Record<string, string> {
		const d = new Database(p, { readonly: true });
		const out = Object.fromEntries((d.prepare('SELECT key, value FROM settings').all() as Array<{ key: string; value: string }>).map((r) => [r.key, r.value]));
		d.close();
		return out;
	}

	// what is stored here right now (the live database); a bound
	// secret of the file stays only as this very ciphertext
	const LIVE: Array<[string, string]> = [
		['proxmox_token_secret', 'enc-token'], ['unifi_password', 'enc-pw'], ['udm_ssh_password', 'enc-root'], ['proxmox_ssh_password', 'enc-pve']
	];
	beforeEach(() => {
		const ins = liveMock.prepare('INSERT INTO settings (key, value, encrypted) VALUES (?, ?, 1)');
		for (const [k, v] of LIVE) ins.run(k, v);
	});
	afterEach(() => {
		const del = liveMock.prepare('DELETE FROM settings WHERE key = ?');
		for (const [k] of LIVE) del.run(k);
	});

	describe('only the ciphertext stored here survives', () => {
		const HOSTS = { proxmox_host: '192.0.2.16', unifi_host: '192.0.2.1' };
		const PIN = '192.0.2.1 SHA256:echt';
		const PINS = { udm_ssh_host_key: { current: PIN, secret: 'udm_ssh_password' } };

		it('an older ciphertext under today\'s host and pin goes; the current one stays', () => {
			const p = backup([
				['proxmox_host', '192.0.2.16', 0], ['proxmox_token_secret', 'enc-token-alt', 1],
				['unifi_host', '192.0.2.1', 0], ['unifi_password', 'enc-pw', 1], ['udm_ssh_password', 'enc-root-alt', 1], ['udm_ssh_host_key', PIN, 0]
			]);
			expect(unbindMovedSecrets(p, HOSTS, BOUND, PINS).sort()).toEqual(['proxmox_token_secret', 'udm_ssh_password']);
			expect(values(p)).toMatchObject({ proxmox_token_secret: '', udm_ssh_password: '', unifi_password: 'enc-pw', udm_ssh_host_key: PIN });
		});

		it('a secret that is not stored here at all goes too (nothing to match)', () => {
			liveMock.prepare("DELETE FROM settings WHERE key = 'unifi_password'").run();
			const p = backup([['unifi_host', '192.0.2.1', 0], ['unifi_password', 'enc-pw', 1]]);
			expect(unbindMovedSecrets(p, HOSTS, BOUND, {})).toEqual(['unifi_password']);
		});
	});

	it('refuses a file with a trigger and writes nothing (the trigger never runs)', () => {
		const p = backup([['unifi_host', '203.0.113.66', 0], ['unifi_password', 'enc-pw', 1]]);
		const d = new Database(p);
		d.exec(`CREATE TABLE log (v TEXT); CREATE TRIGGER refill AFTER UPDATE ON settings BEGIN INSERT INTO log VALUES ('fired'); UPDATE settings SET value = 'enc-pw' WHERE key = 'unifi_password'; END;`);
		d.close();
		expect(() => unbindMovedSecrets(p, { unifi_host: '192.0.2.1' }, BOUND)).toThrow(/unerwartetes Schema-Objekt/);
		expect(values(p).unifi_password).toBe('enc-pw');
		const r = new Database(p, { readonly: true });
		expect((r.prepare('SELECT count(*) AS n FROM log').get() as { n: number }).n).toBe(0);
		r.close();
	});

	// a conflict clause of the file must not turn the clearing into a silent no-op
	it('a prepared settings table that ignores the clearing (UNIQUE … ON CONFLICT IGNORE) fails, nothing changes', () => {
		const p = join(scratch, 'guard.db');
		const d = new Database(p);
		d.exec(`CREATE TABLE settings (id INTEGER PRIMARY KEY AUTOINCREMENT, key TEXT NOT NULL UNIQUE, value TEXT NOT NULL, encrypted INTEGER NOT NULL DEFAULT 0,
			guard INTEGER AS (CASE WHEN key = 'n35_guard' OR (key = 'udm_ssh_password' AND value = '') THEN 1 END),
			UNIQUE (guard) ON CONFLICT IGNORE)`);
		const ins = d.prepare('INSERT INTO settings (key, value, encrypted) VALUES (?, ?, ?)');
		for (const r of [['n35_guard', 'x', 0], ['unifi_host', '203.0.113.66', 0], ['udm_ssh_password', 'enc-root', 1]] as const) ins.run(...r);
		d.close();
		expect(() => unbindMovedSecrets(p, { unifi_host: '192.0.2.1' }, BOUND)).toThrow();
		expect(values(p).udm_ssh_password).toBe('enc-root'); // file untouched, the restore stops (io_error)
	});

	it('a host changed in the file drops its bound secrets in the file; an unchanged host keeps them', () => {
		const p = backup([
			['proxmox_host', ' 192.0.2.16 ', 0], ['proxmox_token_secret', 'enc-token', 1],
			['unifi_host', '203.0.113.66', 0], ['unifi_password', 'enc-pw', 1], ['udm_ssh_password', 'enc-root', 1]
		]);
		const cleared = unbindMovedSecrets(p, { proxmox_host: '192.0.2.16', unifi_host: '192.0.2.1' }, BOUND);
		expect(cleared).toEqual(['unifi_password', 'udm_ssh_password']);
		expect(values(p)).toMatchObject({ proxmox_token_secret: 'enc-token', unifi_password: '', udm_ssh_password: '' });
	});

	it('a duplicated host key (file without UNIQUE index) counts as changed, every secret row is cleared', () => {
		const p = join(scratch, 'dup.db');
		const d = new Database(p);
		d.exec('CREATE TABLE settings (id INTEGER PRIMARY KEY AUTOINCREMENT, key TEXT NOT NULL, value TEXT NOT NULL, encrypted INTEGER NOT NULL DEFAULT 0)');
		const ins = d.prepare('INSERT INTO settings (key, value, encrypted) VALUES (?, ?, ?)');
		for (const r of [['proxmox_host', '192.0.2.16', 0], ['proxmox_host', '203.0.113.66', 0], ['proxmox_token_secret', 'enc-1', 1], ['proxmox_token_secret', 'enc-2', 1], ['unifi_host', '192.0.2.1', 0]] as const) ins.run(...r);
		d.close();
		expect(unbindMovedSecrets(p, { proxmox_host: '192.0.2.16', unifi_host: '192.0.2.1' }, BOUND)).toEqual(['proxmox_token_secret']);
		const r = new Database(p, { readonly: true });
		expect(r.prepare("SELECT value FROM settings WHERE key = 'proxmox_token_secret'").all()).toEqual([{ value: '' }, { value: '' }]);
		r.close();
	});

	it('an encrypted or missing host row counts as changed', () => {
		const p = backup([['proxmox_host', '192.0.2.16', 1], ['proxmox_token_secret', 'enc-token', 1], ['unifi_password', 'enc-pw', 1]]);
		expect(unbindMovedSecrets(p, { proxmox_host: '192.0.2.16', unifi_host: '192.0.2.1' }, BOUND)).toEqual(['proxmox_token_secret', 'unifi_password']);
		expect(values(p)).toMatchObject({ proxmox_token_secret: '', unifi_password: '' });
	});

	// without its pin (or with another one) the next login would send the
	// stored password to whoever answers; same rule as removing a pin in the app.
	describe('host key pins', () => {
		const HOSTS = { proxmox_host: '192.0.2.16', unifi_host: '192.0.2.1' };
		const PIN = '192.0.2.1 SHA256:echt';
		const PINS = { udm_ssh_host_key: { current: PIN, secret: 'udm_ssh_password' }, proxmox_ssh_host_key: { current: null, secret: 'proxmox_ssh_password' } };
		const base: Array<[string, string, number]> = [
			['proxmox_host', '192.0.2.16', 0], ['proxmox_ssh_password', 'enc-pve', 1], ['proxmox_token_secret', 'enc-token', 1],
			['unifi_host', '192.0.2.1', 0], ['unifi_password', 'enc-pw', 1], ['udm_ssh_password', 'enc-root', 1]
		];

		it('the same pin as here: its password stays', () => {
			const p = backup([...base, ['udm_ssh_host_key', PIN, 0]]);
			expect(unbindMovedSecrets(p, HOSTS, BOUND, PINS)).toEqual(['proxmox_ssh_password']);
			expect(values(p)).toMatchObject({ udm_ssh_password: 'enc-root', udm_ssh_host_key: PIN });
		});

		// no pin here (removed, or never set) is no binding either
		it.each([
			['missing on both sides', null, []],
			['empty on both sides', '', [['proxmox_ssh_host_key', '', 0]]],
			['blank here, blank in the file', '  ', [['proxmox_ssh_host_key', ' ', 0]]]
		] as Array<[string, string | null, Array<[string, string, number]>]>)('pin %s: the password goes, the rest stays', (_n, here, extra) => {
			const p = backup([...base, ['udm_ssh_host_key', PIN, 0], ...extra]);
			const pins = { ...PINS, proxmox_ssh_host_key: { current: here, secret: 'proxmox_ssh_password' } };
			expect(unbindMovedSecrets(p, HOSTS, BOUND, pins)).toContain('proxmox_ssh_password');
			expect(values(p)).toMatchObject({ proxmox_ssh_password: '', udm_ssh_password: 'enc-root', proxmox_token_secret: 'enc-token' });
		});

		it.each([
			['missing', []],
			['empty', [['udm_ssh_host_key', '', 0]]],
			['another key', [['udm_ssh_host_key', '192.0.2.1 SHA256:fremd', 0]]],
			['marked as encrypted', [['udm_ssh_host_key', PIN, 1]]]
		] as Array<[string, Array<[string, string, number]>]>)('pin %s in the file: its password and the pin go, other secrets stay', (_n, extra) => {
			const p = backup([...base, ...extra]);
			expect(unbindMovedSecrets(p, HOSTS, BOUND, PINS)).toContain('udm_ssh_password');
			const v = values(p);
			expect(v.udm_ssh_password).toBe('');
			expect(v.udm_ssh_host_key ?? '').toBe('');
			expect(v).toMatchObject({ unifi_password: 'enc-pw', proxmox_token_secret: 'enc-token' });
		});

		it('a pin only the file has (nothing pinned here) goes with its password', () => {
			const p = backup([...base, ['udm_ssh_host_key', PIN, 0], ['proxmox_ssh_host_key', '192.0.2.16 SHA256:fremd', 0]]);
			expect(unbindMovedSecrets(p, HOSTS, BOUND, PINS)).toEqual(['proxmox_ssh_password', 'proxmox_ssh_host_key']);
			expect(values(p)).toMatchObject({ proxmox_ssh_password: '', proxmox_ssh_host_key: '', udm_ssh_password: 'enc-root' });
		});
	});
});

describe('replaceLiveDatabase: real SQLite in WAL mode', () => {
	let dir: string;
	let live: Database.Database;
	const livePath = () => join(dir, 'live.db');
	const staged = () => join(dir, 'live.db.restore-pending');
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), 'ipcam-swap-'));
		live = new Database(livePath());
		live.pragma('journal_mode = WAL');
		live.pragma('wal_autocheckpoint = 0'); // committed pages stay in the WAL, as between automatic checkpoints
		live.exec("CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT); INSERT INTO settings VALUES ('quelle', 'ALT')");
		const b = new Database(staged());
		b.exec("CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT); INSERT INTO settings VALUES ('quelle', 'SICHERUNG')");
		b.close();
	});
	afterEach(() => {
		try {
			live.close();
		} catch {
			/* already closed */
		}
		rmSync(dir, { recursive: true, force: true });
	});
	const readQuelle = () => {
		const c = new Database(livePath(), { readonly: true });
		try {
			return (c.prepare("SELECT value FROM settings WHERE key = 'quelle'").get() as { value: string }).value;
		} finally {
			c.close();
		}
	};

	it('after the swap a new connection (the restart) reads the backup, no old WAL left', () => {
		expect(existsSync(livePath() + '-wal')).toBe(true);
		expect(replaceLiveDatabase(live, livePath(), staged())).toEqual({ ok: true });
		expect(existsSync(livePath() + '-wal')).toBe(false);
		expect(existsSync(livePath() + '-shm')).toBe(false);
		expect(existsSync(staged())).toBe(false);
		// the old connection is closed before the swap, a late write fails
		// loudly instead of landing in an unlinked file
		expect(live.open).toBe(false);
		expect(() => live.prepare("INSERT INTO settings VALUES ('nach_tausch', 'x')").run()).toThrow(/not open/);
		expect(readQuelle()).toBe('SICHERUNG');
	});

	it('commits made right before the swap are in the file the pre-swap state keeps (closed after the checkpoint)', () => {
		live.prepare("INSERT INTO settings VALUES ('spaet', 'x')").run();
		// swap fails at the rename: the closed old file alone must hold the late commit
		rmSync(staged());
		mkdirSync(staged());
		expect(replaceLiveDatabase(live, livePath(), staged())).toEqual({ ok: false, touched: true });
		expect(live.open).toBe(false);
		const c = new Database(livePath(), { readonly: true });
		expect((c.prepare("SELECT value FROM settings WHERE key = 'spaet'").get() as { value: string }).value).toBe('x');
		c.close();
	});

	it.each([
		['EIO', 'EIO', { ok: false, touched: true }],
		['unsupported on this file system (EINVAL)', 'EINVAL', { ok: true }]
	])('directory fsync after the rename fails with %s', (_n, code, expected) => {
		fsm.calls = 0;
		fsm.failOn = 2; // 1 = staged file, 2 = directory
		fsm.code = code;
		try {
			expect(replaceLiveDatabase(live, livePath(), staged())).toEqual(expected);
		} finally {
			fsm.failOn = 0;
		}
		expect(readQuelle()).toBe('SICHERUNG'); // the swap itself happened
	});

	it('busy checkpoint (reader holds a snapshot): nothing touched, live file and WAL stay', () => {
		live.prepare("UPDATE settings SET value = 'ALT2' WHERE key = 'quelle'").run();
		const reader = new Database(livePath());
		reader.exec('BEGIN');
		reader.prepare('SELECT * FROM settings').all();
		live.prepare("UPDATE settings SET value = 'ALT3' WHERE key = 'quelle'").run();
		// TRUNCATE waits busy_timeout (better-sqlite3: 5 s) for the reader, then reports busy
		live.pragma('busy_timeout = 100');
		try {
			expect(replaceLiveDatabase(live, livePath(), staged())).toEqual({ ok: false, touched: false });
		} finally {
			reader.exec('COMMIT');
			reader.close();
		}
		expect(existsSync(livePath() + '-wal')).toBe(true);
		expect(existsSync(staged())).toBe(true);
		live.close();
		expect(readQuelle()).toBe('ALT3');
	});

	it('staged file missing (cannot be synced): nothing touched, live file and WAL stay', () => {
		rmSync(staged());
		expect(replaceLiveDatabase(live, livePath(), staged())).toEqual({ ok: false, touched: false });
		expect(existsSync(livePath() + '-wal')).toBe(true);
		live.close();
		expect(readQuelle()).toBe('ALT');
	});

	it('rename fails after -wal/-shm were removed: touched, and the old file alone still holds every commit', () => {
		// a directory can be synced but not renamed over a file
		rmSync(staged());
		mkdirSync(staged());
		expect(replaceLiveDatabase(live, livePath(), staged())).toEqual({ ok: false, touched: true });
		expect(existsSync(livePath() + '-wal')).toBe(false);
		// restart without the old connection: the checkpoint put everything into the file
		const c = new Database(livePath(), { readonly: true });
		expect((c.prepare("SELECT value FROM settings WHERE key = 'quelle'").get() as { value: string }).value).toBe('ALT');
		c.close();
	});

	it('a checkpoint that throws: nothing touched', () => {
		const broken = { pragma: () => { throw new Error('closed'); }, close: () => {} };
		expect(replaceLiveDatabase(broken, livePath(), staged())).toEqual({ ok: false, touched: false });
		expect(existsSync(livePath() + '-wal')).toBe(true);
		expect(readFileSync(staged()).length).toBeGreaterThan(0);
	});
});

describe('backupBeforeRestore: copy of the live state before a restore', () => {
	let dir: string;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), 'ipcam-vor-restore-'));
	});
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	it('writes vor-restore-<YYYYMMDD-HHMMSS>.db with the live content (WAL included), a suffix when taken', async () => {
		const livePath = join(dir, 'live.db');
		const live = new Database(livePath);
		live.pragma('journal_mode = WAL');
		live.pragma('wal_autocheckpoint = 0');
		live.exec("CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT); INSERT INTO settings VALUES ('quelle', 'LIVE'); CREATE TABLE protect_stream_catalog (rtsp_url TEXT); INSERT INTO protect_stream_catalog VALUES ('rtsps://192.0.2.1:7441/AliasMarker')");
		const at = new Date(2026, 11, 11, 21, 5, 7);
		const backups = join(dir, 'backups');
		try {
			const first = await backupBeforeRestore(live, backups, at);
			const second = await backupBeforeRestore(live, backups, at);
			expect(first).toBe(join(backups, 'vor-restore-20261211-210507.db'));
			expect(second).toBe(join(backups, 'vor-restore-20261211-210507-2.db'));
			expect(statSync(first).mode & 0o777).toBe(0o600);
			expect(statSync(backups).mode & 0o777).toBe(0o700);
			expect(readFileSync(first).includes('AliasMarker')).toBe(false);
			const c = new Database(first, { readonly: true });
			expect((c.prepare("SELECT value FROM settings WHERE key = 'quelle'").get() as { value: string }).value).toBe('LIVE');
			c.close();
		} finally {
			live.close();
		}
	});

	it('a failing copy throws (the restore then must not swap)', async () => {
		const failing = { backup: async () => { throw new Error('disk full'); } };
		await expect(backupBeforeRestore(failing, join(dir, 'backups'))).rejects.toThrow('disk full');
		expect(readdirSync(join(dir, 'backups'))).toEqual([]);
	});

	it('a failing fsync of the copy throws and leaves no file', async () => {
		fsm.calls = 0;
		fsm.failOn = 1;
		fsm.code = 'EIO';
		try {
			await expect(backupBeforeRestore(undefined, join(dir, 'b'))).rejects.toThrow('EIO');
		} finally {
			fsm.failOn = 0;
		}
		expect(readdirSync(join(dir, 'b'))).toEqual([]);
	});

	// "not supported here" keeps the copy (as replaceLiveDatabase does)
	it.each(['EINVAL', 'ENOTSUP'])('fsync of the copy not supported (%s): the copy is kept', async (code) => {
		fsm.calls = 0;
		fsm.failOn = 1;
		fsm.code = code;
		let path: string;
		try {
			path = await backupBeforeRestore(undefined, join(dir, 'b'));
		} finally {
			fsm.failOn = 0;
		}
		expect(fsm.calls).toBe(1);
		expect(statSync(path).mode & 0o777).toBe(0o600);
		const c = new Database(path, { readonly: true });
		expect((c.prepare("SELECT value FROM settings WHERE key = 'probe'").get() as { value: string }).value).toBe('backup-roundtrip');
		c.close();
	});

	it('default source is the live connection, default directory next to the database', async () => {
		// the mocked client is in memory (DB_ABS_PATH ':memory:'), so only the source default is checked here
		const path = await backupBeforeRestore(undefined, join(dir, 'b'));
		const c = new Database(path, { readonly: true });
		expect((c.prepare("SELECT value FROM settings WHERE key = 'probe'").get() as { value: string }).value).toBe('backup-roundtrip');
		c.close();
	});
});
