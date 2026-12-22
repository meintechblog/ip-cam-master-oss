// restore only with a login and from the app itself; a host
// changed in the uploaded file drops its bound secrets before the swap.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const m = vi.hoisted(() => ({ yolo: false, dir: '', unbind: vi.fn(), swap: vi.fn(), pre: vi.fn(), valid: true, rmFail: false }));
vi.mock('$lib/server/services/auth', () => ({ isYoloMode: () => m.yolo }));
// removing the scratch dir may fail (EIO) after a successful swap.
vi.mock('node:fs', async (orig) => {
	const real = await orig<typeof import('node:fs')>();
	return {
		...real,
		rmSync: (p: string, o?: object) => {
			if (m.rmFail && /[\\/]ipcam-restore-[^\\/]*$/.test(String(p))) throw Object.assign(new Error('EIO'), { code: 'EIO' });
			return real.rmSync(p, o as never);
		}
	};
});
vi.mock('$lib/server/db/client', () => ({ get DB_ABS_PATH() { return join(m.dir, 'live.db'); }, sqlite: { live: true } }));
vi.mock('$lib/server/services/settings', () => ({
	getSetting: async (key: string) => ({ proxmox_host: '192.0.2.16', unifi_host: '192.0.2.1', udm_ssh_host_key: '192.0.2.1 SHA256:x' } as Record<string, string>)[key] ?? null,
	HOST_BOUND_SECRETS: { proxmox_host: ['proxmox_token_secret'], unifi_host: ['unifi_password', 'udm_ssh_password'] },
	HOST_KEY_PINS: { udm_ssh_host_key: 'udm_ssh_password', proxmox_ssh_host_key: 'proxmox_ssh_password' }
}));
vi.mock('$lib/server/services/backup', () => ({
	validateAndRestore: () => (m.valid ? { ok: true, stagedPath: join(m.dir, 'live.db.restore-pending') } : { ok: false, error: 'integrity_failed' }),
	unbindMovedSecrets: m.unbind,
	replaceLiveDatabase: m.swap,
	backupBeforeRestore: m.pre
}));
let POST: typeof import('./+server').POST;

vi.stubEnv('ORIGIN', 'http://box.local');
const url = new URL('http://box.local/api/backup/restore');
function ev(headers: Record<string, string> = { origin: 'http://box.local', 'sec-fetch-site': 'same-origin' }) {
	const form = new FormData();
	form.set('confirmed', 'true');
	form.set('file', new File([new Uint8Array([1, 2, 3])], 'backup.db'));
	return { request: new Request(url, { method: 'POST', headers, body: form }), url } as never;
}

// TMPDIR points into m.dir per test (scratch check); the test dirs themselves stay in the real tmpdir.
const BASE_TMP = tmpdir();
let exit: ReturnType<typeof vi.spyOn>;
beforeEach(async () => {
	// the restore lock is module state: a fresh module per test
	vi.resetModules();
	({ POST } = await import('./+server'));
	m.yolo = false;
	m.dir = mkdtempSync(join(BASE_TMP, 'ipcam-restore-route-'));
	writeFileSync(join(m.dir, 'live.db'), 'ALT');
	writeFileSync(join(m.dir, 'live.db-wal'), 'ALTES WAL');
	writeFileSync(join(m.dir, 'live.db-shm'), 'ALTES SHM');
	mkdirSync(join(m.dir, 'tmp'));
	vi.stubEnv('TMPDIR', join(m.dir, 'tmp'));
	m.valid = true;
	m.swap.mockReset();
	// stand-in for the real swap (its SQLite behaviour is tested in backup.test.ts)
	m.swap.mockImplementation((_live: unknown, livePath: string, staged: string) => {
		rmSync(livePath + '-wal', { force: true });
		rmSync(livePath + '-shm', { force: true });
		writeFileSync(livePath, readFileSync(staged));
		rmSync(staged);
		return { ok: true };
	});
	m.pre.mockReset();
	m.pre.mockImplementation(async () => {
		writeFileSync(join(m.dir, 'vor-restore.db'), readFileSync(join(m.dir, 'live.db')));
		return join(m.dir, 'vor-restore.db');
	});
	m.unbind.mockReset();
	m.unbind.mockImplementation((path: string) => writeFileSync(path, 'ENTBUNDEN'));
	vi.useFakeTimers();
	exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
});
afterEach(() => {
	vi.useRealTimers();
	exit.mockRestore();
	rmSync(m.dir, { recursive: true, force: true });
});

