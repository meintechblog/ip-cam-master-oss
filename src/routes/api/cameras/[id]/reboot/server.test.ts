import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
	row: { id: 1, ip: '192.0.2.1', username: '`id`', password: 'a"$(touch /tmp/x)"', cameraType: 'mobotix', camera_type: 'mobotix', name: 'mobotix', priority: 1, fps: 20 },
	exec: vi.fn(), execSync: vi.fn(), execFile: vi.fn(), spawn: vi.fn(), save: vi.fn(), testMobotix: vi.fn()
}));
vi.mock('node:child_process', () => mocks);
vi.mock('$lib/server/db/client', () => ({ db: {
	select: () => ({ from: () => ({ where: () => ({ get: () => mocks.row }), all: () => [mocks.row] }) }),
	update: () => ({ set: () => ({ where: () => ({ run: mocks.save }) }) })
} }));
vi.mock('$lib/server/db/schema', () => ({ cameras: { id: 'id' }, credentials: {} }));
vi.mock('drizzle-orm', () => ({ eq: vi.fn() }));
vi.mock('$lib/server/services/crypto', () => ({ decrypt: (value: string) => value, encrypt: (value: string) => value }));
vi.mock('$lib/server/services/onboarding', () => ({ BAMBU_ADOPTION_USERNAME: 'bambu', testMobotixConnection: mocks.testMobotix }));
import { POST as handler } from './+server';

const fetchMock = vi.fn();
let id = 100;
beforeEach(() => {
	vi.clearAllMocks();
	mocks.row.ip = '192.0.2.1';
	mocks.row.camera_type = 'mobotix';
	mocks.execFile.mockImplementation((_file, _args, _options, callback) => callback(null, { stdout: '{"streams":[]}' }));
	vi.stubGlobal('fetch', fetchMock);
	fetchMock.mockImplementation(async () => new Response('OK'));
});
afterEach(() => vi.unstubAllGlobals());

function call(ip = '192.0.2.1', cameraType = 'loxone') {
	mocks.row.ip = ip;
	return handler({ params: { id: String(id++) }, request: new Request('http://example.invalid/', {
		method: 'POST', headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ ip, username: mocks.row.username, password: mocks.row.password, cameraType, test: true })
	}) } as never);
}

it('transports shell metacharacters only in the Basic header', async () => {
	
	const result = await call();
	expect(result.status).toBe(200);
	expect(fetchMock).toHaveBeenCalled();
	for (const [url, options] of fetchMock.mock.calls) {
		expect(url).not.toContain(mocks.row.password);
		expect(options.headers.Authorization).toBe(`Basic ${Buffer.from(`${mocks.row.username}:${mocks.row.password}`).toString('base64')}`);
	}
	expect(mocks.exec).not.toHaveBeenCalled();
	expect(mocks.execSync).not.toHaveBeenCalled();
	expect(mocks.spawn).not.toHaveBeenCalled();
	for (const [, args, options] of mocks.execFile.mock.calls) {
		expect(Array.isArray(args)).toBe(true);
		expect(options.shell).toBeUndefined();
		expect(args.every((arg: unknown) => !String(arg).includes(mocks.row.username))).toBe(true);
		expect(args.every((arg: unknown) => !String(arg).includes(mocks.row.password))).toBe(true);
	}
});

it.each(['1.2.3.4;id', '$(id)'])('rejects invalid IP %s before I/O', async (ip) => {
	expect((await call(ip)).status).toBe(400);
	expect(fetchMock).not.toHaveBeenCalled();
	expect(mocks.execFile).not.toHaveBeenCalled();
	expect(mocks.testMobotix).not.toHaveBeenCalled();
});

it('retains the reboot fallback and Loxone paths', async () => {
	fetchMock.mockResolvedValueOnce(new Response('')).mockResolvedValueOnce(new Response(''));
	expect(await (await call()).json()).toEqual({ success: true });
	expect(fetchMock.mock.calls[1][0]).toContain('/control/rcontrol');
	mocks.row.camera_type = 'loxone';
	fetchMock.mockResolvedValueOnce(new Response('reboot'));
	expect(await (await call()).json()).toEqual({ success: true });
});
