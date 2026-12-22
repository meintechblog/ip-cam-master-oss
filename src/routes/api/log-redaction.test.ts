// the log routes answer without a login in
// YOLO mode, so no stored secret, stream link or login in a link may be in an
// answer of /api/logs/protect, /api/logs/journal or its live view.
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { getTableConfig } from 'drizzle-orm/sqlite-core';
import * as schema from '$lib/server/db/schema';
import { leakedForms, secretForms } from '$lib/server/services/__fixtures__/secret-forms';

const m = vi.hoisted(() => ({
	dbDown: false,
	journal: '' as string,
	journalError: null as Error | null,
	protect: async (): Promise<string> => '',
	child: null as null | (EventEmitter & { stdout: EventEmitter; kill: () => void })
}));

const sqlite = new Database(':memory:');
for (const t of [schema.settings, schema.cameras, schema.credentials]) {
	const c = getTableConfig(t);
	sqlite.exec(`CREATE TABLE "${c.name}" (${c.columns.map((x) => `"${x.name}"`).join(', ')})`);
}
const testDb = drizzle(sqlite, { schema });

vi.mock('$lib/server/db/client', () => ({
	get db() {
		if (m.dbDown) throw new Error('database is locked');
		return testDb;
	}
}));
vi.mock('$env/dynamic/private', () => ({ env: { DB_ENCRYPTION_KEY: 'a'.repeat(32) } }));
vi.mock('$lib/server/services/udm-logs', () => ({ fetchRawProtectLogs: () => m.protect() }));
vi.mock('node:child_process', async (orig) => ({
	...(await orig<typeof import('node:child_process')>()),
	execFile: (_f: string, _a: string[], _o: unknown, cb: (e: Error | null, r: unknown) => void) =>
		m.journalError ? cb(m.journalError, null) : cb(null, { stdout: m.journal, stderr: '' }),
	spawn: () => {
		m.child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), kill: vi.fn() });
		return m.child;
	}
}));

import { encrypt } from '$lib/server/services/crypto';
import { LOG_TEXT_DROPPED } from '$lib/server/services/log-redact';
import { GET as protectGet } from './logs/protect/+server';
import { GET as journalGet } from './logs/journal/+server';
import { GET as streamGet } from './logs/journal/stream/+server';
import { settingsErrorText } from '$lib/server/services/settings';
import { cameraErrorText } from '$lib/server/services/credential-ref';

const SECRETS = {
	proxmox_token_secret: `Px'n"1\\+ ä`,
	unifi_password: 'Uni fi/Marker@2',
	camera: `Cam'M"arker%41 ö`,
	cameraCode: 'Cam&Code<77',
	login: 'Login$Marker`3',
	loginCode: 'LoginCode88'
};
const USERS = ['camuser', 'loginuser', 'unifiuser', 'bblp'];
const LINKS = ['rtsps://192.0.2.1:7441/AliasMarker?enableSrtp', 'rtsp://unifiuser:Uni fi/Marker@2@192.0.2.7/StreamTokenMarker', 'http://typed:TypedMarker@192.0.2.9/x', 'mqtts:\\/\\/typed:TypedMarker@192.0.2.9'];

const insert = (table: string, row: Record<string, unknown>) =>
	sqlite.prepare(`INSERT INTO "${table}" (${Object.keys(row).join(', ')}) VALUES (${Object.keys(row).map(() => '?').join(', ')})`).run(...Object.values(row));

/** One line per spelling of every secret, then the links, then a harmless line. */
const LINES = [
	...Object.values(SECRETS).flatMap((s) => secretForms(s, USERS).map((f) => `step failed: ${f} end`)),
	...LINKS.map((l) => `open ${l} end`),
	'harmless line'
];

function clean(text: string) {
	for (const s of Object.values(SECRETS)) expect(leakedForms(text, s, USERS)).toEqual([]);
	expect(text).not.toMatch(/AliasMarker|TypedMarker|StreamTokenMarker/);
}

