import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { getSetting, settingsErrorText } from '$lib/server/services/settings';
import { isSameOrigin } from '$lib/server/same-origin';
import { settingsHost } from '$lib/server/camera-http';

const NO_STORE = { 'Cache-Control': 'no-store', Pragma: 'no-cache' };
const answer = (body: Record<string, unknown>, status = 200) => json(body, { status, headers: NO_STORE });

/**
 * POST — test UniFi Protect API connectivity.
 * same origin only, no-store, fixed error texts.
 * The password field stays empty in the browser when one is stored; an empty
 * password then means the stored one — but only for the stored host, so the
 * saved login is never sent to a host typed into this request.
 */
export const POST: RequestHandler = async ({ request, url }) => {
	if (!isSameOrigin(request, url)) return answer({ success: false, error: 'Nicht erlaubt' }, 403);
	let body: Record<string, unknown>;
	try {
		body = await request.json();
	} catch {
		return answer({ success: false, error: 'Ungültige Daten' }, 400);
	}
	const host = typeof body?.host === 'string' ? body.host.trim() : '';
	const username = typeof body?.username === 'string' ? body.username : '';
	let password = typeof body?.password === 'string' ? body.password : '';
	if (!password && host) {
		const storedHost = await getSetting('unifi_host');
		if (storedHost && storedHost.trim() === host) password = (await getSetting('unifi_password')) ?? '';
	}
	if (!host || !username || !password) {
		return answer({ success: false, error: 'Host, Username und Password erforderlich.' }, 400);
	}
	// host only as IP/host name with optional port, no path, '?' or '@'.
	// an IPv6 literal without brackets passes settingsHost but is
	// no valid URL; refuse it here with the same 400, before any request.
	try {
		settingsHost(host);
		new URL(`https://${host}/api/auth/login`);
	} catch {
		return answer({ success: false, error: 'Ungültige Host-Adresse.' }, 400);
	}

	let session = '';
	try {
		// UniFi OS login to get a session cookie
		const loginRes = await fetch(`https://${host}/api/auth/login`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ username, password }),
			// never follow a redirect (a 307/308 would send the body,
			// password included, to the new target).
			redirect: 'manual',
			signal: AbortSignal.timeout(10000)
		});

		if (!loginRes.ok) {
			if (loginRes.status === 401) {
				return answer({ success: false, error: 'Login fehlgeschlagen — Username oder Password falsch.' });
			}
			return answer({ success: false, error: `UniFi OS antwortet mit HTTP ${loginRes.status}` });
		}

		// Extract session cookie
		const cookies = loginRes.headers.getSetCookie?.() || [];
		const tokenCookie = cookies.find((c) => c.startsWith('TOKEN='));
		if (!tokenCookie) {
			return answer({ success: false, error: 'Login erfolgreich, aber kein Session-Token erhalten.' });
		}

		session = tokenCookie.split(';')[0];

		// Test Protect API access
		const protectRes = await fetch(`https://${host}/proxy/protect/api/bootstrap`, {
			headers: { Cookie: session },
			redirect: 'manual',
			signal: AbortSignal.timeout(10000)
		});

		if (protectRes.ok) {
			const data = await protectRes.json();
			const name = typeof data?.nvr?.name === 'string' ? data.nvr.name : 'UniFi Protect';
			return answer({ success: true, name });
		}

		return answer({ success: false, error: `Protect API antwortet mit HTTP ${protectRes.status}` });
	} catch (err) {
		// Fixed texts only: a fetch error can quote the request.
		const cause = err instanceof Error ? (err as { cause?: unknown }).cause : undefined;
		const message = err instanceof Error ? `${err.message} ${String(cause ?? '')}` : '';
		// the cause goes to the server log, without password and session cookie.
		const { code, message: reason } = (cause ?? {}) as { code?: unknown; message?: unknown };
		const why = [code, reason].filter(Boolean).join(' ');
		settingsErrorText(
			err instanceof Error ? `${err.name}: ${err.message}${why && ` (${why})`}` : err,
			'UniFi-Test',
			[password, session.slice('TOKEN='.length)]
		);
		if (message.includes('fetch failed') || message.includes('ECONNREFUSED') || message.includes('ENOTFOUND')) {
			return answer({ success: false, error: 'Host nicht erreichbar.' });
		}
		if (message.includes('self-signed') || message.includes('certificate')) {
			return answer({ success: false, error: 'SSL-Zertifikatsfehler — ist der Host korrekt?' });
		}
		if (message.includes('timeout') || message.includes('aborted')) {
			return answer({ success: false, error: 'Zeitüberschreitung beim Verbinden.' });
		}
		return answer({ success: false, error: 'Verbindung fehlgeschlagen.' });
	}
};
