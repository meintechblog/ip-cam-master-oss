import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { configureNginx } from '$lib/server/services/onboarding';
import { cameraErrorText } from '$lib/server/services/credential-ref';

export const POST: RequestHandler = async ({ request }) => {
	const { cameraId } = await request.json().catch(() => ({})); // invalid JSON → 400, not 500
	if (!cameraId) return json({ success: false, error: 'cameraId erforderlich' }, { status: 400 });

	try {
		await configureNginx(cameraId);
		return json({ success: true });
	} catch (err) {
		return json(
			{ success: false, error: cameraErrorText(err, cameraId, 'nginx-Konfiguration') /* fixed text, detail redacted in the log */ },
			{ status: 500 }
		);
	}
};