const ev = (path: string, signal?: AbortSignal) => {
	const url = new URL(`http://box.local${path}`);
	return { url, request: new Request(url, { signal }) } as never;
};
const entry = (message: unknown) => JSON.stringify({
	__REALTIME_TIMESTAMP: '1712750400123456', PRIORITY: '3', _PID: '7', MESSAGE: message, _CMDLINE: 'node CmdlineMarker'
});

/** Text of the live view after the given chunks were written by journalctl. */
async function live(chunks: Buffer[]): Promise<string> {
	const abort = new AbortController();
	const res = await streamGet(ev('/api/logs/journal/stream', abort.signal));
	for (const c of chunks) m.child!.stdout.emit('data', c);
	m.child!.emit('exit');
	return await res.text();
}

beforeEach(() => {
	m.dbDown = false;
	m.journalError = null;
	for (const t of ['settings', 'cameras', 'credentials']) sqlite.exec(`DELETE FROM ${t}`);
	for (const key of ['proxmox_token_secret', 'unifi_password'] as const) insert('settings', { key, value: encrypt(SECRETS[key]), encrypted: 1 });
	insert('settings', { key: 'unifi_username', value: 'unifiuser', encrypted: 0 });
	insert('cameras', { id: 1, username: 'camuser', password: encrypt(SECRETS.camera), access_code: encrypt(SECRETS.cameraCode) });
	insert('credentials', { id: 1, username: 'loginuser', password: encrypt(SECRETS.login), access_code: encrypt(SECRETS.loginCode) });
});

