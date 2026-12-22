/**
 * every spelling of a secret a response or log line must not
 * carry — plain, JSON-escaped, URL-encoded (once, encodeURI, twice),
 * Base64 and Base64url of the value and of `user:secret` (Basic auth).
 * Test-only helper.
 */
export function secretForms(secret: string, usernames: string[] = []): string[] {
	const pct = encodeURIComponent(secret);
	const forms = new Set<string>([
		secret,
		JSON.stringify(secret).slice(1, -1),
		pct,
		encodeURI(secret),
		encodeURIComponent(pct),
		// the five spellings redactSecrets missed, written out
		// here independently of the implementation.
		secret.replace(/'/g, "''"), // YAML single-quoted (go2rtc config)
		JSON.stringify(secret).slice(1, -1).replace(/[^\x20-\x7e]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`), // JSON \uXXXX
		pct.replace(/%[0-9A-F]{2}/g, (x) => x.toLowerCase()), // lower-case percent escapes
		new URLSearchParams({ x: secret }).toString().slice(2), // form-encoded, space as '+'
		secret.replace(/'/g, `'\\''`), // shell single-quoted
		secret.replace(/["\\$`]/g, (c) => `\\${c}`), // shell double-quoted
		// JSON writers that escape every '/' as '\/'
		JSON.stringify(secret).slice(1, -1).replace(/\//g, '\\/'),
		// Go's encoding/json writes & < > as \u0026 \u003c \u003e
		JSON.stringify(secret).slice(1, -1).replace(/[&<>]/g, (c) => `\\u00${c.charCodeAt(0).toString(16)}`)
	]);
	for (const v of [secret, ...usernames.map((u) => `${u}:${secret}`)]) {
		const b64 = Buffer.from(v).toString('base64');
		forms.add(b64);
		forms.add(b64.replace(/=+$/, ''));
		forms.add(Buffer.from(v).toString('base64url'));
	}
	forms.delete('');
	return [...forms];
}

/**
 * A console argument as text: an Error keeps name, message, stack and cause
 * (JSON.stringify would drop them).
 */
export function logArg(a: unknown): string {
	if (a instanceof Error) return `${a.name}: ${a.message}\n${a.stack ?? ''}\n${a.cause === undefined ? '' : logArg(a.cause)}`;
	if (typeof a === 'string') return a;
	try {
		return JSON.stringify(a) ?? String(a);
	} catch {
		return String(a);
	}
}

/**
 * HTML-escaped spellings (SSR output). Only for detection: logs are not HTML,
 * so redactSecrets need not know them. Gegenprobe: a password put into an
 * input value renders with &quot; and was not found as the plain marker.
 */
export function htmlForms(secret: string): string[] {
	const named: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
	const forms = new Set<string>([
		secret.replace(/[&<>"']/g, (c) => named[c]),
		secret.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`),
		secret.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;'), // apostrophe kept
		secret.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/'/g, '&apos;')
	]);
	forms.delete(secret);
	return [...forms];
}

/** Forms found in `text` (empty = clean), the HTML-escaped ones included. */
export function leakedForms(text: string, secret: string, usernames: string[] = []): string[] {
	return [...secretForms(secret, usernames), ...htmlForms(secret)].filter((f) => f && text.includes(f));
}
