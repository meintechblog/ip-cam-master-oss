import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { db } from '$lib/server/db/client';
import { cameras } from '$lib/server/db/schema';
import { encrypt } from '$lib/server/services/crypto';
import { eq } from 'drizzle-orm';
import { redactSecrets, resolveBasicCredential } from '$lib/server/services/credential-ref';
import { forbiddenJson, isSameOrigin } from '$lib/server/same-origin';

/**
 * Register a native ONVIF camera (no container needed).
 * Just saves to DB for monitoring/dashboard display.
 */
export const POST: RequestHandler = async ({ request, url, locals }) => {
	if (!isSameOrigin(request, url)) return forbiddenJson({ success: false, error: 'Nicht erlaubt' }); // no-store
	const body = (await request.json().catch(() => ({}))) as Record<string, any>;
	const { name, ip, cameraType } = body;

	if (!name || !ip) {
		return json({ success: false, error: 'Name und IP erforderlich' }, { status: 400 });
	}
	// typed login or saved login by credentialId (resolved here).
	const cred = resolveBasicCredential(body, ip, locals); // saved login only for a private IP
	if (!cred.ok) return json({ success: false, error: cred.error }, { status: cred.status });
	const { username, password } = cred;

	try {
		const encryptedPassword = encrypt(password);

		db.insert(cameras)
			.values({
				vmid: 0, // No container
				name,
				ip,
				username,
				password: encryptedPassword,
				cameraType: cameraType || 'mobotix-onvif',
				streamPath: '',
				width: 0,
				height: 0,
				fps: 0,
				bitrate: 0,
				streamName: '',
				containerIp: null,
				status: 'native-onvif'
			})
			.run();

		const inserted = db.select({ id: cameras.id }).from(cameras).where(eq(cameras.ip, ip)).get();
		return json({ success: true, cameraId: inserted?.id ?? 0 });
	} catch (err) {
		return json(
			{ success: false, error: redactSecrets(err instanceof Error ? err.message : String(err), [password], [username]) },
			{ status: 500 }
		);
	}
};
