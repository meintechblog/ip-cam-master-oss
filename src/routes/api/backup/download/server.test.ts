// the database download only under the
// configured host and never cross-site; a DNS-rebinding page in YOLO mode
// reaches the box under its own host name.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const m = vi.hoisted(() => ({ dir: '', create: vi.fn() }));
vi.mock('$lib/server/services/backup', () => ({ createBackup: m.create }));
import { GET } from './+server';

vi.stubEnv('ORIGIN', 'http://box.local');
const url = new URL('http://box.local/api/backup/download');
const ev = (headers: Record<string, string>) => ({ request: new Request(url, { headers }), url }) as never;

// the route allows one snapshot per 5 s; every test starts a minute later.
let clock = Date.UTC(2026, 11, 11, 12, 0, 0);
beforeEach(() => {
	vi.useFakeTimers({ toFake: ['Date'] });
	clock += 60_000;
	vi.setSystemTime(clock);
	m.dir = mkdtempSync(join(tmpdir(), 'ipcam-download-route-'));
	m.create.mockReset();
	m.create.mockImplementation(async () => {
		const absPath = join(m.dir, 'snap.db');
		writeFileSync(absPath, 'DATENBANK');
		return { filename: 'ip-cam-master-backup.db', absPath };
	});
});
afterEach(() => {
	vi.useRealTimers();
	rmSync(m.dir, { recursive: true, force: true });
});

const OK = { 'sec-fetch-site': 'same-origin', host: 'box.local' };

it('a second call within 5 s gets 429 no-store and makes no snapshot; after 5 s it works again', async () => {
	expect((await GET(ev(OK))).status).toBe(200);
	vi.setSystemTime(clock + 4_999);
	const again = await GET(ev(OK));
	expect(again.status).toBe(429);
	expect(again.headers.get('cache-control')).toBe('no-store');
	expect(again.headers.get('retry-after')).toBe('5');
	expect(m.create).toHaveBeenCalledOnce();
	vi.setSystemTime(clock + 5_000);
	expect((await GET(ev(OK))).status).toBe(200);
	expect(m.create).toHaveBeenCalledTimes(2);
});

it('while a snapshot is being written, a parallel call gets 429', async () => {
	let finish!: () => void;
	m.create.mockImplementationOnce(
		() =>
			new Promise((resolve) => {
				finish = () => {
					const absPath = join(m.dir, 'snap.db');
					writeFileSync(absPath, 'DATENBANK');
					resolve({ filename: 'ip-cam-master-backup.db', absPath });
				};
			})
	);
	const first = GET(ev(OK));
	vi.setSystemTime(clock + 60_000); // even long after the start: still busy
	expect((await GET(ev(OK))).status).toBe(429);
	finish();
	expect((await first).status).toBe(200);
	expect(m.create).toHaveBeenCalledOnce();
});

it('a failing snapshot frees the route again', async () => {
	m.create.mockRejectedValueOnce(new Error('disk full'));
	await expect(GET(ev(OK))).rejects.toThrow('disk full');
	vi.setSystemTime(clock + 5_000);
	expect((await GET(ev(OK))).status).toBe(200);
});

it.each([
	['link in the app', { 'sec-fetch-site': 'same-origin', host: 'box.local' }],
	['typed address', { 'sec-fetch-site': 'none', host: 'box.local' }],
	['client without Sec-Fetch-Site', { host: 'box.local' }]
])('%s under the configured host: the file, no-store, snapshot removed', async (_n, headers) => {
	const res = await GET(ev(headers));
	expect(res.status).toBe(200);
	expect(res.headers.get('cache-control')).toBe('no-store');
	expect(await res.text()).toBe('DATENBANK');
	expect(existsSync(join(m.dir, 'snap.db'))).toBe(false);
});

it.each([
	['DNS rebinding', { 'sec-fetch-site': 'same-origin', host: 'evil.example' }],
	['cross-site', { 'sec-fetch-site': 'cross-site', host: 'box.local' }],
	['same-site', { 'sec-fetch-site': 'same-site', host: 'box.local' }],
	['no Host', { 'sec-fetch-site': 'same-origin' }]
])('%s: 403 no-store, no snapshot is made', async (_n, headers) => {
	const res = await GET(ev(headers));
	expect(res.status).toBe(403);
	expect(res.headers.get('cache-control')).toBe('no-store');
	expect(await res.text()).not.toContain('DATENBANK');
	expect(m.create).not.toHaveBeenCalled();
});
