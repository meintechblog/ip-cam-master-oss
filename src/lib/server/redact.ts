/**
 * Secret redaction without db access: routes that
 * hold a secret from the settings (Proxmox token) redact error texts here;
 * credential-ref re-exports both functions.
 */
/** Percent escapes in lower case (`%c3%a4`), as some clients and logs write them. */
const lowerPct = (t: string) => t.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase());
/** application/x-www-form-urlencoded: space as '+', also `'` `(` `)` `!` `*` escaped. */
const formEncoded = (t: string) => new URLSearchParams([['x', t]]).toString().slice(2);
/** JSON string body with every non-ASCII character as \uXXXX. */
const jsonAscii = (t: string) =>
	JSON.stringify(t)
		.slice(1, -1)
		.replace(/[^\x20-\x7e]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);

/**
 * Every spelling of a secret that a config file, URL, log or shell step can
 * carry: plain, URL-encoded (component, URI, twice,
 * form-encoded with '+', each also with lower-case escapes), and of each the
 * quoted forms YAML single-quoted ('' for '), JSON/YAML double-quoted
 * (backslash escapes, also \uXXXX), shell single-quoted ('\'') and shell
 * double-quoted (\" \\ \$ \`). Plus Base64/Base64url of the value and of
 * `user:secret` (Basic auth).
 */