describe('log routes without secrets', () => {
	it('/api/logs/protect: logs', async () => {
		m.protect = async () => LINES.join('\n');
		const body = await (await protectGet(ev('/api/logs/protect'))).json();
		clean(body.logs);
		expect(body.logs.split('\n')).toHaveLength(LINES.length);
		expect(body.logs).toMatch(/step failed: \*\*\* end[\s\S]*open rtsps:\/\/\*\*\* end[\s\S]*harmless line$/);
	});

	it('/api/logs/protect: error text', async () => {
		m.protect = async () => { throw new Error(LINES.join('\n')); };
		const res = await protectGet(ev('/api/logs/protect'));
		expect(res.status).toBe(500);
		const body = await res.json();
		clean(body.error);
		expect(body.error).toMatch(/harmless line$/);
	});

	it('/api/logs/journal: entries (text and byte array) and error text', async () => {
		m.journal = [...LINES.map(entry), ...LINES.map((l) => entry([...Buffer.from(l)]))].join('\n');
		const body = await (await journalGet(ev('/api/logs/journal'))).json();
		expect(body.entries).toHaveLength(2 * LINES.length);
		for (const e of body.entries) clean(e.message);
		expect(body.entries.at(-1)).toEqual({ timestamp: 1712750400123, priority: 3, pid: 7, message: 'harmless line' });

		m.journalError = new Error(LINES.join('\n'));
		const failed = await journalGet(ev('/api/logs/journal'));
		expect(failed.status).toBe(500);
		clean((await failed.json()).error);
	});

	it('/api/logs/journal/stream: entries, only the shown fields, valid JSON', async () => {
		const text = await live([Buffer.from([...LINES.map(entry), entry([...Buffer.from(LINES[0])]), 'not json', 'null'].map((l) => `${l}\n`).join(''))]);
		const entries = [...text.matchAll(/^event: entry\ndata: (.*)$/gm)].map((x) => JSON.parse(x[1]));
		expect(entries).toHaveLength(LINES.length + 1);
		for (const e of entries) clean(e.MESSAGE);
		clean(text);
		expect(text).not.toContain('CmdlineMarker');
		expect(entries[LINES.length - 1]).toEqual({ __REALTIME_TIMESTAMP: '1712750400123456', PRIORITY: '3', _PID: '7', MESSAGE: 'harmless line' });
	});

	it('live view: a secret whose umlaut is split over two chunks is still found', async () => {
		const bytes = Buffer.from(`${entry(`x ${SECRETS.proxmox_token_secret} end`)}\n`);
		const cut = bytes.indexOf(Buffer.from('ä')) + 1;
		const text = await live([bytes.subarray(0, cut), bytes.subarray(cut)]);
		expect(text).toContain('"MESSAGE":"x *** end"');
	});

	it('a secret stored while the live view runs is removed from the next line', async () => {
		const abort = new AbortController();
		const res = await streamGet(ev('/api/logs/journal/stream', abort.signal));
		const write = (t: string) => m.child!.stdout.emit('data', Buffer.from(`${entry(t)}\n`));
		write('before NewMarker55 end');
		sqlite.prepare('UPDATE cameras SET password = ?').run(encrypt('NewMarker55'));
		write('camera NewMarker55 end');
		sqlite.prepare('UPDATE settings SET value = ? WHERE key = ?').run(encrypt('NewMarker66'), 'unifi_password');
		write('setting NewMarker66 end');
		m.child!.emit('exit');
		const messages = [...(await res.text()).matchAll(/"MESSAGE":"([^"]*)"/g)].map((x) => x[1]);
		expect(messages).toEqual(['before NewMarker55 end', 'camera *** end', 'setting *** end']);
	});

	it.each([
		['setting', "UPDATE settings SET value = 'not:a:cipher' WHERE key = 'unifi_password'"],
		['camera password', "UPDATE cameras SET password = 'broken'"],
		['saved access code', "UPDATE credentials SET access_code = 'broken'"]
	])('one secret cannot be decrypted (%s): no line leaves the box', async (_n, sql) => {
		sqlite.exec(sql);
		m.protect = async () => 'line SomeMarker';
		m.journal = entry('line SomeMarker');
		expect(await (await protectGet(ev('/api/logs/protect'))).json()).toEqual({ error: LOG_TEXT_DROPPED, logs: '' });
		expect(await (await journalGet(ev('/api/logs/journal'))).json()).toEqual({ error: LOG_TEXT_DROPPED, entries: [] });
		const s = await live([Buffer.from(`${m.journal}\n`)]);
		expect(s).toContain(LOG_TEXT_DROPPED);
		expect(s).not.toContain('SomeMarker');
	});

	it('chain: a stored password `rtsp` written to the journal does not let a stream link through', async () => {
		sqlite.prepare('UPDATE settings SET value = ? WHERE key = ?').run(encrypt('rtsp'), 'unifi_password');
		sqlite.prepare('UPDATE cameras SET password = ?').run(encrypt('rtsp'));
		const logged: string[] = [];
		const spy = vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => void logged.push(a.map(String).join(' ')));
		try {
			const link = 'open rtsps://192.0.2.1:7441/AliasMarker?enableSrtp end';
			settingsErrorText(new Error(link), 'Protect');
			cameraErrorText(new Error(link), 1, 'go2rtc');
		} finally {
			spy.mockRestore();
		}
		expect(logged).toHaveLength(2);
		for (const l of logged) expect(l).not.toContain('AliasMarker');
		m.journal = logged.map(entry).join('\n');
		const body = await (await journalGet(ev('/api/logs/journal'))).json();
		expect(body.entries).toHaveLength(2);
		for (const e of body.entries) expect(e.message).not.toMatch(/AliasMarker|192\.0\.2\.1/);
	});

	it('secrets not readable: no line leaves the box', async () => {
		m.protect = async () => 'line SomeMarker';
		m.journal = entry('line SomeMarker');
		m.dbDown = true;
		const p = await protectGet(ev('/api/logs/protect'));
		expect([p.status, await p.json()]).toEqual([500, { error: LOG_TEXT_DROPPED, logs: '' }]);
		const j = await journalGet(ev('/api/logs/journal'));
		expect([j.status, await j.json()]).toEqual([500, { error: LOG_TEXT_DROPPED, entries: [] }]);
		const s = await live([Buffer.from(`${m.journal}\n`)]);
		expect(s).toContain(LOG_TEXT_DROPPED);
		expect(s).not.toContain('SomeMarker');
	});
});
