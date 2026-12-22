import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
	exec: vi.fn(), execSync: vi.fn(), execFile: vi.fn(), spawn: vi.fn(), bambu: vi.fn(),
	credentials: { username: '`id`', password: 'a"$(touch /tmp/x)"', priority: 1 }
}));
vi.mock('node:child_process', () => mocks);
vi.mock('$lib/server/db/schema', () => ({ cameras: 'cameras', credentials: 'credentials' }));
vi.mock('$lib/server/db/client', () => ({ db: {
	select: () => ({ from: (table: string) => ({ all: () => table === 'credentials' ? [mocks.credentials] : [] }) })
} }));
vi.mock('$lib/server/services/crypto', () => ({ decrypt: (value: string) => value }));
vi.mock('$lib/server/services/bambu-discovery', () => ({
	discoverBambuDevices: mocks.bambu, normalizeBambuModel: (value: string) => value
}));
vi.mock('$lib/server/services/auth', () => ({ isYoloMode: () => false }));
import { POST } from './+server';

// the scan is a same-origin POST.
const ORIGIN = 'http://example.invalid';
function scan(url: URL) {
	vi.stubEnv('ORIGIN', ORIGIN);
	return POST({ url, request: new Request(url, { method: 'POST', headers: { origin: ORIGIN } }), locals: { user: { userId: 1 } } } as never);
}

const fetchMock = vi.fn();
beforeEach(() => {
	vi.clearAllMocks();
	mocks.bambu.mockResolvedValue([]);
	vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

it('discovers and names cameras with hostile credentials without spawning a shell', async () => {
	fetchMock.mockImplementation(async (_url, options) => new Response(
		options.headers ? '<title>Camera Live</title>' : '@VERSION 1.0'
	));
	const response = await scan(new URL('http://example.invalid/?subnet=192.168.2&start=1&end=1'));
	expect(await response.json()).toEqual({ cameras: [{ ip: '192.168.2.1', type: 'loxone', name: 'Camera', alreadyOnboarded: false }] });
	const options = fetchMock.mock.calls.find(([, options]) => options.headers)![1];
	expect(options.headers.Authorization).toBe(`Basic ${Buffer.from(`${mocks.credentials.username}:${mocks.credentials.password}`).toString('base64')}`);
	for (const mock of [mocks.exec, mocks.execSync, mocks.execFile, mocks.spawn]) expect(mock).not.toHaveBeenCalled();
});

it.each(['1.2.3.4;id', '$(id)'])('rejects an invalid subnet %s before scanning', async (subnet) => {
	const url = new URL('http://example.invalid/');
	url.searchParams.set('subnet', subnet);
	expect((await scan(url)).status).toBe(400);
	expect(fetchMock).not.toHaveBeenCalled();
	expect(mocks.bambu).not.toHaveBeenCalled();
});

it.each(['http://192.168.2.2/', '//example.invalid/', 'http://user:pass@192.168.2.1/'])('does not follow a redirect to %s', async (location) => {
	fetchMock.mockImplementation(async () => new Response('', { status: 302, headers: { location } }));
	const response = await scan(new URL('http://example.invalid/?subnet=192.168.2&start=1&end=1'));
	expect(await response.json()).toEqual({ cameras: [] });
	expect(fetchMock).toHaveBeenCalledTimes(2);
	expect(fetchMock.mock.calls.every(([url]) => url === 'http://192.168.2.1/')).toBe(true);
});

it.each(['/camera', 'https://192.168.2.1/camera'])('follows same-host redirects to %s', async (location) => {
	fetchMock.mockImplementation(async (url, options) => {
		if (options.headers) return new Response('<title>Camera Live</title>');
		if (url === 'http://192.168.2.1/') return new Response('', { status: 302, headers: { location } });
		return new Response('MOBOTIX');
	});
	const response = await scan(new URL('http://example.invalid/?subnet=192.168.2&start=1&end=1'));
	expect((await response.json()).cameras).toHaveLength(1);
	expect(fetchMock.mock.calls.some(([url]) => url === new URL(location, 'http://192.168.2.1/').href)).toBe(true);
});