export function secretSpellings(secret: string, usernames: string[] = []): string[] {
	const forms = new Set<string>();
	const encoded = [
		secret,
		encodeURIComponent(secret),
		encodeURI(secret),
		encodeURIComponent(encodeURIComponent(secret)),
		formEncoded(secret)
	];
	for (const e of [...encoded, ...encoded.map(lowerPct)]) {
		forms.add(e);
		forms.add(e.replace(/'/g, "''"));
		// JSON writers that escape '/' as '\/' (PHP, some loggers), also inside a quoted config
		for (const j of [JSON.stringify(e).slice(1, -1), jsonAscii(e)]) {
			forms.add(j);
			forms.add(j.replace(/\//g, '\\/'));
		}
		forms.add(e.replace(/'/g, "'\\''"));
		forms.add(e.replace(/["\\$`]/g, (c) => `\\${c}`));
	}
	for (const v of [secret, ...usernames.map((u) => `${u}:${secret}`)]) {
		const b64 = Buffer.from(v).toString('base64');
		forms.add(b64);
		forms.add(b64.replace(/=+$/, ''));
		forms.add(Buffer.from(v).toString('base64url'));
	}
	forms.delete('');
	return [...forms];
}

/** Part of a text to remove: start and end index. */
type Span = [number, number];

/** The text with every span replaced by `***`; overlapping and touching spans become one. */
function cut(text: string, spans: Span[]): string {
	let out = '';
	let end = 0;
	let open = false;
	for (const [from, to] of spans.sort((a, b) => a[0] - b[0])) {
		if (open && from <= end) {
			if (to > end) end = to;
			continue;
		}
		out += text.slice(end, from) + '***';
		end = to;
		open = true;
	}
	return out + text.slice(end);
}

/** Percent and \u escapes in lower case, same length: `%C3%a4` and `%c3%A4` are the same character. */
const lowerEscapes = (t: string) => t.replace(/%(?:25)*[0-9a-f]{2}|\\u[0-9a-f]{4}/gi, (m) => m.toLowerCase());

/**
 * Start of every occurrence of `f` in `text`, overlapping ones included, in
 * time linear in text and form (Knuth-Morris-Pratt; indexOf
 * from i + 1 compares a long secret again at every overlapping start).
 */
function* occurrences(text: string, f: string): Generator<number> {
	const fail = new Int32Array(f.length);
	for (let i = 1, k = 0; i < f.length; i++) {
		while (k > 0 && f[i] !== f[k]) k = fail[k - 1];
		if (f[i] === f[k]) k++;
		fail[i] = k;
	}
	for (let i = 0, k = 0; i < text.length; i++) {
		while (k > 0 && text[i] !== f[k]) k = fail[k - 1];
		if (text[i] === f[k]) k++;
		if (k === f.length) {
			yield i - f.length + 1;
			k = fail[k - 1];
		}
	}
}

function valueSpans(text: string, forms: string[]): Span[] {
	const spans: Span[] = [];
	for (const f of forms) {
		let last: Span | null = null;
		for (const i of occurrences(text, f)) {
			if (last && i <= last[1]) last[1] = i + f.length;
			else spans.push((last = [i, i + f.length]));
		}
	}
	return spans;
}

/** `://` after a scheme: plain, with escaped slashes (JSON), URL-encoded once or more. */
const LINK = String.raw`(?::|%(?:25)*3a)(?:(?:\\*\/){2}|(?:%(?:25)*2f){2})`;

const PLAIN_LINK = /^[a-z0-9.-]+\/(?:(?:[^:@?%]*\/)?@[^:@%]*|[^:@?%]*\?[^:@]*)$/i;

/**
 * stream links (whoever has a Protect link opens the stream without a
 * login) lose everything after the scheme up to the next white space.
 *
 * links of any other scheme lose everything from the
 * scheme to the last `@` (or `%40`) before the next white space, so no odd
 * character in a login keeps a rest of it. Two plain forms without a colon
 * anywhere stay: a scoped package (`https://registry.npmjs.org/@scope/x`, the
 * `@` follows a slash) and an encoded address in a query (`…/x?m=a%40b`). Any
 * other `@` may end a token with a slash in it. Limit: the rest of a password after a white space is not
 * recognised here; stored passwords are found by value.
 */
function linkSpans(text: string): Span[] {
	const spans: Span[] = [];
	// `***://`: a scheme already cut by an older secret removal (a stored password `rtsp`, journal lines written earlier)
	for (const m of text.matchAll(new RegExp(`((?:rtsp|\\*\\*\\*)[sx]?${LINK})\\S*`, 'gi'))) spans.push([m.index + m[1].length, m.index + m[0].length]);
	// Each run is taken whole and looked at afterwards: linear also for a long line.
	for (const m of text.matchAll(new RegExp(`(${LINK})(\\S+)`, 'gi'))) {
		const rest = m[2];
		const at = [...rest.matchAll(/@|%(?:25)*40/gi)].at(-1);
		if (!at) continue;
		if (!m[1].includes('%') && PLAIN_LINK.test(rest) && !/%(?:25)*3a/i.test(rest)) continue;
		const from = m.index + m[1].length;
		spans.push([from, from + at.index]);
	}
	return spans;
}

/**
 * The text with every JSON escape \uXXXX decoded (any case, also for ASCII
 * characters: Go writes `&` `<` `>` as \u0026 \u003c \u003e), and for each
 * decoded character the start and end of its spelling in the original text.
 */
function decodeUnicodeEscapes(text: string): { decoded: string; from: number[]; to: number[] } {
	let decoded = '';
	const from: number[] = [];
	const to: number[] = [];
	const re = /\\u([0-9a-f]{4})/gi;
	let last = 0;
	const plain = (end: number) => {
		for (let i = last; i < end; i++) {
			decoded += text[i];
			from.push(i);
			to.push(i + 1);
		}
	};
	for (const m of text.matchAll(re)) {
		plain(m.index);
		decoded += String.fromCharCode(parseInt(m[1], 16));
		from.push(m.index);
		to.push(m.index + 6);
		last = m.index + 6;
	}
	plain(text.length);
	return { decoded, from, to };
}

/** Spans found in the decoded text, mapped back to the original text. */
function decodedSpans(text: string, forms: string[], lower: string[]): Span[] {
	if (!text.includes('\\u') && !text.includes('\\U')) return [];
	const { decoded, from, to } = decodeUnicodeEscapes(text);
	// also percent escapes in mixed case next to \u escapes (lowerEscapes keeps the length, same indices)
	return [...valueSpans(decoded, forms), ...valueSpans(lowerEscapes(decoded), lower)].map(([a, b]) => [from[a], to[b - 1]]);
}

/** The text with each span overwritten by `x`, same length: a secret with a white space no longer ends a link. */
function masked(text: string, spans: Span[]): string {
	const chars = text.split('');
	for (const [a, b] of spans) for (let i = a; i < b; i++) chars[i] = 'x';
	return chars.join('');
}

/**
 * Removes every spelling of the secrets (secretSpellings) and, with `links`,
 * stream links and logins in links; for many texts, the spellings are built
 * once. All of it is looked up in the original text and removed together, so
 * one removal cannot hide the beginning or end of another (a password `rtsp`,
 * a stored password with a white space inside a stream link).
 */
export function secretRedactor(secrets: Array<string | null | undefined>, usernames: string[] = [], links = false): (text: string) => string {
	const forms = new Set<string>();
	for (const s of secrets) if (s) for (const f of secretSpellings(s, usernames)) forms.add(f);
	const plain = [...forms];
	const lower = [...new Set(plain.map(lowerEscapes))];
	return (text) => {
		const values = [...valueSpans(text, plain), ...valueSpans(lowerEscapes(text), lower), ...decodedSpans(text, plain, lower)];
		if (!links) return cut(text, values);
		// Links in the original text (a secret `rtsp` or `://` cannot hide the scheme) and in the text with every secret
		// made one word (a stored password with a white space in the login of a stream link).
		return cut(text, [...values, ...linkSpans(text), ...(values.length ? linkSpans(masked(text, values)) : [])]);
	};
}

/**
 * Remove every spelling of the secrets from a text that may go to a log, and
 * with them stream links and logins in links, all in the original text: a secret removed alone first can cut the scheme of a stream
 * link, which the log routes then no longer recognise.
 */
export function redactSecrets(text: string, secrets: Array<string | null | undefined>, usernames: string[] = []): string {
	return secretRedactor(secrets, usernames, true)(text);
}

/** Stream links and logins in links, for every text that is stored or shown. */
export function redactLinks(text: string): string {
	return cut(text, linkSpans(text));
}
