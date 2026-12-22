import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { db } from '$lib/server/db/client';
import { cameras } from '$lib/server/db/schema';
import { eq } from 'drizzle-orm';
import { encrypt, decrypt } from '$lib/server/services/crypto';
import { removeBambuSubscriber, addBambuSubscriber } from '$lib/server/services/bambu-mqtt';
import { refreshContainerSetup } from '$lib/server/services/onboarding';
import { forgetSetupExposure } from '$lib/server/services/setup-exposure';

/**
 * PATCH /api/cameras/:id/bambu-credentials
 *
 * Updates the Bambu printer access code, refreshes the container's setup
 * with it (restarting go2rtc only if it runs), and reconnects the MQTT
 * subscriber with new credentials.
 */
export const PATCH: RequestHandler = async ({ params, request }) => {
	const cameraId = parseInt(params.id);
	const { accessCode } = (await request.json().catch(() => ({}))) as { accessCode?: unknown };

	if (!accessCode || typeof accessCode !== 'string' || accessCode.length < 4) {
		return json({ success: false, error: 'Access Code erforderlich (mind. 4 Zeichen)' }, { status: 400 });
	}

	const camera = db.select().from(cameras).where(eq(cameras.id, cameraId)).get() as any;
	if (!camera) {
		return json({ success: false, error: 'Kamera nicht gefunden' }, { status: 404 });
	}
	if (camera.cameraType !== 'bambu') {
		return json({ success: false, error: 'Nur fuer Bambu-Kameras' }, { status: 400 });
	}

	// 1. Save encrypted access code to DB
	db.update(cameras)
		.set({
			accessCode: encrypt(accessCode),
			updatedAt: new Date().toISOString()
		})
		.where(eq(cameras.id, cameraId))
		.run();

	// 2. Refresh the container (if one exists) with the new code. The whole setup, not
	//    only go2rtc.yaml, so the ONVIF server gets the current setup as well.
	//    Non-fatal (the code is stored), but reported: until the container is
	//    updated, it still uses the old code. The log line carries no error
	//    text, which could echo configuration.
	let containerUpdated: boolean | null = null;
	if (camera.containerIp && camera.vmid) {
		try {
			await refreshContainerSetup(cameraId);
			forgetSetupExposure(cameraId);
			containerUpdated = true;
		} catch (err) {
			containerUpdated = false;
			console.error(
				`[bambu-credentials] go2rtc config refresh failed for cam=${cameraId} (${err instanceof Error ? err.name : 'Error'})`
			);
		}
	}

	// 3. Reconnect MQTT subscriber with new credentials
	removeBambuSubscriber(cameraId);
	try {
		await addBambuSubscriber(cameraId);
	} catch (err) {
		// name only, the message could carry the connect URL.
		console.error(`[bambu-credentials] MQTT reconnect error for cam=${cameraId} (${err instanceof Error ? err.name : 'Error'})`);
	}

	if (containerUpdated === false) {
		return json({
			success: true,
			containerUpdated: false,
			warning: 'Access Code gespeichert, Container noch nicht aktualisiert – Kamera-Einrichtung erneut ausführen'
		});
	}
	return json({ success: true });
};
