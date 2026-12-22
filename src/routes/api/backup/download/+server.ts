import { createBackup } from '$lib/server/services/backup';
import { unlinkSync, readFileSync } from 'node:fs';
import type { RequestHandler } from './$types';
import { forbiddenJson, isTrustedRead } from '$lib/server/same-origin';

/**
 * GET /api/backup/download
 *
 * Creates a fresh SQLite snapshot via sqlite.backup(), streams it back with a
 * timestamped Content-Disposition filename, then deletes the on-disk copy
 * (best-effort). Auth is enforced upstream in hooks.server.ts (the path is
 * not in `isPublicPath`). only under the configured host and not
 * cross-site (isTrustedRead) – in YOLO mode a DNS-rebinding page would
 * otherwise read the whole database. Sessions live in memory only, the file
 * holds no session id; stored secrets are encrypted, the key is not in it;
 * the Protect stream links are not in the copy (createBackup).
 */
// a link on a foreign page (SameSite=Lax cookie, no
// Sec-Fetch over http) can make the browser fetch this URL. Nothing is
// readable for that page, but each call writes a full snapshot; one at a time
// and at most one per MIN_INTERVAL_MS keeps that from loading the box.
const MIN_INTERVAL_MS = 5_000;
let busy = false;
let lastStart = 0;

export const GET: RequestHandler = async ({ request }) => {
	if (!isTrustedRead(request)) return forbiddenJson({ error: 'Nicht erlaubt' });
	const now = Date.now();
	if (busy || now - lastStart < MIN_INTERVAL_MS) {
		return new Response(JSON.stringify({ error: 'Bitte einige Sekunden warten' }), {
			status: 429,
			headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Retry-After': '5' }
		});
	}
	busy = true;
	lastStart = now;
	let snapshot: { filename: string; absPath: string };
	try {
		snapshot = await createBackup();
	} finally {
		busy = false;
	}
	const { filename, absPath } = snapshot;
	try {
		const buf = readFileSync(absPath);
		return new Response(new Uint8Array(buf), {
			status: 200,
			headers: {
				'Content-Type': 'application/octet-stream',
				'Content-Disposition': `attachment; filename="${filename}"`,
				'Content-Length': String(buf.byteLength),
				'Cache-Control': 'no-store'
			}
		});
	} finally {
		try {
			unlinkSync(absPath);
		} catch {
			/* best-effort cleanup */
		}
	}
};
