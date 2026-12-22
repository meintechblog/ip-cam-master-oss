/**
 * Host checks against DNS rebinding and spoofed loopback.
 *
 * every request (all paths and methods, pages, __data.json and SSE
 * included) must name an allowed host in its Host header: the host of the
 * configured ORIGIN or one of ALLOWED_HOSTS (comma-separated, for clients that
 * reach the box under another name or behind a proxy rewriting the host). A
 * DNS-rebinding page reaches the box under its own host name, so its requests
 * end here. Loopback is allowed only when the Host header names loopback AND
 * the socket address is loopback (update.sh health check and drain).
 * X-Forwarded-Host is never trusted.
 *
 * privileged loopback routes (update run, rollback ack, drain) check the
 * socket address, not only the Host header a LAN client can set freely.
 */

const LOOPBACK_NAMES = new Set(['localhost', '127.0.0.1', '[::1]']);
const PROXY_HEADERS = ['forwarded', 'x-forwarded-for', 'x-forwarded-host', 'x-real-ip', 'via'];

/** Socket address of the peer is loopback (IPv4 127/8, IPv6 ::1, IPv4-mapped). */
export function isLoopbackAddress(address: string | null | undefined): boolean {
	if (!address) return false;
	const a = address.toLowerCase();
	if (a === '::1') return true;
	const v4 = a.startsWith('::ffff:') ? a.slice(7) : a;
	return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(v4);
}

/**
 * Normalised "hostname:port" of a Host header or ALLOWED_HOSTS entry: lower
 * case, trailing dot removed, IPv6 in brackets, the default port of the
 * service scheme filled in. null for anything that is no plain host[:port].
 */
export function normalizeHost(value: string | null | undefined, scheme: 'http:' | 'https:'): string | null {
	if (!value) return null;
	const v = value.trim();
	if (!v || /[\s/?#@\\]/.test(v)) return null;
	let u: URL;
	try {
		u = new URL(`${scheme}//${v}`);
	} catch {
		return null;
	}
	const hostname = u.hostname.replace(/\.$/, '');
	if (!hostname) return null;
	const port = u.port || (scheme === 'https:' ? '443' : '80');
	return `${hostname}:${port}`;
}

type HostEnv = { ORIGIN?: string; ALLOWED_HOSTS?: string };

function serviceScheme(env: HostEnv): 'http:' | 'https:' | null {
	try {
		const p = new URL(env.ORIGIN ?? '').protocol;
		return p === 'http:' || p === 'https:' ? p : null;
	} catch {
		return null;
	}
}

export type HostVerdict =
	| { ok: true }
	| { ok: false; reason: 'no_origin' | 'no_host' | 'host_not_allowed' | 'loopback_name_from_lan' | 'loopback_via_proxy' };

/**
 * The request carries forwarding headers: a proxy relayed it. A proxy on the
 * box connects from loopback, so loopback names are then refused.
 */
export function hasProxyHeaders(headers: Headers): boolean {
	return PROXY_HEADERS.some((h) => headers.has(h));
}

/**
 * Decide a request by its Host header and socket address. Without a valid
 * ORIGIN every non-loopback request is refused (fail closed), with a reason
 * for the log.
 */
export function checkHost(
	hostHeader: string | null,
	clientAddress: string | null,
	env: HostEnv = process.env,
	proxied = false
): HostVerdict {
	const scheme = serviceScheme(env) ?? 'http:';
	const host = normalizeHost(hostHeader, scheme);
	if (!host) return { ok: false, reason: 'no_host' };
	const name = host.slice(0, host.lastIndexOf(':'));
	if (LOOPBACK_NAMES.has(name)) {
		if (!isLoopbackAddress(clientAddress)) return { ok: false, reason: 'loopback_name_from_lan' };
		return proxied ? { ok: false, reason: 'loopback_via_proxy' } : { ok: true };
	}
	if (!serviceScheme(env)) return { ok: false, reason: 'no_origin' };
	return allowedHosts(env).has(host) ? { ok: true } : { ok: false, reason: 'host_not_allowed' };
}

/**
 * Normalised hosts the box answers under: the host of ORIGIN and the entries
 * of ALLOWED_HOSTS, each as "hostname:port" with the default port of the
 * service scheme. Empty without a valid ORIGIN. The same-origin checks use
 * this set too, so an address the host guard admits is also usable.
 */
export function allowedHosts(env: HostEnv = process.env): Set<string> {
	const allowed = new Set<string>();
	const scheme = serviceScheme(env);
	if (!scheme) return allowed;
	const origin = normalizeHost(new URL(env.ORIGIN as string).host, scheme);
	if (origin) allowed.add(origin);
	for (const entry of (env.ALLOWED_HOSTS ?? '').split(',')) {
		const h = normalizeHost(entry, scheme);
		if (h) allowed.add(h);
	}
	return allowed;
}

/** A "hostname:port" from normalizeHost names loopback. */
export function isLoopbackHost(normalized: string): boolean {
	return LOOPBACK_NAMES.has(normalized.slice(0, normalized.lastIndexOf(':')));
}

/**
 * a privileged loopback route. The Host header must name loopback (as
 * update.sh sends it) and the socket address must be loopback.
 */
export function isLoopbackRequest(request: Request, clientAddress: string | null): boolean {
	const host = normalizeHost(request.headers.get('host'), 'http:');
	if (!host) return false;
	// A proxy on the box itself connects from loopback; its forwarding headers
	// betray a request that really came from elsewhere (update.sh sends none).
	if (hasProxyHeaders(request.headers)) return false;
	return LOOPBACK_NAMES.has(host.slice(0, host.lastIndexOf(':'))) && isLoopbackAddress(clientAddress);
}

/** The two routes scripts/update.sh calls without a session: drain and health check. */
const LOCAL_SERVICE_ROUTES = new Set(['POST /api/internal/prepare-for-shutdown', 'GET /api/version']);

/**
 * update.sh on the box itself. Exactly these routes skip the login check,
 * and only from loopback without a proxy. Origin or Sec-Fetch-Site mean a
 * browser on the box; it needs a session like any other.
 */
export function isLocalServiceRequest(request: Request, pathname: string, clientAddress: string | null): boolean {
	if (!LOCAL_SERVICE_ROUTES.has(`${request.method} ${pathname}`)) return false;
	if (request.headers.has('origin') || request.headers.has('sec-fetch-site')) return false;
	return isLoopbackRequest(request, clientAddress);
}

type AddressEvent = {
	getClientAddress?: () => string;
	platform?: { req?: { socket?: { remoteAddress?: string } } };
};

/**
 * Peer address of the TCP socket. adapter-node passes the raw request as
 * platform.req; its socket address cannot be set by a header, even when
 * ADDRESS_HEADER is configured. Falls back to getClientAddress (tests, other
 * adapters); null when nothing can tell.
 */
export function clientAddressOf(event: AddressEvent): string | null {
	const socketAddress = event.platform?.req?.socket?.remoteAddress;
	if (typeof socketAddress === 'string' && socketAddress) return socketAddress;
	try {
		return event.getClientAddress ? event.getClientAddress() : null;
	} catch {
		return null;
	}
}
