/**
 * saved logins are referenced by `credentialId`; the
 * decrypted secret never travels to the browser and back. Routes that need
 * the secret resolve the reference here, on the server.
 *
 * A body either carries a typed login (`username` + `password`, or for Bambu
 * `accessCode`) — a human just entered it — or a `credentialId` of a saved
 * login. A typed secret wins over the reference.
 *
 * A saved login is only resolved for a target that is a private IP literal
 * A request must not send it to a typed public host or
 * store it for one (the camera routes later send it to the stored IP).
 *
 * without a login (YOLO mode) the app cannot tell the user from other clients
 * in the LAN, and a private range does not bind a login to its camera.
 * In YOLO mode a saved login therefore never goes to a new target; the human
 * types it. Cameras keep the login stored with them for their stored IP.
 *
 * "with a login" is a property of the request, not of
 * the moment: a scan or a slowly sent body started without a session must not
 * gain the saved logins because the login is switched on meanwhile. Callers
 * pass `locals`; hooks.server.ts sets `locals.user` only for a valid session.
 */
import { db } from '$lib/server/db/client';
import { cameras, credentials } from '$lib/server/db/schema';
import { decrypt } from '$lib/server/services/crypto';
import { eq } from 'drizzle-orm';
import { isPrivateAddress, PRIVATE_ONLY_ERROR } from '$lib/server/camera-http';
import { redactSecrets } from '$lib/server/redact';
import { isYoloMode } from '$lib/server/services/auth';

/** Fixed answer when a saved login is asked for without a login. */
export const SAVED_LOGIN_NEEDS_AUTH = 'Gespeicherte Logins nur mit Anmeldung – im Modus ohne Anmeldung bitte den Login eintippen';

type RequestUser = Pick<App.Locals, 'user'> | undefined;

/** Saved logins may leave the box for a new target only in a request with a session, and never in YOLO mode. */
export function savedLoginsAllowed(locals: RequestUser): boolean {
	return !!locals?.user && !isYoloMode();
}

export type BasicResolved = { ok: true; username: string; password: string; credentialId: number | null };
export type BambuResolved = { ok: true; serialNumber: string; accessCode: string; credentialId: number | null };
export type Unresolved = { ok: false; status: number; error: string };

function parseId(value: unknown): number | null {
	const n = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
	return typeof n === 'number' && Number.isInteger(n) && n > 0 ? n : null;
}

function loadRow(id: number) {
	return db.select().from(credentials).where(eq(credentials.id, id)).get() as
		| { id: number; type: string | null; username: string; password: string; accessCode: string | null; serialNumber: string | null }
		| undefined;
}

/** Mobotix/Loxone login: typed username+password, else saved login by id (only for a private target IP). */
export function resolveBasicCredential(body: Record<string, unknown> | null | undefined, targetHost: unknown, locals: RequestUser): BasicResolved | Unresolved {
	const username = typeof body?.username === 'string' ? body.username : '';
	const password = typeof body?.password === 'string' ? body.password : '';
	if (username && password) return { ok: true, username, password, credentialId: null };

	const id = parseId(body?.credentialId);
	if (id === null) return { ok: false, status: 400, error: 'Benutzername und Passwort oder gespeicherter Login erforderlich' };
	if (!savedLoginsAllowed(locals)) return { ok: false, status: 403, error: SAVED_LOGIN_NEEDS_AUTH };
	if (!isPrivateAddress(typeof targetHost === 'string' ? targetHost.trim() : targetHost)) return { ok: false, status: 400, error: PRIVATE_ONLY_ERROR };
	const row = loadRow(id);
	if (!row || (row.type || 'mobotix') !== 'mobotix') return { ok: false, status: 404, error: 'Gespeicherter Login nicht gefunden' };
	try {
		return { ok: true, username: row.username, password: decrypt(row.password), credentialId: row.id };
	} catch {
		// Fixed text: the decrypt error must not reach the client.
		return { ok: false, status: 500, error: 'Gespeicherter Login nicht lesbar' };
	}
}

/** Bambu login: typed access code, else saved Bambu login by id, only for a private target IP (a typed serial wins). */
export function resolveBambuCredential(body: Record<string, unknown> | null | undefined, targetHost: unknown, locals: RequestUser): BambuResolved | Unresolved {
	const serialIn = typeof body?.serialNumber === 'string' ? body.serialNumber.trim() : '';
	const accessCode = typeof body?.accessCode === 'string' ? body.accessCode.trim() : '';
	if (accessCode) return { ok: true, serialNumber: serialIn, accessCode, credentialId: null };

	const id = parseId(body?.credentialId);
	if (id === null) return { ok: false, status: 400, error: 'Access Code oder gespeicherter Login erforderlich' };
	if (!savedLoginsAllowed(locals)) return { ok: false, status: 403, error: SAVED_LOGIN_NEEDS_AUTH };
	if (!isPrivateAddress(typeof targetHost === 'string' ? targetHost.trim() : targetHost)) return { ok: false, status: 400, error: PRIVATE_ONLY_ERROR };
	const row = loadRow(id);
	if (!row || row.type !== 'bambu' || !row.accessCode) return { ok: false, status: 404, error: 'Gespeicherter Login nicht gefunden' };
	try {
		return {
			ok: true,
			serialNumber: serialIn || row.serialNumber || '',
			accessCode: decrypt(row.accessCode),
			credentialId: row.id
		};
	} catch {
		return { ok: false, status: 500, error: 'Gespeicherter Login nicht lesbar' };
	}
}

/** Stored secret present AND decryptable; the value is discarded. */
export function hasUsableSecret(enc: string | null | undefined): boolean {
	if (!enc) return false;
	try {
		return decrypt(enc).length > 0;
	} catch {
		return false;
	}
}

/** Decrypted secrets of a camera row, for redaction only; unreadable columns are skipped. */
export function cameraSecrets(camera: { password?: string | null; accessCode?: string | null }): string[] {
	const out: string[] = [];
	for (const v of [camera.password, camera.accessCode]) {
		if (!v) continue;
		try {
			const s = decrypt(v);
			if (s) out.push(s);
		} catch { /* unreadable: nothing to redact */ }
	}
	return out;
}

/**
 * Error of a remote/shell camera step (container, go2rtc, ONVIF, nginx,
 * provisioning, stream check): remote stderr can quote the generated config
 * with the source URL in any quoting. The answer to the browser is a fixed
 * text only; the detail goes to the server log with every
 * spelling of the camera's secrets removed.
 */
export function cameraErrorText(err: unknown, cameraId: unknown, step: string): string {
	const text = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
	const id = parseId(cameraId);
	const cam = id === null ? undefined : (db.select().from(cameras).where(eq(cameras.id, id)).get() as
		| { username?: string | null; password?: string | null; accessCode?: string | null }
		| undefined);
	const detail = cam
		? redactSecrets(text, cameraSecrets(cam), [cam.username || 'admin', 'bambu', 'bblp'])
		: '(Kamera unbekannt, Meldung verworfen)';
	console.error(`[${step}] camera=${id ?? '?'} failed: ${detail}`);
	return `${step} fehlgeschlagen – Details im Server-Log`;
}

// isSameOrigin lives in a module without db access (udm-ssh, settings routes).
export { isSameOrigin } from '$lib/server/same-origin';

// secretSpellings/redactSecrets live in a module without db access.
export { secretSpellings, redactSecrets } from '$lib/server/redact';
