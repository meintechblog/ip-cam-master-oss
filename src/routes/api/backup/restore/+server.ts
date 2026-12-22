import { validateAndRestore, unbindMovedSecrets, replaceLiveDatabase, backupBeforeRestore } from '$lib/server/services/backup';
import { getSetting, HOST_BOUND_SECRETS, HOST_KEY_PINS } from '$lib/server/services/settings';
import { isYoloMode } from '$lib/server/services/auth';
import { forbiddenJson, isSameOrigin } from '$lib/server/same-origin';
import { DB_ABS_PATH, sqlite } from '$lib/server/db/client';
import { writeFileSync, readFileSync, unlinkSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';

/**
 * POST /api/backup/restore  (multipart/form-data)
 *
 * Fields:
 *   file       — the uploaded .db file
 *   confirmed  — must equal the string "true"; without it we return 400
 *                (the UI surfaces a confirmation modal and only sends the
 *                request after the user explicitly accepts).
 *
 * Flow:
 *   1. Require `confirmed=true` or 400 confirmation_required.
 *   2. Write upload to a scratch tmpdir so validateAndRestore can open it
 *      read-only with better-sqlite3.
 *   3. Validate (filename, size, PRAGMA integrity_check, required tables).
 *   4. On success: write the bytes to `${DB_ABS_PATH}.restore-pending` and
 *      renameSync() over DB_ABS_PATH. POSIX guarantees the rename is atomic
 *      because both paths live in the same `data/` directory. Before the
 *      rename the live connection (WAL mode) is checkpointed and its -wal and
 *      -shm files are removed: SQLite would otherwise replay the old WAL onto
 *      the restored file at the next start. The
 *      scratch dir is removed on every path.
 *   5. Schedule `process.exit(75)` for 500ms after returning the JSON response
 *      (non-zero: the unit restarts only on failure).
 *      The delay gives Node's TCP stack time to flush the response before the
 *      process dies; otherwise the client would see ECONNRESET. systemd's
 *      Restart=on-failure / Restart=always on ip-cam-master.service is
 *      expected to bring the app back up with the new DB. We cannot keep
 *      serving with the current better-sqlite3 handle — it's stale (the file
 *      was replaced under it), so exit is mandatory.
 *
 * Auth: `/api/backup/*` is not in `isPublicPath`, so hooks.server.ts enforces
 * the session upstream; the route itself refuses YOLO mode and other origins.
 */
export const POST: RequestHandler = async ({ request, url }) => {
	// a restore replaces every setting, secrets included;
	// only with a login (never in YOLO mode, as reveal) and from the app itself.
	if (isYoloMode() || !isSameOrigin(request, url)) {
		return forbiddenJson({ error: 'forbidden', message: 'Wiederherstellen nur angemeldet und aus der App.' }); // no-store
	}
	// `.restore-pending` is one shared file, so only one restore runs at
	// a time: taken before the first await, kept until the restart once a swap
	// was tried (scheduleExit), released on every path where nothing was swapped.
	if (restoreLocked) {
		return json(
			{ error: 'restore_in_progress', message: 'Es läuft bereits eine Wiederherstellung. Bitte warten, bis der Server neu gestartet ist.' },
			{ status: 409 }
		);
	}
	restoreLocked = true;
	try {
		return await restore(request);
	} finally {
		if (!restartScheduled) restoreLocked = false;
	}
};

let restoreLocked = false;
let restartScheduled = false;

async function restore(request: Request): Promise<Response> {
	const form = await request.formData();

	const confirmed = form.get('confirmed');
	if (confirmed !== 'true') {
		return json(
			{
				error: 'confirmation_required',
				message: 'Diese Aktion ersetzt alle aktuellen Daten. Bestätigung erforderlich.'
			},
			{ status: 400 }
		);
	}

	const file = form.get('file');
	if (!(file instanceof File)) {
		return json({ error: 'no_file' }, { status: 400 });
	}

	// Persist upload to a scratch dir so validateAndRestore can open it.
	// the whole scratch dir goes on every path, not only upload.db.
	const scratch = mkdtempSync(join(tmpdir(), 'ipcam-restore-'));
	try {
		const uploadedPath = join(scratch, 'upload.db');
		const arrayBuf = await file.arrayBuffer();
		writeFileSync(uploadedPath, Buffer.from(arrayBuf));

		const result = validateAndRestore({ uploadedPath, originalFilename: file.name });
		if (!result.ok) {
			return json({ error: result.error, detail: result.detail ?? null }, { status: 400 });
		}

		// Atomic rename: stage next to the live DB, then rename over it.
		// rename() is POSIX-atomic only on the same filesystem, which is why
		// validateAndRestore returned DB_ABS_PATH + '.restore-pending'.
		try {
			// Secrets of a host or pinned host key changed in the file are dropped first.
			const currentHosts: Record<string, string | null> = {};
			for (const hostKey of Object.keys(HOST_BOUND_SECRETS)) currentHosts[hostKey] = await getSetting(hostKey);
			const pins: Record<string, { current: string | null; secret: string }> = {};
			for (const [pin, secret] of Object.entries(HOST_KEY_PINS)) pins[pin] = { current: await getSetting(pin), secret };
			unbindMovedSecrets(uploadedPath, currentHosts, HOST_BOUND_SECRETS, pins);
			// owner only like every other copy (0600); a leftover file
			// with another mode is removed first, 'wx' never reuses one.
			rmSync(result.stagedPath, { force: true });
			writeFileSync(result.stagedPath, readFileSync(uploadedPath), { mode: 0o600, flag: 'wx' });
			// copy of the current state first (data/backups/vor-restore-<zeit>.db);
			// if it cannot be written, nothing is swapped (io_error).
			await backupBeforeRestore();
			// the old WAL must not survive next to the restored file
			// (replaceLiveDatabase). Checkpoint busy: nothing touched, io_error.
			// Failure after -wal/-shm were removed: io_error and restart,
			// the open connection would otherwise write into unlinked files.
			const swap = replaceLiveDatabase(sqlite, DB_ABS_PATH, result.stagedPath);
			if (!swap.ok) {
				if (swap.touched) scheduleExit();
				throw new Error('swap failed');
			}
			// the connection is closed now; the restart is due before
			// any cleanup below can fail.
			scheduleExit();
		} catch {
			try {
				unlinkSync(result.stagedPath);
			} catch {
				/* ignore */
			}
			return json({ error: 'io_error' }, { status: 500 });
		}
	} finally {
		try {
			rmSync(scratch, { recursive: true, force: true });
		} catch {
			// A leftover scratch dir must not cost the answer or the restart.
		}
	}

	// The exit was scheduled right after the swap; it fires 500 ms later, well
	// after SvelteKit has handed these bytes to Node's HTTP layer.
	return json({ ok: true, message: 'Restore erfolgreich. Server startet neu…' });
}

/**
 * ip-cam-master.service restarts only on a failing exit (Restart=on-failure),
 * so exit 0 left the box without its app after every restore. 75 (EX_TEMPFAIL)
 * marks the intentional restart in the journal.
 */
const RESTART_EXIT_CODE = 75;

function scheduleExit(): void {
	restartScheduled = true;
	setTimeout(() => {
		process.exit(RESTART_EXIT_CODE);
	}, 500);
}
