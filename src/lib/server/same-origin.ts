/**
 * CSRF guard for routes that reveal or use stored secrets: Origin must be
 * present and equal the request origin; a Sec-Fetch-Site header, when sent,
 * must be same-origin. The request origin is the configured ORIGIN of the
 * service (install.sh writes it); there is no fallback to the Host header,
 * which a DNS-rebinding page controls.
 *
 * The configured ORIGIN is read here as well: without it
 * adapter-node derives url.origin from the Host header, so the check fails
 * closed instead of silently trusting that header. `vite dev` therefore needs
 * ORIGIN in the environment for these routes.
 */
import { allowedHosts, isLoopbackHost, normalizeHost } from '$lib/server/host-guard';

/**
 * Cache headers for every answer of a route guarded by isSameOrigin, the 403
 * included: no proxy or browser cache keeps it.
 */
export const NO_STORE = { 'Cache-Control': 'no-store', Pragma: 'no-cache' } as const;

/** The 403 of a route guarded by isSameOrigin, never cached. */
export function forbiddenJson(body: Record<string, unknown>): Response {
	return new Response(JSON.stringify(body), {
		status: 403,
		headers: { 'Content-Type': 'application/json', ...NO_STORE }
	});
}

/**
 * Guard for GET routes that hand out configuration or the whole database. Browsers send no Origin on a same-origin GET, so
 * isSameOrigin does not fit; a DNS-rebinding page, however, reaches the box
 * under its own host name, which arrives in the Host header (its fetch is
 * same-origin from the browser's view). The Host header must therefore name
 * the box: the host of the configured ORIGIN or an ALLOWED_HOSTS entry,
 * and Sec-Fetch-Site, when sent, must be
 * same-origin or none (link in the app, typed address). Fails closed without
 * ORIGIN, like isSameOrigin.
 */
export function isTrustedRead(request: Request): boolean {
	const site = request.headers.get('sec-fetch-site');
	if (site && site !== 'same-origin' && site !== 'none') return false;
	const scheme = configuredScheme();
	if (!scheme) return false;
	return isBoxHost(normalizeHost(request.headers.get('host'), scheme));
}

/**
 * the box answers under ORIGIN and under the
 * addresses of ALLOWED_HOSTS (host guard). An Origin header counts as the box
 * when it names one of them with the scheme of ORIGIN; the full origin
 * (scheme + host + port) is compared. Loopback names count
 * only when ORIGIN itself names them. url is no longer compared: adapter-node
 * takes it from ORIGIN, so it would refuse every alternative address.
 */
export function isSameOrigin(request: Request, _url?: URL): boolean {
	const site = request.headers.get('sec-fetch-site');
	if (site && site !== 'same-origin') return false;
	const origin = request.headers.get('origin');
	const scheme = configuredScheme();
	if (!origin || !scheme) return false;
	let o: URL;
	try {
		o = new URL(origin);
	} catch {
		return false;
	}
	if (o.protocol !== scheme || o.origin === 'null') return false;
	return isBoxHost(normalizeHost(o.host, scheme));
}

function configuredScheme(): 'http:' | 'https:' | null {
	try {
		const p = new URL(process.env.ORIGIN ?? '').protocol;
		return p === 'http:' || p === 'https:' ? p : null;
	} catch {
		return null;
	}
}

function isBoxHost(host: string | null): boolean {
	if (!host) return false;
	const allowed = allowedHosts(process.env);
	if (!allowed.has(host)) return false;
	if (!isLoopbackHost(host)) return true;
	const scheme = configuredScheme();
	return scheme !== null && normalizeHost(new URL(process.env.ORIGIN as string).host, scheme) === host;
}
