import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { getSettingsForClient, saveSettingsFromClient } from '$lib/server/services/settings';
import { validateProxmoxConnection } from '$lib/server/services/proxmox';
import { forbiddenJson, isSameOrigin, isTrustedRead } from '$lib/server/same-origin';

/**
 * behind the login like every /api
 * route (no longer in PUBLIC_PATHS). Answers carry no secret: GET gives the
 * plain values plus `secretsSet` (bool per secret key), PUT answers with the
 * saved key names only. PUT needs the same origin (Origin + Sec-Fetch-Site)
 * and writes only CLIENT_WRITABLE_KEYS, all or nothing.
 */
const NO_STORE = { 'Cache-Control': 'no-store', Pragma: 'no-cache' };

export const GET: RequestHandler = async ({ request }) => {
	// no Origin on a same-origin GET; the Host header must be the configured one (DNS rebinding).
	if (!isTrustedRead(request)) return forbiddenJson({ error: 'Nicht erlaubt' });
	const proxmox = await getSettingsForClient('proxmox_');
	const unifi = await getSettingsForClient('unifi_');
	return json(
		{
			proxmox: proxmox.values,
			unifi: unifi.values,
			secretsSet: { ...proxmox.secretsSet, ...unifi.secretsSet }
		},
		{ headers: NO_STORE }
	);
};

export const PUT: RequestHandler = async ({ request, url }) => {
	if (!isSameOrigin(request, url)) {
		return json({ saved: false, error: 'Nicht erlaubt' }, { status: 403, headers: NO_STORE });
	}
	let body: unknown;
	try {
		body = await request.json();
	} catch {
		return json({ saved: false, error: 'Ungültige Daten' }, { status: 400, headers: NO_STORE });
	}
	const result = await saveSettingsFromClient(body);
	if (!result.ok) {
		return json({ saved: false, error: result.error }, { status: 400, headers: NO_STORE });
	}

	// Auto-validate Proxmox connection if any proxmox settings were saved (D-06)
	let validation;
	if (result.keys.some((key) => key.startsWith('proxmox_'))) {
		validation = await validateProxmoxConnection();
	}
	// `cleared`: secrets dropped because their host changed.
	return json({ saved: true, keys: result.keys, cleared: result.cleared, validation }, { headers: NO_STORE });
};
