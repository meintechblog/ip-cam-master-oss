import type { RequestHandler } from './$types';
import { basicFetch, isValidHost, PRIVATE_ONLY_ERROR } from '$lib/server/camera-http';
import { firstJpeg } from '$lib/server/mjpeg';
import { redactSecrets, resolveBasicCredential } from '$lib/server/services/credential-ref';
import { forbiddenJson, isSameOrigin } from '$lib/server/same-origin';

export const POST: RequestHandler = async ({ request, url, locals }) => {
	if (!isSameOrigin(request, url))
		return forbiddenJson({ error: 'Nicht erlaubt' }); // no-store
	const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
	const { ip, cameraType } = body as { ip?: string; cameraType?: string };
	// typed login or saved login by credentialId (resolved here).
	const cred = resolveBasicCredential(body, ip, locals); // saved login only for a private IP

	if (!isValidHost(ip) || !cred.ok) {
		const error = isValidHost(ip) && !cred.ok && cred.error === PRIVATE_ONLY_ERROR ? cred.error : 'IP, username and password required';
		return new Response(JSON.stringify({ error }), {
			status: 400,
			headers: { 'Content-Type': 'application/json' }
		});
	}
	const { username, password } = cred;

	try {
		if (cameraType === 'loxone') {
			const res = await basicFetch(ip, '/mjpg/video.mjpg', username, password, 10000);
			if (!res.ok) {
				await res.body?.cancel();
				throw new Error(`Camera returned ${res.status}`);
			}
			const jpegBuffer = await firstJpeg(res);
			return new Response(jpegBuffer, {
				headers: { 'Content-Type': 'image/jpeg', 'Cache-Control': 'no-cache' }
			});
		}

		// Mobotix: direct JPEG snapshot URL
		const res = await basicFetch(ip, '/record/current.jpg', username, password, 5000);

		if (!res.ok) {
			await res.body?.cancel();
			return new Response(JSON.stringify({ error: `Camera returned ${res.status}` }), {
				status: 502,
				headers: { 'Content-Type': 'application/json' }
			});
		}

		const imageBuffer = await res.arrayBuffer();
		return new Response(imageBuffer, {
			headers: { 'Content-Type': 'image/jpeg', 'Cache-Control': 'no-cache' }
		});
	} catch (err) {
		return new Response(
			JSON.stringify({ error: redactSecrets(err instanceof Error ? err.message : 'Snapshot failed', [password], [username]) }),
			{ status: 500, headers: { 'Content-Type': 'application/json' } }
		);
	}
};
