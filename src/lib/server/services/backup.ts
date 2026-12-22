import { sqlite, DB_ABS_PATH } from '$lib/server/db/client';
import { applyStartupSchema } from '$lib/server/db/startup-schema';
import { redactLinks } from '$lib/server/redact';
import Database from 'better-sqlite3';
import { statSync, mkdirSync, mkdtempSync, copyFileSync, rmSync, renameSync, openSync, fsyncSync, closeSync, chmodSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

/**
 * Backup service — createBackup() writes a fresh snapshot of the live SQLite DB,
 * validateAndRestore() performs read-only validation of an uploaded .db file.
 *
 * Design notes:
 * - createBackup() uses better-sqlite3's `db.backup()` which runs the SQLite
 *   online backup API — safe to call while the DB is in use.
 * - validateAndRestore() is deliberately side-effect-free on the live DB:
 *   it opens the uploaded file read-only, runs PRAGMA integrity_check, checks
 *   that all REQUIRED_TABLES exist, and returns the staging path the API route
 *   will rename over DB_ABS_PATH. It does NOT copy, rename, or touch the live DB.
 *   The caller (API route) is responsible for the final atomic rename + exit.
 *   This split keeps the service unit-testable without killing the test runner.
 */

export const MAX_BACKUP_BYTES = 100 * 1024 * 1024;

export const REQUIRED_TABLES = [
	'settings',
	'containers',
	'cameras',
	'credentials',
	'users',
	'events'
] as const;

export type RestoreError =
	| 'invalid_filename'
	| 'file_too_large'
	| 'integrity_check_failed'
	| 'missing_required_table'
	| 'unexpected_schema_object'
	| 'misplaced_secret'
	| 'schema_incompatible'
	| 'io_error';

/** SQLite's own tables a normal database may carry. */
const SQLITE_INTERNAL = new Set(['sqlite_sequence', 'sqlite_stat1', 'sqlite_stat2', 'sqlite_stat3', 'sqlite_stat4']);

/**
 * a restored file brings its whole schema along. A
 * trigger (e.g. one that refills secrets cleared by unbindMovedSecrets) or a
 * view would run inside the live database from then on. Only plain tables
 * the app knows (live schema, REQUIRED_TABLES, SQLite internals) and indexes
 * on them are accepted. Returns the first offending object as
 * "<type> <name>", or null.
 */
export function unexpectedSchemaObject(file: Database.Database): string | null {
	const known = new Set<string>([...REQUIRED_TABLES, ...SQLITE_INTERNAL]);
	for (const r of sqlite.prepare(`SELECT name FROM sqlite_master WHERE type='table'`).all() as { name: string }[]) {
		known.add(r.name);
	}
	const rows = file.prepare('SELECT type, name, tbl_name, sql FROM sqlite_master').all() as Array<{
		type: string; name: string; tbl_name: string; sql: string | null;
	}>;
	for (const r of rows) {
		const label = `${r.type} ${r.name}`.slice(0, 100);
		if (r.type === 'table') {
			if (!known.has(r.name)) return label;
			if (/^\s*CREATE\s+VIRTUAL\b/i.test(r.sql ?? '')) return label;
		} else if (r.type === 'index') {
			if (!known.has(r.tbl_name)) return label;
		} else {
			return label; // view, trigger or anything unknown
		}
	}
	return null;
}

/**
 * An encrypted setting (Proxmox token, UniFi
 * password, ...) must not turn up anywhere else in a restored file. Copied
 * into e.g. cameras.password, the camera reveal would return it in clear
 * text. Every stored secret starts with its own random IV (hex), so the same
 * IV in another place is always a copy; compared without case, because hex
 * decodes the same either way. References are the secrets stored here and those
 * in the settings of the file itself (another box, an older state). Not
 * recognised: an older ciphertext moved (not copied) out of the settings, as
 * neither side names it any more; that needs ciphertexts bound to their place.
 * One pass over the file, however many ciphertexts it lists: the upload must not be
 * able to stall the app. Returns "<table>.<column>", or null.
 */
export function misplacedSecret(file: Database.Database): string | null {
	type Row = { key: string | null; value: unknown };
	const rows = [
		...(sqlite.prepare(`SELECT key, value FROM settings WHERE encrypted = 1`).all() as Row[]),
		// whatever looks like a ciphertext; the file's own flag proves nothing
		...(file.prepare(`SELECT key, value FROM settings`).all() as Row[])
	];
	/** IV -> settings key it belongs to; a second key with the same IV is already a copy. */
	const owner = new Map<string, string | null>();
	for (const { key, value } of rows) {
		const iv = /^([0-9a-f]{32}):[0-9a-f]{32}:/i.exec(String(value ?? ''))?.[1].toLowerCase();
		if (iv && !owner.has(iv)) owner.set(iv, key);
	}
	if (owner.size === 0) return null;
	const q = (name: string) => `"${name.replace(/"/g, '""')}"`;
	const tables = file.prepare(`SELECT name FROM sqlite_master WHERE type='table'`).all() as { name: string }[];
	for (const { name: table } of tables) {
		for (const { name: column } of file.prepare(`SELECT name FROM pragma_table_xinfo(?)`).all(table) as { name: string }[]) {
			const own = table === 'settings' && column === 'value';
			const values = file.prepare(`SELECT CAST(${q(column)} AS TEXT) AS text${own ? ', key' : ''} FROM ${q(table)}`);
			for (const row of values.iterate() as Iterable<{ text: string | null; key?: string | null }>) {
				for (const [run] of (row.text ?? '').toLowerCase().matchAll(/[0-9a-f]{32,}/g)) {
					for (let i = 0; i + 32 <= run.length; i++) {
						const key = owner.get(run.slice(i, i + 32));
						if (key !== undefined && !(own && key === row.key)) return `${table}.${column}`;
					}
				}
			}
		}
	}
	return null;
}

/**
 * run the real startup schema (db/startup-schema.ts, the code the next
 * start runs) against an isolated copy of the upload. A file whose tables only
 * carry the right names (e.g. update_runs without started_at) would make every
 * start fail after the swap. The upload itself is never written. Returns the
 * error text, or null when the startup schema applies.
 */
export function startupSchemaError(uploadedPath: string): string | null {
	let dir: string | null = null;
	let copy: Database.Database | null = null;
	try {
		dir = mkdtempSync(join(dirname(uploadedPath), 'schema-check-'));
		const copyPath = join(dir, 'copy.db');
		copyFileSync(uploadedPath, copyPath);
		copy = new Database(copyPath, { fileMustExist: true });
		copy.pragma('foreign_keys = ON');
		applyStartupSchema(copy, { building: false });
		return null;
	} catch (e) {
		return (e as Error).message;
	} finally {
		try { copy?.close(); } catch { /* ignore */ }
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
}

export type RestoreResult =
	| { ok: true; stagedPath: string }
	| { ok: false; error: RestoreError; detail?: string };

/**
 * Format a Date as `YYYYMMDD-HHMM` in local time, zero-padded.
 * Example: 2026-04-10 14:32:05 → "20260410-1432".
 */
export function formatBackupTimestamp(d: Date = new Date()): string {
	const pad = (n: number) => String(n).padStart(2, '0');
	return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`;
}

/**
 * an empty file for a copy of the database, owner only (directory 0700,
 * file 0600) before the first byte is written: the copy holds the stored
 * (encrypted) secrets and the password hash like the live file. `-2`, `-3` …
 * when the name is taken, so no copy replaces another one.
 */
function newPrivateFile(dir: string, name: string): string {
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	chmodSync(dir, 0o700); // an older version made the directory with the default mode
	for (let n = 1; ; n++) {
		const path = resolve(dir, `${name}${n > 1 ? `-${n}` : ''}.db`);
		try {
			closeSync(openSync(path, 'wx', 0o600));
			return path;
		} catch (e) {
			if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
		}
	}
}

/**
 * Copy of `source` without stream links at `path` (newPrivateFile), synced to
 * disk; no file is left when any step fails (the fsync too).
 * Returns whether the free pages were rewritten as well (dropStreamLinks).
 */
async function writeCopy(source: { backup(destination: string): Promise<unknown> }, path: string, use: CopyUse): Promise<Cleaning> {
	try {
		await source.backup(path);
		const cleaned = dropStreamLinks(path, use);
		fsyncIfSupported(path);
		return cleaned;
	} catch (e) {
		for (const suffix of ['', '-wal', '-shm', '-journal']) rmSync(path + suffix, { force: true });
		throw e;
	}
}

/**
 * Create a backup snapshot of the live DB. Returns the filename (for
 * Content-Disposition) and absolute path on disk (for streaming + cleanup).
 * Without the Protect stream links (dropStreamLinks): the copy of an
 * update stays on disk, the one of a download goes to a browser.
 *
 * @param destDir Optional override for the destination directory (used by tests).
 *                Defaults to `./data/backups`.
 * @param use     'download' (default) or 'local' for the copy an update keeps
 *                on this disk (see dropStreamLinks).
 */
export async function createBackup(
	destDir?: string,
	use: CopyUse = 'download'
): Promise<{ filename: string; absPath: string; cleaned: Cleaning }> {
	const dir = destDir ?? resolve('data/backups');
	const absPath = newPrivateFile(dir, `ip-cam-master-${formatBackupTimestamp()}`);
	const cleaned = await writeCopy(sqlite, absPath, use);
	return { filename: basename(absPath), absPath, cleaned };
}

/**
 * The download goes to a browser,
 * in YOLO mode to any in the LAN. The stream links of the Protect catalog are
 * stored in clear text (whoever has one opens the stream without a login), so
 * they leave the copy before it is sent. The catalog is a cache: the first
 * reconcile after a restore fills it again (discover() runs first). VACUUM
 * rewrites the file, because every discovery deletes and inserts the rows and
 * older links stay readable in free pages otherwise. Throws when the copy
 * cannot be cleaned; the caller then must not keep or send it.
 *
 * Texts stored earlier (events, error columns) may
 * still carry whole links; they get redactLinks in the copy
 * (stream links, and logins in any link).
 * VACUUM needs room for a second copy of the file. For a
 * copy that stays on this disk ('local': update, before a restore; owner only,
 * next to the live file that holds the same links) a full disk must not stop
 * the update or restore: the result is false and the copy stays as far as it
 * got (rows cleaned with secure_delete before VACUUM failed, or untouched when
 * an UPDATE failed; free pages from before may keep old links,
 * accepted for a copy that never leaves this disk). A copy for the download
 * fails instead.
 */
export type CopyUse = 'download' | 'local';

/**
 * What a local copy got: 'full' = rows and free pages,
 * 'rows' = rows only (VACUUM failed), 'none' = an UPDATE failed, the copy keeps
 * its current links too.
 */
export type Cleaning = 'full' | 'rows' | 'none';

/** Columns that held error texts with links before (table, column). */
const LINK_TEXT_COLUMNS: ReadonlyArray<readonly [string, string]> = [
	['events', 'message'],
	['protect_hub_reconcile_runs', 'error'],
	['stream_health', 'error_reason'],
	['update_runs', 'error_message']
];

export function dropStreamLinks(copyPath: string, use: CopyUse = 'download'): Cleaning {
	const copy = new Database(copyPath, { fileMustExist: true });
	try {
		// No -wal next to the copy, and no -journal either: the
		// cleaning needs no disk room besides VACUUM. A crash in between leaves at
		// worst a broken copy, never a broken live database.
		if (copy.pragma('journal_mode = MEMORY', { simple: true }) !== 'memory') throw new Error('Sicherung: Journalmodus nicht umgestellt');
		copy.pragma('secure_delete = ON'); // replaced values are overwritten in their pages
		const columns = (table: string) =>
			new Set((copy.prepare(`SELECT name FROM pragma_table_xinfo(?)`).all(table) as { name: string }[]).map((r) => r.name));
		copy.function('n35_ohne_links', { deterministic: true }, (t: unknown) => (typeof t === 'string' ? redactLinks(t) : t));
		let rows = false;
		try {
			if (columns('protect_stream_catalog').has('rtsp_url')) copy.exec('UPDATE protect_stream_catalog SET rtsp_url = NULL');
			for (const [table, column] of LINK_TEXT_COLUMNS) {
				if (!columns(table).has(column)) continue;
				const c = `"${column}"`;
				copy.exec(`UPDATE "${table}" SET ${c} = n35_ohne_links(${c}) WHERE typeof(${c}) = 'text' AND ${c} != n35_ohne_links(${c})`);
			}
			rows = true;
			copy.exec('VACUUM');
			return 'full';
		} catch (e) {
			// a full disk keeps a local copy only when SQLite rolled back cleanly
			if (use !== 'local' || (e as { code?: unknown }).code !== 'SQLITE_FULL') throw e;
			if (copy.pragma('quick_check', { simple: true }) !== 'ok') throw e;
			return rows ? 'rows' : 'none';
		}
	} finally {
		copy.close();
	}
}

/**
 * Validate an uploaded .db file without touching the live database.
 *
 * Checks (in order):
 *   1. Filename ends with `.db` (case-insensitive)
 *   2. File size ≤ MAX_BACKUP_BYTES
 *   3. PRAGMA integrity_check returns 'ok'
 *   4. All REQUIRED_TABLES exist in sqlite_master
 *   5-7. schema objects, secrets in place, startup schema applies on a copy
 *
 * On success, returns the staging path the caller should write the bytes to
 * before renaming over DB_ABS_PATH. The staging path is guaranteed to live on
 * the same filesystem as the live DB (POSIX atomic rename requirement).
 */
export function validateAndRestore(opts: {
	uploadedPath: string;
	originalFilename: string;
}): RestoreResult {
	// 1) filename check
	if (!opts.originalFilename.toLowerCase().endsWith('.db')) {
		return { ok: false, error: 'invalid_filename' };
	}

	// 2) size check
	let size: number;
	try {
		size = statSync(opts.uploadedPath).size;
	} catch (e) {
		return { ok: false, error: 'io_error', detail: (e as Error).message };
	}
	if (size > MAX_BACKUP_BYTES) {
		return { ok: false, error: 'file_too_large' };
	}

	// 3) integrity check via a temporary read-only handle
	let tmp: Database.Database | null = null;
	try {
		tmp = new Database(opts.uploadedPath, { readonly: true, fileMustExist: true });
		const result = tmp.pragma('integrity_check', { simple: true });
		if (result !== 'ok') {
			return { ok: false, error: 'integrity_check_failed', detail: String(result) };
		}

		// 4) required-tables check
		const rows = tmp
			.prepare(`SELECT name FROM sqlite_master WHERE type='table'`)
			.all() as { name: string }[];
		const present = new Set(rows.map((r) => r.name));
		for (const t of REQUIRED_TABLES) {
			if (!present.has(t)) {
				return { ok: false, error: 'missing_required_table', detail: t };
			}
		}

		// 5) schema objects
		const unexpected = unexpectedSchemaObject(tmp);
		if (unexpected) return { ok: false, error: 'unexpected_schema_object', detail: unexpected };

		// 6) settings secrets only in their own place
		const misplaced = misplacedSecret(tmp);
		if (misplaced) return { ok: false, error: 'misplaced_secret', detail: misplaced };

		// 7) the startup schema must apply
		const startup = startupSchemaError(opts.uploadedPath);
		if (startup) return { ok: false, error: 'schema_incompatible', detail: startup };
	} catch (e) {
		return { ok: false, error: 'integrity_check_failed', detail: (e as Error).message };
	} finally {
		tmp?.close();
	}

	// Staging path lives next to the live DB on the SAME filesystem so rename()
	// is atomic. The API route writes bytes here, then renameSync()'s over the
	// live DB, then schedules the restart exit (non-zero).
	const stagedPath = `${DB_ABS_PATH}.restore-pending`;
	return { ok: true, stagedPath };
}

/**
 * a restored backup keeps a stored secret only for the host
 * it had here before. Hosts changed in the file (or stored there in another
 * form) drop their bound secrets in the uploaded copy, before it replaces the
 * live database; otherwise a hand-edited backup would point a stored secret
 * at another machine. Returns the keys cleared.
 *
 * the same for the pinned SSH host keys (`pins`: setting key -> pin stored
 * here, password sent under it). A file without the pin, or with another one,
 * would have the next login send the stored password to whoever answers; pin
 * and password are cleared, as when the pin is removed in the app.
 * no pin here (removed or never set) binds nothing either, so the
 * password then goes too and must be entered again after the restore.
 */
export function unbindMovedSecrets(
	uploadedPath: string,
	currentHosts: Readonly<Record<string, string | null>>,
	bound: Readonly<Record<string, readonly string[]>>,
	pins: Readonly<Record<string, { current: string | null; secret: string }>> = {}
): string[] {
	const up = new Database(uploadedPath, { fileMustExist: true });
	try {
		// never write to a file whose triggers could run on this UPDATE
		// (validateAndRestore rejects such files first; this guards other callers).
		const unexpected = unexpectedSchemaObject(up);
		if (unexpected) throw new Error(`Sicherung enthält unerwartetes Schema-Objekt: ${unexpected}`);
		const get = up.prepare('SELECT value, encrypted FROM settings WHERE key = ?');
		// OR ABORT overrides any ON CONFLICT clause of the
		// file's table (IGNORE would turn the clearing into a silent no-op), and
		// every cleared key is read back before the transaction commits.
		const clear = up.prepare("UPDATE OR ABORT settings SET value = '', encrypted = 0 WHERE key = ? AND value != ''");
		const left = up.prepare("SELECT COUNT(*) FROM settings WHERE key = ? AND value != ''").pluck();
		const live = sqlite.prepare('SELECT value FROM settings WHERE key = ?');
		const cleared: string[] = [];
		const toClear = new Set<string>();
		// Every row counts (a file without the UNIQUE index may carry
		// the key twice); unchanged only with exactly one plain, equal row.
		const unchanged = (key: string, stored: string | null): boolean => {
			const rows = get.all(key) as Array<{ value: string; encrypted: number }>;
			const current = (stored ?? '').trim();
			return rows.length === 0
				? current === ''
				: rows.length === 1 && !rows[0].encrypted && rows[0].value.trim() === current;
		};
		const drop = (key: string) => {
			toClear.add(key);
			if (clear.run(key).changes > 0) cleared.push(key);
		};
		up.transaction(() => {
			for (const [hostKey, secrets] of Object.entries(bound)) {
				if (!unchanged(hostKey, currentHosts[hostKey])) secrets.forEach(drop);
			}
			for (const [pin, { current, secret }] of Object.entries(pins)) {
				// the SSH password stays only under the same, non-empty pin;
				// without one the next login would trust whoever answers at that address.
				if (!(current ?? '').trim() || !unchanged(pin, current)) [secret, pin].forEach(drop);
			}
			// host and pin are plain, editable text; an older
			// ciphertext put under today's host and pin would be sent there. A bound
			// secret survives only as the very ciphertext stored here now (same IV,
			// same bytes); anything else must be entered again after the restore.
			const secrets = [...Object.values(bound).flat(), ...Object.values(pins).map((p) => p.secret)];
			for (const key of new Set(secrets)) {
				const file = get.all(key) as Array<{ value: unknown }>;
				const here = live.all(key) as Array<{ value: unknown }>;
				const same = file.length === 1 && here.length === 1 && file[0].value === here[0].value;
				if (!same) drop(key);
			}
			for (const key of toClear) {
				if ((left.get(key) as number) !== 0) throw new Error(`Sicherung: ${key} ließ sich nicht leeren`);
			}
		})();
		return cleared;
	} finally {
		up.close();
	}
}

/**
 * Swap a staged restore file in for the live database. The live connection runs in WAL mode: an old -wal next
 * to the restored file would be replayed onto it at the next start, so it is
 * checkpointed (TRUNCATE) and -wal/-shm are removed before the rename.
 *
 * - after the checkpoint the connection is closed (better-sqlite3 is
 *   synchronous, so no write can slip in between). A closed handle makes every
 *   later write of the app throw instead of landing silently in an unlinked
 *   file; the caller restarts the process in both outcomes below.
 * - staged file not syncable, checkpoint busy or failing: nothing is touched (`touched: false`), the
 *   live database stays as it was.
 * - a failure after the connection was closed (close itself, removing
 *   -wal/-shm, rename, the directory fsync): `touched: true`; the
 *   caller must end the process, there is no usable connection any more.
 *   After a successful TRUNCATE checkpoint the file at livePath holds every
 *   committed page, so a restart opens it intact (old or restored file).
 */
export type SwapResult = { ok: true } | { ok: false; touched: boolean };

export function replaceLiveDatabase(
	live: { pragma(source: string): unknown; close(): unknown },
	livePath: string,
	stagedPath: string
): SwapResult {
	// the staged bytes reach the disk before the rename can publish them;
	// a power cut right after the swap must not leave an empty or short file.
	try {
		fsyncPath(stagedPath);
	} catch {
		return { ok: false, touched: false };
	}
	try {
		const rows = live.pragma('wal_checkpoint(TRUNCATE)') as Array<{ busy?: unknown }>;
		if (!Array.isArray(rows) || rows.length !== 1 || rows[0]?.busy !== 0) return { ok: false, touched: false };
	} catch {
		return { ok: false, touched: false };
	}
	try {
		live.close(); // from here on no writer reaches the old files
		for (const suffix of ['-wal', '-shm']) rmSync(livePath + suffix, { force: true });
		renameSync(stagedPath, livePath);
	} catch {
		return { ok: false, touched: true };
	}
	// make the rename itself durable. a failing fsync (EIO) means
	// the swap is not safely on disk: no success, the caller restarts anyway.
	// Only "not supported here" (EINVAL, ENOTSUP) is no failure.
	try {
		fsyncIfSupported(dirname(livePath));
	} catch {
		return { ok: false, touched: true };
	}
	return { ok: true };
}

/**
 * fsync where the filesystem supports it: "not supported here" (EINVAL,
 * ENOTSUP) is no failure, every other error (EIO …) is thrown
 * (also for the copy in writeCopy).
 */
function fsyncIfSupported(path: string): void {
	try {
		fsyncPath(path);
	} catch (e) {
		const code = (e as NodeJS.ErrnoException).code;
		if (code !== 'EINVAL' && code !== 'ENOTSUP') throw e;
	}
}

function fsyncPath(path: string): void {
	const fd = openSync(path, 'r');
	try {
		fsyncSync(fd);
	} finally {
		closeSync(fd);
	}
}

/**
 * a copy of the live database before a restore
 * replaces it, so a wrong restore can be undone. Written with the SQLite
 * online backup API next to the download snapshots, as
 * `vor-restore-<YYYYMMDD-HHMMSS>.db` (a suffix when the name is taken).
 * Returns the path; throws when the copy cannot be written, and the caller
 * then must not swap.
 */
export async function backupBeforeRestore(
	source: { backup(destination: string): Promise<unknown> } = sqlite,
	dir: string = resolve(dirname(DB_ABS_PATH), 'backups'),
	now: Date = new Date()
): Promise<string> {
	const path = newPrivateFile(dir, `vor-restore-${formatBackupTimestamp(now)}${String(now.getSeconds()).padStart(2, '0')}`);
	await writeCopy(source, path, 'local'); // stays on this disk (dropStreamLinks)
	return path;
}
