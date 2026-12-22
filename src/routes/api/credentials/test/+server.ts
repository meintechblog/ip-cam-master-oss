import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { db } from '$lib/server/db/client';
import { credentials } from '$lib/server/db/schema';
import { decrypt } from '$lib/server/services/crypto';
import { basicStatus, isPrivateAddress, isValidHost, PRIVATE_ONLY_ERROR } from '$lib/server/camera-http';
import { forbiddenJson, isSameOrigin } from '$lib/server/same-origin';
import { SAVED_LOGIN_NEEDS_AUTH, savedLoginsAllowed } from '$lib/server/services/credential-ref';

/**
 * Try saved credentials against a camera IP.
 * Accepts optional `cameraType` hint to prioritize matching credentials.
 * Credentials whose name contains the camera type keyword are tried first,
 * reducing failed auth attempts that can lock out devices (e.g. Loxone Intercom).
 */
export const POST: RequestHandler = async ({ request, url, locals }) => {
	if (!isSameOrigin(request, url)) return forbiddenJson({ success: false, error: 'Nicht erlaubt' }); // no-store
	// saved logins are only used in a request with a login; without one the
	// wizard falls back to typing.
	if (!savedLoginsAllowed(locals)) return forbiddenJson({ success: false, error: SAVED_LOGIN_NEEDS_AUTH });
	let body: Record<string, unknown>;
	try {
		body = await request.json();
	} catch {
		return json({ success: false, error: 'Ungültige Daten' }, { status: 400 }); // no 500
	}
	const ip = body?.ip;
	const cameraType = typeof body?.cameraType === 'string' ? body.cameraType : undefined;
	if (!ip) return json({ success: false, error: 'IP erforderlich' }, { status: 400 });

	if (!isValidHost(ip)) return json({ success: false, error: 'Invalid IP or hostname' }, { status: 400 });
	// every login tried here is a saved one, so only private IP literals.
	if (!isPrivateAddress(ip)) return json({ success: false, error: PRIVATE_ONLY_ERROR }, { status: 400 });

	// Bambu rows hold an access code, not a camera login.
	const allRows = (db.select().from(credentials).all() as any[]).filter(
		(r) => (r.type || 'mobotix') === 'mobotix'
	);

	// Sort: matching type first (by name keyword), then by priority
	const rows = allRows.sort((a, b) => {
		const aMatch = typeMatchScore(a.name, cameraType);
		const bMatch = typeMatchScore(b.name, cameraType);
		if (aMatch !== bMatch) return bMatch - aMatch; // higher score first
		return a.priority - b.priority;
	});

	// Pick endpoints based on camera type hint — avoids unnecessary requests
	let endpoints: string[];
	if (cameraType === 'loxone') {
		endpoints = ['/mjpg/video.mjpg'];
	} else if (cameraType === 'mobotix' || cameraType === 'mobotix-onvif') {
		endpoints = ['/record/current.jpg'];
	} else {
		endpoints = ['/record/current.jpg', '/mjpg/video.mjpg'];
	}

	for (const row of rows) {
		try {
			const password = decrypt(row.password);
			for (const endpoint of endpoints) {
				try {
					// MJPEG streams never complete — use longer max-time to allow slow devices
					// (Loxone Intercom can take 5-8s to return HTTP headers)
					const isMjpeg = endpoint.includes('mjpg');
					const maxTime = isMjpeg ? 10 : 3;
					let stdout = '';
					try {
						stdout = await basicStatus(ip, endpoint, row.username, password, maxTime * 1000);
					} catch { /* try next endpoint */ }
					const code = stdout.trim();
					if (code === '200' || code === '206') {
						// id instead of the secret; callers send credentialId on.
						return json({
							success: true,
							credentialId: row.id,
							name: row.name,
							username: row.username
						});
					}
				} catch { /* try next endpoint */ }
			}
		} catch {
			// Decryption failed, try next credential
		}
	}

	// Live test failed — fallback: return best matching credential by type without testing
	// This handles lockout situations where the camera blocks auth attempts
	if (cameraType) {
		const bestMatch = rows.find(r => typeMatchScore(r.name, cameraType) > 0);
		if (bestMatch) {
			try {
				decrypt(bestMatch.password); // only proves the row is readable
				return json({
					success: true,
					credentialId: bestMatch.id,
					name: bestMatch.name,
					username: bestMatch.username,
					untested: true
				});
			} catch { /* decryption failed */ }
		}
	}

	return json({ success: false, message: 'Kein gespeichertes Login hat funktioniert' });
};

/** Score how well a credential name matches a camera type (higher = better match) */
function typeMatchScore(credentialName: string, cameraType?: string): number {
	if (!cameraType) return 0;
	const name = credentialName.toLowerCase();
	const type = cameraType.toLowerCase();

	// Direct keyword match
	if (type.includes('loxone') && name.includes('loxone')) return 2;
	if (type.includes('mobotix') && name.includes('mobotix')) return 2;

	// Inverse penalty: wrong type in name
	if (type.includes('loxone') && name.includes('mobotix')) return -1;
	if (type.includes('mobotix') && name.includes('loxone')) return -1;

	return 0;
}