it('YOLO mode: 403, live database untouched', async () => {
	m.yolo = true;
	expect((await POST(ev())).status).toBe(403);
	expect(readFileSync(join(m.dir, 'live.db'), 'utf8')).toBe('ALT');
	expect(m.unbind).not.toHaveBeenCalled();
});

it.each([
	['cross-site', { origin: 'http://box.local', 'sec-fetch-site': 'cross-site' }],
	['foreign origin', { origin: 'http://evil.example' }],
	['no origin', {}]
])('%s: 403, live database untouched', async (_n, headers) => {
	const res = await POST(ev(headers as Record<string, string>));
	expect(res.status).toBe(403);
	expect(res.headers.get('cache-control')).toBe('no-store');
	expect(readFileSync(join(m.dir, 'live.db'), 'utf8')).toBe('ALT');
});

it('logged in, same origin: secrets of changed hosts are dropped in the upload before it replaces the live database', async () => {
	const res = await POST(ev());
	expect(res.status).toBe(200);
	expect(m.unbind).toHaveBeenCalledOnce();
	expect(m.unbind.mock.calls[0][1]).toEqual({ proxmox_host: '192.0.2.16', unifi_host: '192.0.2.1' });
	// the pins of this box, so a file with none or another one loses the password
	expect(m.unbind.mock.calls[0][3]).toEqual({
		udm_ssh_host_key: { current: '192.0.2.1 SHA256:x', secret: 'udm_ssh_password' },
		proxmox_ssh_host_key: { current: null, secret: 'proxmox_ssh_password' }
	});
	// the live database is the upload after unbinding, not the raw upload
	expect(readFileSync(join(m.dir, 'live.db'), 'utf8')).toBe('ENTBUNDEN');
});

// the staged upload is owner only, also over a leftover file with another mode
it.each([
	['no leftover', false],
	['leftover 0644 from an earlier run', true]
])('staged upload is written 0600 (%s)', async (_n, leftover) => {
	const staged = join(m.dir, 'live.db.restore-pending');
	if (leftover) {
		writeFileSync(staged, 'ALTREST', { mode: 0o644 });
		chmodSync(staged, 0o644);
	}
	let mode = -1;
	let content = '';
	m.swap.mockImplementation((_live: unknown, livePath: string, p: string) => {
		mode = statSync(p).mode & 0o777;
		content = readFileSync(p, 'utf8');
		writeFileSync(livePath, readFileSync(p));
		rmSync(p);
		return { ok: true };
	});
	const res = await POST(ev());
	expect(res.status).toBe(200);
	expect(mode).toBe(0o600);
	expect(content).toBe('ENTBUNDEN');
});

it('the swap gets the live connection, the live path and the staged upload after unbinding; scratch dir removed', async () => {
	const res = await POST(ev());
	expect(res.status).toBe(200);
	expect(m.swap).toHaveBeenCalledOnce();
	const [live, livePath, staged] = m.swap.mock.calls[0];
	expect(live).toEqual({ live: true });
	expect(livePath).toBe(join(m.dir, 'live.db'));
	expect(staged).toBe(join(m.dir, 'live.db.restore-pending'));
	expect(m.unbind.mock.invocationCallOrder[0]).toBeLessThan(m.swap.mock.invocationCallOrder[0]);
	expect(readFileSync(join(m.dir, 'live.db'), 'utf8')).toBe('ENTBUNDEN');
	expect(readdirSync(join(m.dir, 'tmp'))).toEqual([]);
});

it('a refused upload leaves no scratch dir and touches neither the live file nor its WAL', async () => {
	m.valid = false;
	const res = await POST(ev());
	expect(res.status).toBe(400);
	expect(readdirSync(join(m.dir, 'tmp'))).toEqual([]);
	expect(readFileSync(join(m.dir, 'live.db'), 'utf8')).toBe('ALT');
	expect(readFileSync(join(m.dir, 'live.db-wal'), 'utf8')).toBe('ALTES WAL');
	expect(m.swap).not.toHaveBeenCalled();
});

