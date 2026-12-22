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
	// the route checks Same-Origin against the configured ORIGIN
	vi.stubEnv('ORIGIN', 'http://example.invalid');
	return handler({ params: { id: String(id++) }, url: new URL('http://example.invalid/'), request: new Request('http://example.invalid/', {
		method: 'POST', headers: { 'Content-Type': 'application/json', origin: 'http://example.invalid', 'sec-fetch-site': 'same-origin' },
		body: JSON.stringify({ ip, username: mocks.row.username, password: mocks.row.password, cameraType, test: true })
	}) } as never);
}

it('transports shell metacharacters only in the Basic header', async () => {
	fetchMock.mockImplementation(async () => new Response(new Uint8Array([0xff, 0xd8, 1, 0xff, 0xd9])));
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

it('also uses Basic fetch for a direct Mobotix JPEG', async () => {
	expect((await call('192.0.2.1', 'mobotix')).status).toBe(200);
	expect(fetchMock.mock.calls[0][0]).toContain('/record/current.jpg');
});
