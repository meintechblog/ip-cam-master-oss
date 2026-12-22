import { isIP } from 'node:net';

/** Accept IP literals and RFC 1123 hostnames, without ports or URL syntax. */
export function isValidHost(value: unknown): value is string {
	if (typeof value !== 'string' || !value || value.length > 253 || /[\s%]/.test(value)) return false;
	if (isIP(value)) return true;
	if (/^[\d.]+$/.test(value) || /^(?:0x[\da-f]+|\d+)(?:\.(?:0x[\da-f]+|\d+))*$/i.test(value)) return false;
	const hostname = value.endsWith('.') ? value.slice(0, -1) : value;
	return hostname.split('.').every((label) =>
		/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label)
	);
}

export function assertHost(value: unknown): asserts value is string {
	if (!isValidHost(value)) throw new Error('Invalid IP or hostname');
}

/** Settings may contain a port or a bracketed IPv6 literal. */
export function settingsHost(value: string): string {
	let host = value;
	const bracketed = /^\[([^\]]+)\](?::(\d+))?$/.exec(value);
	const withPort = /^([^:]+):(\d+)$/.exec(value);
	const match = bracketed || withPort;
	if (match) {
		host = match[1];
		if (match[2] && (+match[2] < 1 || +match[2] > 65535)) {
			throw new Error('Invalid port');
		}
	}
	assertHost(host);
	return host;
}

export function hostUrl(host: string, path: string, protocol = 'http:', port?: number): string {
	assertHost(host);
	if (!path.startsWith('/') || path.startsWith('//') || /[\\\r\n#]/.test(path)) {
		throw new Error('Invalid request path');
	}
	return `${protocol}//${isIP(host) === 6 ? `[${host}]` : host}${port ? `:${port}` : ''}${path}`;
}

/**
 * a stored login is only sent to an IP
 * literal in a private range (IPv4 10/8, 172.16/12, 192.168/16, 169.254/16;
 * IPv6 fc00::/7, fe80::/10). Host names are refused because their address can
 * change between check and request (DNS); loopback and public addresses too.
 */
export function isPrivateAddress(value: unknown): value is string {
	if (typeof value !== 'string') return false;
	const v = isIP(value);
	if (v === 4) {
		const [a, b] = value.split('.').map(Number);
		return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
	}
	if (v === 6) {
		if (value.startsWith('::')) return false; // ::1, ::ffff:… mapped: not a LAN literal
		const first = parseInt(value.split(':')[0], 16);
		return (first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80;
	}
	return false;
}

export const PRIVATE_ONLY_ERROR = 'Gespeicherte Logins nur an IP-Adressen im lokalen Netz';

export function basicAuthorization(username: string, password: string): string {
	return `Basic ${Buffer.from(`${username}:${password}`, 'utf8').toString('base64')}`;
}

export async function basicFetch(
	host: string, path: string, username: string, password: string, timeoutMs = 3000
): Promise<Response> {
	return fetch(hostUrl(host, path), {
		headers: { Authorization: basicAuthorization(username, password) },
		redirect: 'manual',
		signal: AbortSignal.timeout(timeoutMs)
	});
}

/** Stop streaming bodies as soon as the status is known. */
export async function basicStatus(
	host: string, path: string, username: string, password: string, timeoutMs = 3000
): Promise<string> {
	const response = await basicFetch(host, path, username, password, timeoutMs);
	await response.body?.cancel();
	return String(response.status);
}

export async function basicText(
	host: string, path: string, username: string, password: string, timeoutMs = 3000
): Promise<string> {
	return (await basicFetch(host, path, username, password, timeoutMs)).text();
}
