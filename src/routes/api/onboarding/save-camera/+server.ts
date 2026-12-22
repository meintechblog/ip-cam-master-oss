import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { saveCameraRecord } from '$lib/server/services/onboarding';
import { db } from '$lib/server/db/client';
import { cameras } from '$lib/server/db/schema';
import { eq } from 'drizzle-orm';
import { redactSecrets, resolveBasicCredential } from '$lib/server/services/credential-ref';
import { forbiddenJson, isSameOrigin } from '$lib/server/same-origin';

export const POST: RequestHandler = async ({ request, url, locals }) => {
	if (!isSameOrigin(request, url)) return forbiddenJson({ success: false, error: 'Nicht erlaubt' }); // no-store
	const body = (await request.json().catch(() => ({}))) as Record<string, any>;
	const { name, ip, width, height, fps, bitrate, vmid, cameraType } = body;

	if (!name || !ip || !vmid) {
		return json(
			{ success: false, error: 'Name, IP und VMID erforderlich' },
			{ status: 400 }
		);
	}
	// typed login or saved login by credentialId (resolved here).
	const cred = resolveBasicCredential(body, ip, locals); // saved login only for a private IP
	if (!cred.ok) return json({ success: false, error: cred.error }, { status: cred.status });
	const { username, password } = cred;

	// Check for existing camera with same IP
	const existing = db.select().from(cameras).where(eq(cameras.ip, ip)).get() as any;
	if (existing) {
		return json({ success: true, cameraId: existing.id });
	}

	try {
		const cameraId = await saveCameraRecord({
			name,
			ip,
			username,
			password,
			cameraType: cameraType || 'mobotix',
			streamPath: cameraType === 'loxone' ? '/mjpg/video.mjpg' : '/stream0/mobotix.mjpeg',
			width: width || 1280,
			height: height || 720,
			fps: fps || 20,
			bitrate: bitrate || 2000,
			vmid
		});

		return json({ success: true, cameraId });
	} catch (err) {
		return json(
			{ success: false, error: redactSecrets(err instanceof Error ? err.message : String(err), [password], [username]) },
			{ status: 500 }
		);
	}
};
