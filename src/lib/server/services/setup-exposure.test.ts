// containers with an older setup are found by status codes only.
import { beforeEach, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({ fetch: vi.fn(), options: vi.fn(), event: vi.fn(), read: vi.fn() }));
vi.mock('$lib/server/rtsps-check', () => ({ rtspOptionsStatus: m.options, describeRtsp: vi.fn() }));
vi.mock('./events', () => ({ storeHealthEvent: m.event }));

const DAY = 24 * 60 * 60_000;
const cam = { id: 1, name: 'Hof', containerIp: '192.0.2.50' };

/** Answers per "port/path"; everything else is refused. The body must never be read. */
function network(answers: Record<string, number>) {
	m.fetch.mockImplementation(async (url: string) => {
		const u = new URL(url);
		const status = answers[`${u.port}${u.pathname}`];
		if (!status) throw new Error('ECONNREFUSED');
		return { status, body: { cancel: async () => {} }, text: m.read, json: m.read, arrayBuffer: m.read };
	});
}

let mod: typeof import('./setup-exposure');
beforeEach(async () => {
	vi.resetModules();
	vi.resetAllMocks();
	vi.stubGlobal('fetch', m.fetch);
	mod = await import('./setup-exposure');
});

it.each([
	['current setup', { '8580/api': 404 }, 401, false],
	['stopped container', {}, null, false],
	['API on 1984 (older setup)', { '1984/api': 200, '8580/api': 200 }, 200, true],
	['API on 1984 that refuses the path', { '1984/api': 404 }, 401, true],
	['raw proxy on 8580', { '8580/api': 200 }, 401, true],
	['8556 without a login', { '8580/api': 404 }, 200, true]
])('%s', async (_name, answers, rtsp, exposed) => {
	network(answers as Record<string, number>);
	m.options.mockResolvedValue(rtsp);
	expect(await mod.isContainerExposed('192.0.2.50')).toBe(exposed);
	expect(m.read).not.toHaveBeenCalled();
});

it('checks once a day, reports a new finding once and clears it after the refresh', async () => {
	network({ '1984/api': 200 });
	m.options.mockResolvedValue(401);
	expect(mod.isSetupOutdated(1)).toBe(false);
	await mod.checkSetupExposure(cam, 0);
	expect(mod.isSetupOutdated(1)).toBe(true);
	const calls = m.fetch.mock.calls.length;
	await mod.checkSetupExposure(cam, DAY - 1);
	expect(m.fetch.mock.calls.length).toBe(calls);
	await mod.checkSetupExposure(cam, DAY);
	expect(m.fetch.mock.calls.length).toBeGreaterThan(calls);
	expect(m.event).toHaveBeenCalledOnce();

	mod.forgetSetupExposure(1);
	expect(mod.isSetupOutdated(1)).toBe(false);
	network({ '8580/api': 404 });
	await mod.checkSetupExposure(cam, DAY + 1);
	expect(mod.isSetupOutdated(1)).toBe(false);
	expect(m.event).toHaveBeenCalledOnce();
});

it('drops a result that a refresh overtook', async () => {
	network({ '1984/api': 200 });
	let answer = (_status: number) => {};
	m.options.mockImplementationOnce(() => new Promise<number>((done) => (answer = done)));
	const check = mod.checkSetupExposure(cam, 0);
	mod.forgetSetupExposure(1);
	answer(200);
	await check;
	expect(mod.isSetupOutdated(1)).toBe(false);
	expect(m.event).not.toHaveBeenCalled();
});

it.each([
	['current', { '1984/api': 200, '1984/api/streams': 404, '1984/api/ws': 404 }, 0],
	['older setup, streams path answers', { '1984/api/streams': 200, '1984/api/ws': 400 }, 1],
	['older setup, only the ws path answers', { '1984/api/streams': 404, '1984/api/ws': 400 }, 1]
])('hub bridge, %s configuration', async (_name, answers, events) => {
	network(answers as Record<string, number>);
	await mod.checkBridgeExposure('192.0.2.139', 0);
	await mod.checkBridgeExposure('192.0.2.139', 1);
	expect(m.event).toHaveBeenCalledTimes(events as number);
	expect(m.read).not.toHaveBeenCalled();
});
