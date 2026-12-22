import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { configureOnvif } from '$lib/server/services/onboarding';
import { cameraErrorText } from '$lib/server/services/credential-ref';

export const POST: RequestHandler = async ({ request }) => {
	const { cameraId, skipInstall } = await request.json().catch(() => ({})); // invalid JSON → 400, not 500
	if (!cameraId) return json({ success: false, error: 'cameraId erforderlich' }, { status: 400 });

	try {
		await configureOnvif(cameraId, skipInstall === true);
		return json({ success: true });
	} catch (err) {
		return json(
			{ success: false, error: cameraErrorText(err, cameraId, 'ONVIF-Konfiguration') /* fixed text, detail redacted in the log */ },
			{ status: 500 }
		);
	}
};
