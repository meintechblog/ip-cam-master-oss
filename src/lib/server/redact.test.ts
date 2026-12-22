// stream links (whoever has one opens the stream without a login)
// do not get into stored texts: redactLinks and its use in storeEvent.
import { describe, it, expect, vi } from 'vitest';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { redactLinks, redactSecrets, secretRedactor } from './redact';

const sqlite = new Database(':memory:');
sqlite.exec(`CREATE TABLE events (
	id INTEGER PRIMARY KEY AUTOINCREMENT, camera_id INTEGER, camera_name TEXT, event_type TEXT NOT NULL,
	severity TEXT NOT NULL, message TEXT NOT NULL, source TEXT NOT NULL, timestamp TEXT NOT NULL)`);
vi.mock('$lib/server/db/client', () => ({
	get db() {
		return drizzle(sqlite);
	}
}));

describe('redactLinks: stream links', () => {
	it.each([
		['rtsps', 'open rtsps://192.0.2.1:7441/AliasMarker?enableSrtp failed', 'open rtsps://*** failed'],
		['rtspx in an ffmpeg source', 'bad "ffmpeg:rtspx://192.0.2.1:7441/AliasMarker#video=copy" x', 'bad "ffmpeg:rtspx://*** x'],
		['login with / @ and a quote', "rtsp://u:Alias/Mar@k'er@192.0.2.7:8554/s end", 'rtsp://*** end'],
		['upper case', 'RTSPS://192.0.2.1:7441/AliasMarker', 'RTSPS://***'],
		['URL-encoded', 'q=rtsps%3A%2F%2F192.0.2.1%3A7441%2FAliasMarker end', 'q=rtsps%3A%2F%2F*** end'],
		['JSON with escaped slashes', '{"u":"rtsps:\\/\\/192.0.2.1:7441\\/AliasMarker"} end', '{"u":"rtsps:\\/\\/*** end'],
		['two links, two lines', 'a rtsp://h/AliasMarker\nb rtsps://h/AliasMarker', 'a rtsp://***\nb rtsps://***']
	])('%s', (_name, text, expected) => {
		expect(redactLinks(text)).toBe(expected);
		expect(redactLinks(expected)).toBe(expected); // backup.ts updates only rows that change
	});

	it('other texts stay as they are', () => {
		for (const t of ['', 'RTSP DESCRIBE: NO_VIDEO', 'connect ETIMEDOUT 192.0.2.1:22', 'http://192.0.2.1/x', 'frigate-rtsp: on']) {
			expect(redactLinks(t)).toBe(t);
		}
	});
});

describe('redactLinks: logins in other links', () => {
	it.each([
		['http', 'GET http://u:Marker@192.0.2.7/x failed', 'GET http://***@192.0.2.7/x failed'],
		['https, login without password', 'https://Marker@192.0.2.7/x', 'https://***@192.0.2.7/x'],
		['mqtts', 'mqtts://bblp:Marker@192.0.2.7:8883', 'mqtts://***@192.0.2.7:8883'],
		['password with / and @', 'http://u:Mar/ker@Marker@192.0.2.7/x', 'http://***@192.0.2.7/x'],
		['password that starts like a port', 'http://u:80/Marker@192.0.2.7/', 'http://***@192.0.2.7/'],
		['password with ? and #', 'http://u:Mar?ker#Marker@192.0.2.7/', 'http://***@192.0.2.7/'],
		['URL-encoded', 'q=http%3A%2F%2Fu%3AMarker%40192.0.2.7%2Fx', 'q=http%3A%2F%2F***%40192.0.2.7%2Fx'],
		['JSON with escaped slashes', '{"u":"http:\\/\\/u:Marker@192.0.2.7\\/x"}', '{"u":"http:\\/\\/***@192.0.2.7\\/x"}'],
		['link inside a link', 'http://192.0.2.1/?u=http://u:Marker@192.0.2.7/', 'http://***@192.0.2.7/'],
		['user name with an encoded slash', 'http://us%2Fer:Marker@192.0.2.7/x', 'http://***@192.0.2.7/x'],
		['user name with a slash', 'http://us/er:Marker@192.0.2.7/x', 'http://***@192.0.2.7/x'],
		['two links in compact JSON, the second encoded', '["http://u:Marker@a","http%3A%2F%2Fu%3AMarker%40b"]', '["http://***%40b"]'],
		['encoded twice', 'http%253A%252F%252Fu%253AMarker%2540b', 'http%253A%252F%252F***%2540b'],
		['stream link inside another link', 'http://192.0.2.1/?u=rtsps://192.0.2.1:7441/Marker', 'http://192.0.2.1/?u=rtsps://***'],
		['two links, two lines', 'http://u:Marker@a\nhttp://u:Marker@b', 'http://***@a\nhttp://***@b']
	])('%s', (_name, text, expected) => {
		expect(redactLinks(text)).toBe(expected);
		expect(redactLinks(expected)).toBe(expected);
	});

	it('other texts stay as they are', () => {
		for (const t of ['', 'http://192.0.2.1:8006/x', 'https://registry.npmjs.org/@sveltejs/kit', 'mail a@b.example', 'root@pve: denied', 'https://a.example/x?m=a%40b']) {
			expect(redactLinks(t)).toBe(t);
		}
	});

	it('a long line takes linear time', () => {
		const start = performance.now();
		redactLinks('://'.repeat(300_000));
		redactLinks('a'.repeat(1_000_000));
		redactLinks('://a:'.repeat(200_000) + '@');
		redactLinks('@'.repeat(300_000));
		redactLinks(`x://${'@'.repeat(300_000)}`);
		redactLinks(`:${'\\'.repeat(300_000)}`);
		redactLinks('%25'.repeat(300_000));
		redactSecrets('a'.repeat(300_000), ['a']);
		expect(performance.now() - start).toBeLessThan(2000);
	});
});

