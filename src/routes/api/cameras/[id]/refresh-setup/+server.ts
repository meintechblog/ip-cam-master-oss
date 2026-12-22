import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { db } from '$lib/server/db/client';
import { cameras } from '$lib/server/db/schema';
import { eq } from 'drizzle-orm';
import { refreshContainerSetup, BAMBU_ADOPTION_USERNAME } from '$lib/server/services/onboarding';
import { cameraSecrets, redactSecrets } from '$lib/server/services/credential-ref';
import { forgetSetupExposure } from '$lib/server/services/setup-exposure';
import { forbiddenJson, isSameOrigin } from '$lib/server/same-origin';

/** One run per camera; a second click must not write the same files in parallel. */
const running = new Set<number>();

/** Brings the camera's container to the configuration of this app version. */
export const POST: RequestHandler = async ({ params, request, url }) => {
	if (!isSameOrigin(request, url)) return forbiddenJson({ success: false, error: 'Nicht erlaubt' });

	const cameraId = parseInt(params.id);
	if (!Number.isFinite(cameraId)) {
		return json({ success: false, error: 'Ungültige Kamera-ID' }, { status: 400 });
	}
	const camera = db.select().from(cameras).where(eq(cameras.id, cameraId)).get();
	if (!camera) return json({ success: false, error: 'Kamera nicht gefunden' }, { status: 404 });
	if (!camera.vmid || !camera.containerIp) {
		return json({ success: false, error: 'Kamera hat keinen Container' }, { status: 400 });
	}
	if (running.has(cameraId)) {
		return json({ success: false, error: 'Einrichtung läuft bereits' }, { status: 409 });
	}

	running.add(cameraId);
	try {
		await refreshContainerSetup(cameraId);
		forgetSetupExposure(cameraId);
		return json({ success: true });
	} catch (err) {
		const message = redactSecrets(
			err instanceof Error ? err.message : String(err),
			cameraSecrets(camera),
			[camera.username, BAMBU_ADOPTION_USERNAME, 'bblp', camera.serialNumber ?? ''].filter(Boolean)
		);
		return json({ success: false, error: `Neu einrichten fehlgeschlagen: ${message}` }, { status: 500 });
	} finally {
		running.delete(cameraId);
	}
};
