import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { db } from '$lib/server/db/client';
import { cameras } from '$lib/server/db/schema';
import { eq } from 'drizzle-orm';
import { decrypt } from '$lib/server/services/crypto';
import { BAMBU_ADOPTION_USERNAME } from '$lib/server/services/onboarding';
import { isSameOrigin } from '$lib/server/services/credential-ref';
import { isYoloMode } from '$lib/server/services/auth';

/**
 * The one route that hands out the
 * decrypted camera secret, for the UniFi Protect adoption dialog.
 *
 * - POST only, on an explicit click; session auth like every /api route
 *   (hooks.server.ts) = the same right as editing the login.
 * - Same-origin only: Origin must match the host (Sec-Fetch-Site, when sent,
 *   must be same-origin), otherwise 403.
 * - Cache-Control: no-store. The log line carries time and camera id only,
 *   never the value; error texts are fixed.
 */
const NO_STORE = { 'Cache-Control': 'no-store', Pragma: 'no-cache' };

export const POST: RequestHandler = async ({ params, request, url }) => {
	// Without a login (YOLO mode) any page that reaches the box could ask, e.g.
	// by DNS rebinding: no secret then.
	if (isYoloMode()) {
		return json({ error: 'Im Modus ohne Anmeldung nicht verfügbar' }, { status: 403, headers: NO_STORE });
	}
	if (!isSameOrigin(request, url)) {
		return json({ error: 'Nicht erlaubt' }, { status: 403, headers: NO_STORE });
	}
	const cameraId = parseInt(params.id);
	if (!Number.isFinite(cameraId)) return json({ error: 'Ungültige ID' }, { status: 400, headers: NO_STORE });
	const camera = db.select().from(cameras).where(eq(cameras.id, cameraId)).get();
	if (!camera) return json({ error: 'Kamera nicht gefunden' }, { status: 404, headers: NO_STORE });

	const isBambu = camera.cameraType === 'bambu';
	let password = '';
	try {
		const stored = isBambu ? camera.accessCode : camera.password;
		password = stored ? decrypt(stored) : '';
	} catch {
		return json({ error: 'Entschlüsselung fehlgeschlagen' }, { status: 500, headers: NO_STORE });
	}

	console.log(`[credentials] reveal camera=${cameraId} at=${new Date().toISOString()}`);
	return json(
		{ username: isBambu ? BAMBU_ADOPTION_USERNAME : camera.username, password },
		{ headers: NO_STORE }
	);
};