it.each([
	['untouched (checkpoint busy)', false, false],
	['touched (failure after -wal/-shm removed)', true, true]
])('swap fails %s → io_error, staged file removed, restart only when touched', async (_n, touched, restart) => {
	m.swap.mockImplementation(() => ({ ok: false, touched }));
	const res = await POST(ev());
	expect(res.status).toBe(500);
	expect(existsSync(join(m.dir, 'live.db.restore-pending'))).toBe(false);
	expect(readdirSync(join(m.dir, 'tmp'))).toEqual([]);
	vi.advanceTimersByTime(1000);
	if (restart) expect(exit).toHaveBeenCalledWith(75); // non-zero, Restart=on-failure
	else expect(exit).not.toHaveBeenCalled();
});

it('a copy of the current state is written before the swap', async () => {
	const res = await POST(ev());
	expect(res.status).toBe(200);
	expect(m.pre).toHaveBeenCalledOnce();
	expect(m.pre.mock.invocationCallOrder[0]).toBeLessThan(m.swap.mock.invocationCallOrder[0]);
	expect(readFileSync(join(m.dir, 'vor-restore.db'), 'utf8')).toBe('ALT');
});

it('copy fails → io_error, no swap, live file and WAL untouched, staged file removed, no restart', async () => {
	m.pre.mockRejectedValue(new Error('disk full'));
	const res = await POST(ev());
	expect(res.status).toBe(500);
	expect(m.swap).not.toHaveBeenCalled();
	expect(readFileSync(join(m.dir, 'live.db'), 'utf8')).toBe('ALT');
	expect(readFileSync(join(m.dir, 'live.db-wal'), 'utf8')).toBe('ALTES WAL');
	expect(existsSync(join(m.dir, 'live.db.restore-pending'))).toBe(false);
	vi.advanceTimersByTime(1000);
	expect(exit).not.toHaveBeenCalled();
});

// .restore-pending is shared, so restores are exclusive until the restart
it('a second restore while one waits for the copy is refused with 409, the first one installs its own file', async () => {
	let release!: () => void;
	m.pre.mockImplementationOnce(() => new Promise<string>((res) => { release = () => res('kopie'); }));
	const first = POST(ev());
	await vi.waitFor(() => expect(m.pre).toHaveBeenCalledOnce());
	const second = await POST(ev());
	expect(second.status).toBe(409);
	expect((await second.json()).error).toBe('restore_in_progress');
	expect(m.unbind).toHaveBeenCalledOnce();
	release();
	expect((await first).status).toBe(200);
	expect(m.swap).toHaveBeenCalledOnce();
	// after success the lock stays until the restart
	expect((await POST(ev())).status).toBe(409);
	vi.advanceTimersByTime(1000);
	// ip-cam-master.service has Restart=on-failure; exit 0 left the service down.
	expect(exit).toHaveBeenCalledWith(75);
});

it('the unit restarts the service only after a failing exit, so the restore exits non-zero', () => {
	const unit = readFileSync(join(process.cwd(), 'ip-cam-master.service'), 'utf8');
	expect(unit).toMatch(/^Restart=on-failure$/m);
});

it.each([
	['refused upload', () => { m.valid = false; }],
	['copy fails', () => { m.pre.mockRejectedValue(new Error('disk full')); }],
	['swap fails untouched', () => { m.swap.mockImplementation(() => ({ ok: false, touched: false })); }]
])('lock is released when nothing was swapped (%s)', async (_n, breakIt) => {
	breakIt();
	expect((await POST(ev())).status).not.toBe(200);
	m.valid = true;
	m.pre.mockReset();
	m.pre.mockResolvedValue('kopie');
	m.swap.mockReset();
	m.swap.mockReturnValue({ ok: true });
	expect((await POST(ev())).status).toBe(200);
});

it('after a swap failure with touched files the lock stays (restart pending)', async () => {
	m.swap.mockImplementation(() => ({ ok: false, touched: true }));
	expect((await POST(ev())).status).toBe(500);
	expect((await POST(ev())).status).toBe(409);
});

it('scratch cleanup fails after a successful swap → restart is still scheduled, lock stays', async () => {
	m.rmFail = true;
	try {
		const first = await POST(ev());
		expect(m.swap).toHaveBeenCalledOnce();
		expect(first.status).toBe(200);
		expect((await POST(ev())).status).toBe(409);
		vi.advanceTimersByTime(1000);
		expect(exit).toHaveBeenCalledWith(75);
	} finally {
		m.rmFail = false;
	}
});
