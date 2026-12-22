import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { db } from '$lib/server/db/client';
import { cameras } from '$lib/server/db/schema';
import { eq } from 'drizzle-orm';
import { decrypt } from '$lib/server/services/crypto';
import { basicText, isValidHost } from '$lib/server/camera-http';

import { probeRtsp } from '$lib/server/camera-probe';

// In-memory cache per camera (avoid hammering the camera)
const cache = new Map<number, { data: any; ts: number }>();
const CACHE_TTL = 15000; // 15 seconds

export const GET: RequestHandler = async ({ params }) => {
	const cameraId = parseInt(params.id);

	// Return cached result if fresh
	const cached = cache.get(cameraId);
	if (cached && Date.now() - cached.ts < CACHE_TTL) {
		return json(cached.data);
	}

	const camera = db.select().from(cameras).where(eq(cameras.id, cameraId)).get() as any;
	if (!camera) return json({ error: 'Camera not found' }, { status: 404 });

	if (!isValidHost(camera.ip)) return json({ error: 'Invalid IP or hostname' }, { status: 400 });

	let liveFps: number | null = null;
	let maxFps: number | null = null;
	let cameraModel: string | null = null;
	let firmwareVersion: string | null = null;
	let codec: string | null = null;

	try {
		const password = decrypt(camera.password);

		// Read model and firmware before opening the RTSP connection.
		try {
			const html = await basicText(camera.ip, '/admin/version', camera.username, password);
			const tdMatches = html.match(/<td[^>]*>(.*?)<\/td>/gs) || [];
			const tdTexts = tdMatches.map((td: string) => td.replace(/<[^>]+>/g, '').trim()).filter(Boolean);
			if (tdTexts.length > 0 && tdTexts[0].includes('MOBOTIX')) {
				cameraModel = tdTexts[0];
			}
			const fwEntry = tdTexts.find((t: string) => t.startsWith('MX-V'));
			if (fwEntry) firmwareVersion = fwEntry;
		} catch { /* camera HTTP not reachable */ }

		// SDP reports the advertised frame rate without decoding video frames.
		try {
			const probe = await probeRtsp(camera.ip, camera.streamPath || '/stream0/mobotix.mjpeg', camera.username, password);
			liveFps = probe.fps;
		} catch { /* Keep the existing nullable probe response on failure. */ }

		// Configured FPS
		maxFps = camera.fps;
		// ONVIF-capable cameras support H.264, others use MxPEG (MJPEG)
		if (camera.cameraType === 'mobotix-onvif') {
			codec = 'H.264 (ONVIF)';
		} else {
			codec = 'MxPEG (MJPEG)';
		}
	} catch {
		// Decryption failed
	}

	const result = { liveFps, maxFps: maxFps || camera.fps, configuredFps: camera.fps, cameraModel, firmwareVersion, codec };
	cache.set(cameraId, { data: result, ts: Date.now() });
	return json(result);
};