describe('secrets and links are removed together', () => {
	it('a password that is part of the scheme does not save the link', () => {
		const text = secretRedactor(['rtsp', '://'], [], true)('open rtsps://192.0.2.1:7441/AliasMarker end');
		expect(text).not.toMatch(/AliasMarker|192/);
		expect(text).toMatch(/^open \*\*\*.* end$/);
	});
	it('a password with a white space inside a link', () => {
		// a stored password with a white space does not end the stream link, host and path go too
		expect(secretRedactor(['my Marker'], [], true)('open rtsp://u:my Marker@h/StreamToken end')).toBe('open rtsp://*** end');
		expect(redactSecrets('open rtsps://u:my Marker@h:7441/StreamToken?x end', ['my Marker'])).toBe('open rtsps://*** end');
		// other schemes: only the login goes
		expect(redactSecrets('open http://u:my Marker@h/x end', ['my Marker'])).toBe('open http://***@h/x end');
	});
	it('percent and \\u escapes in mixed case', () => {
		expect(redactSecrets('x p%C3%a4ss%c3%BC end', ['pässü'])).toBe('x *** end');
		expect(redactSecrets('x p%25C3%25a4ss%25c3%25BC end', ['pässü'])).toBe('x *** end');
		expect(redactSecrets('x p\\u00E4ss\\u00fC end', ['pässü'])).toBe('x *** end');
		expect(redactSecrets('x%25ABc end', ['ABc'])).toBe('x%25*** end');
	});
	it('occurrences that overlap', () => {
		expect(redactSecrets('x aXaXa end', ['aXa'])).toBe('x *** end');
		expect(redactSecrets('x abab abaabab end', ['abab'])).toBe('x *** aba*** end');
	});
	it('a long secret with many overlapping occurrences takes linear time', () => {
		const start = performance.now();
		const out = redactSecrets(`x ${'a'.repeat(1_000_000)}b end`, ['a'.repeat(10_000)]);
		redactSecrets('ab'.repeat(500_000), [`${'ab'.repeat(5_000)}c`]);
		expect(performance.now() - start).toBeLessThan(2000);
		expect(out).toBe('x ***b end');
	});
	it('a password in JSON with ASCII characters as \\u escapes, any case', () => {
		expect(redactSecrets('cfg {"p":"a\\u0026b\\u003Cc"} end', ['a&b<c'])).toBe('cfg {"p":"***"} end');
		expect(redactSecrets('cfg {"p":"\\u0041bc"} end', ['Abc'])).toBe('cfg {"p":"***"} end');
		expect(redactSecrets('cfg {"p":"x\\u0026y"} end', ['a&b<c'])).toBe('cfg {"p":"x\\u0026y"} end');
		// upper case \U, an escaped white space inside a stream login, percent and \u escapes in one password
		expect(redactSecrets('cfg {"p":"a\\U0026b\\U003cc"} end', ['a&b<c'])).toBe('cfg {"p":"***"} end');
		expect(redactSecrets('open rtsp://u:my\\u0020Marker@h/StreamToken end', ['my Marker'])).toBe('open rtsp://*** end');
		// Go: userinfo keeps '&' and escapes '<', JSON then writes '&' as &
		expect(redactSecrets('x a\\u0026b%3Cc end', ['a&b<c'])).toBe('x *** end');
		expect(redactSecrets('x p%C3%a4ss\\u0026 end', ['päss&'])).toBe('x *** end');
	});
	it('a password with a slash in a JSON value with escaped slashes', () => {
		expect(redactSecrets('cfg {"password":"Uni fi\\/Marker@2"} end', ['Uni fi/Marker@2'])).toBe('cfg {"password":"***"} end');
	});
	it('redactSecrets removes stream links with the secrets: a password `rtsp` does not hide the scheme', () => {
		const text = redactSecrets('open rtsps://192.0.2.1:7441/AliasMarker end', ['rtsp']);
		expect(text).not.toContain('AliasMarker');
		expect(redactLinks(text)).not.toContain('AliasMarker');
	});
	it('a token with a slash and no colon is a login too; scoped packages and addresses in a query stay', () => {
		for (const t of ['https://AliasTok/en@host.example/x', 'https://AliasTok/@en@host.example/x', 'https://AliasTok/en%40host.example/x', 'https://AliasTok/a?b@host.example/x'])
			expect(redactLinks(`get ${t} end`), t).not.toContain('Alias');
		for (const t of ['https://registry.example/@scope/x', 'https://registry.example/npm/@scope/x/-/x-1.0.tgz', 'https://a.example/x?m=a%40b']) expect(redactLinks(t)).toBe(t);
	});
	it('a scheme already cut to *** by an older removal still loses the link', () => {
		expect(redactLinks('open ***s://192.0.2.1:7441/AliasMarker end')).toBe('open ***s://*** end');
		expect(redactLinks('open ***://192.0.2.1:7441/AliasMarker end')).toBe('open ***://*** end');
	});
});

it('storeEvent writes no stream link and still recognises the same event', async () => {
	const { storeEvent } = await import('./services/events');
	const event = {
		cameraId: null, cameraName: 'Test', eventType: 'stream_failed' as const, severity: 'warning' as const,
		message: 'source rtsp://u:AliasMarker@192.0.2.7:8554/s lost', source: 'ssh_logs' as const, timestamp: '2026-12-14T05:00:00.000Z'
	};
	expect(storeEvent(event)).not.toBeNull();
	expect(storeEvent(event)).toBeNull(); // same event again: not stored twice
	expect(sqlite.prepare('SELECT message FROM events').all()).toEqual([{ message: 'source rtsp://*** lost' }]);
});
