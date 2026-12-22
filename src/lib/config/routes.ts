// Routes that don't require auth (hooks.server.ts) and don't show the app shell (layout)
export const STANDALONE_ROUTES = ['/setup', '/login'];

// Routes that bypass auth middleware entirely.
// /api/settings requires a login: it never returns stored secrets and only
// accepts a fixed set of keys.
export const PUBLIC_PATHS = [...STANDALONE_ROUTES, '/api/auth'];

/** Exactly the path or one of its subpaths ('/api/authX' is not '/api/auth'). */
function isUnder(pathname: string, base: string): boolean {
	return pathname === base || pathname.startsWith(`${base}/`);
}

/** Encoded slash/backslash or a dot segment: never public (defence in depth). */
const SUSPICIOUS = /%2f|%5c|\/\.\.?(?:\/|$)/i;

export function isPublicPath(pathname: string): boolean {
	if (SUSPICIOUS.test(pathname)) return false;
	return PUBLIC_PATHS.some((p) => isUnder(pathname, p));
}

export function isStandalonePage(pathname: string): boolean {
	return STANDALONE_ROUTES.some((r) => isUnder(pathname, r));
}
