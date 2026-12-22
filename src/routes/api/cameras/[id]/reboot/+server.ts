import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { db } from '$lib/server/db/client';
import { cameras } from '$lib/server/db/schema';
import { eq } from 'drizzle-orm';
import { decrypt } from '$lib/server/services/crypto';
import { basicStatus, basicText, isValidHost } from '$lib/server/camera-http';

export const POST: RequestHandler = async ({ params }) => {
	const cameraId = parseInt(params.id);
	const camera = db.select().from(cameras).where(eq(cameras.id, cameraId)).get() as any;

	if (!camera) {
		return json({ success: false, error: 'Kamera nicht gefunden' }, { status: 404 });
	}

	if (!isValidHost(camera.ip)) return json({ success: false, error: 'Invalid IP or hostname' }, { status: 400 });

	try {
		const password = decrypt(camera.password);

		if (camera.camera_type === 'loxone') {
			// Loxone Intercom reboot via /dev/sys/reboot
			const stdout = await basicText(camera.ip, '/dev/sys/reboot', camera.username, password, 5000);

			if (stdout.includes('reboot')) {
				return json({ success: true });
			}
			return json({ success: false, error: 'Intercom-Neustart fehlgeschlagen' });
		}

		// Mobotix reboot via HTTP API
		const stdout = await basicText(camera.ip, '/admin/rcontrol?action=reboot', camera.username, password, 5000);

		if (stdout.includes('OK') || stdout.includes('Reboot')) {
			return json({ success: true });
		}

		// Fallback endpoint
		const stdout2 = await basicStatus(camera.ip, '/control/rcontrol?action=reboot', camera.username, password, 5000);

		if (stdout2.trim() === '200') {
			return json({ success: true });
		}

		return json({ success: false, error: 'Kamera-Neustart fehlgeschlagen' });
	} catch {
		return json({ success: false, error: 'Verbindung zur Kamera fehlgeschlagen' }, { status: 500 });
	}
};
