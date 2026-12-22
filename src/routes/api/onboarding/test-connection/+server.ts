import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { testMobotixConnection } from '$lib/server/services/onboarding';
import { basicStatus, isValidHost } from '$lib/server/camera-http';
import { redactSecrets, resolveBasicCredential } from '$lib/server/services/credential-ref';
import { forbiddenJson, isSameOrigin } from '$lib/server/same-origin';

export const POST: RequestHandler = async ({ request, url, locals }) => {
	if (!isSameOrigin(request, url)) return forbiddenJson({ success: false, error: 'Nicht erlaubt' }); // no-store
	const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
	const ip = typeof body.ip === 'string' ? body.ip : '';
	const cameraType = body.cameraType;
	if (!ip) return json({ success: false, error: 'IP erforderlich' }, { status: 400 });
	if (!isValidHost(ip)) return json({ success: false, error: 'Invalid IP or hostname' }, { status: 400 });

	// typed login or saved login by credentialId (resolved here).
	const cred = resolveBasicCredential(body, ip, locals); // saved login only for a private IP
	if (!cred.ok) return json({ success: false, error: cred.error }, { status: cred.status });
	const { username, password } = cred;
	const clean = (text: string) => redactSecrets(text, [password], [username]);

	try {
		if (cameraType === 'loxone') {
			// Only the status is needed; cancel the MJPEG body immediately.
			let code = '000';
			try {
				code = await basicStatus(ip, '/mjpg/video.mjpg', username, password, 10000);
			} catch { /* retain timeout status */ }
			if (code === '200') {
				return json({
					success: true,
					resolution: '1280x720',
					fps: 20,
					streamPath: '/mjpg/video.mjpg'
				});
			} else if (code === '401') {
				return json({
					success: false,
					error: 'Authentifizierung fehlgeschlagen. Mögliche Ursachen: (1) Passwort falsch, oder (2) Intercom ist bereits mit einem anderen System verbunden (Loxone Miniserver, anderer Rekorder) — die Intercom erlaubt nur eine aktive Video-Verbindung gleichzeitig. Trenne die bestehende Verbindung und probiere es erneut.'
				});
			}
			return json({ success: false, error: `Intercom nicht erreichbar (HTTP ${code})` });
		}

		// Mobotix: test via RTSP
		const result = await testMobotixConnection(ip, username, password);
		if (result.error) result.error = clean(result.error);
		return json(result);
	} catch (err) {
		return json({ success: false, error: clean(err instanceof Error ? err.message : String(err)) }, { status: 500 });
	}
};
