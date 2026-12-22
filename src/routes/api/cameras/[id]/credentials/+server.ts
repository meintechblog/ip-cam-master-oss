import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { db } from '$lib/server/db/client';
import { cameras } from '$lib/server/db/schema';
import { eq } from 'drizzle-orm';
import { encrypt, decrypt } from '$lib/server/services/crypto';
import { BAMBU_ADOPTION_USERNAME } from '$lib/server/services/onboarding';
import { basicStatus, isValidHost } from '$lib/server/camera-http';

/**
 * Login used for UniFi Protect adoption, WITHOUT the secret.
 * Mobotix/Loxone: the camera's HTTP login. Bambu: fixed short username, the
 * access code is the secret. The secret itself is only returned by
 * POST ./reveal on an explicit click.
 */
export const GET: RequestHandler = async ({ params }) => {
	const cameraId = parseInt(params.id);
	const camera = db.select().from(cameras).where(eq(cameras.id, cameraId)).get();
	if (!camera) {
		return json({ error: 'Kamera nicht gefunden' }, { status: 404 });
	}
	const isBambu = camera.cameraType === 'bambu';
	return json({
		username: isBambu ? BAMBU_ADOPTION_USERNAME : camera.username,
		hasPassword: Boolean(isBambu ? camera.accessCode : camera.password),
		rtspAuthEnabled: Boolean(camera.rtspAuthEnabled),
		cameraType: camera.cameraType
	});
};

/**
 * Change the camera login. An empty password keeps the stored one; the
 * dialog never receives it; `clearPassword: true` removes it
 * explicitly. Error texts are fixed and never quote the password.
 */
export const PUT: RequestHandler = async ({ params, request }) => {
	const cameraId = parseInt(params.id);
	const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
	const username = typeof body.username === 'string' ? body.username : '';
	const newPassword = typeof body.password === 'string' ? body.password : '';
	const clearPassword = body.clearPassword === true;
	const test = Boolean(body.test);

	if (!username) {
		return json({ success: false, error: 'Benutzername erforderlich' }, { status: 400 });
	}
	if (clearPassword && newPassword) {
		return json({ success: false, error: 'Neues Passwort und Löschen schließen sich aus' }, { status: 400 });
	}

	const camera = db.select().from(cameras).where(eq(cameras.id, cameraId)).get() as any;
	if (!camera) {
		return json({ success: false, error: 'Kamera nicht gefunden' }, { status: 404 });
	}

	if (!isValidHost(camera.ip)) return json({ success: false, error: 'Invalid IP or hostname' }, { status: 400 });

	let password = newPassword;
	if (!password && !clearPassword) {
		try {
			password = camera.password ? decrypt(camera.password) : '';
		} catch {
			return json({ success: false, error: 'Gespeichertes Passwort nicht lesbar' }, { status: 500 });
		}
		if (!password) {
			return json({ success: false, error: 'Passwort erforderlich' }, { status: 400 });
		}
	}

	// Test credentials if requested (not when the password is being removed)
	if (test && !clearPassword) {
		const type = camera.cameraType ?? camera.camera_type;
		const endpoint = type === 'loxone' ? '/mjpg/video.mjpg' : '/record/current.jpg';
		const maxTime = type === 'loxone' ? 10 : 3;
		let code = '';
		try {
			code = (await basicStatus(camera.ip, endpoint, username, password, maxTime * 1000)).trim();
		} catch {
			code = '';
		}
		if (code !== '200' && code !== '206') {
			return json({ success: false, error: `Zugangsdaten ungueltig (HTTP ${/^\d{3}$/.test(code) ? code : 'timeout'})` });
		}
	}

	const set: Record<string, unknown> = { username, updatedAt: new Date().toISOString() };
	if (clearPassword) set.password = '';
	else if (newPassword) set.password = encrypt(newPassword);
	db.update(cameras).set(set).where(eq(cameras.id, cameraId)).run();

	return json({ success: true });
};
