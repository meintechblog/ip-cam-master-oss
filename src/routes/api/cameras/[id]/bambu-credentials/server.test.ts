import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
	camera: {
		id: 1, vmid: 301, cameraType: 'bambu', ip: '192.0.2.5',
		containerIp: '192.0.2.6' as string | null, streamName: 'printer'
	},
	save: vi.fn(), encrypt: vi.fn(), remove: vi.fn(), add: vi.fn(), fetch: vi.fn(), refresh: vi.fn(), forget: vi.fn()
}));
vi.mock('$lib/server/db/client', () => ({ db: {
	select: () => ({ from: () => ({ where: () => ({ get: () => mocks.camera }) }) }),
	update: () => ({ set: (values: unknown) => {
		mocks.save(values);
		return { where: () => ({ run: vi.fn() }) };
	} })
} }));
vi.mock('$lib/server/db/schema', () => ({ cameras: { id: 'id' } }));
vi.mock('drizzle-orm', () => ({ eq: vi.fn() }));
vi.mock('$lib/server/services/crypto', () => ({
	encrypt: mocks.encrypt, decrypt: vi.fn()
}));
vi.mock('$lib/server/services/bambu-mqtt', () => ({
	removeBambuSubscriber: mocks.remove, addBambuSubscriber: mocks.add
}));
vi.mock('$lib/server/services/onboarding', () => ({ refreshContainerSetup: mocks.refresh }));
vi.mock('$lib/server/services/setup-exposure', () => ({ forgetSetupExposure: mocks.forget }));

import { PATCH } from './+server';

const SECRET = 'GEHEIM-ATTRAPPE-123';

function patch(accessCode: string) {
	return PATCH({
		params: { id: '1' },
		request: new Request('http://example.invalid/', {
			method: 'PATCH', headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ accessCode })
		})
	} as never);
}

beforeEach(() => {
	vi.clearAllMocks();
	mocks.camera.containerIp = '192.0.2.6';
	mocks.encrypt.mockReturnValue('encrypted-code');
	mocks.add.mockResolvedValue(undefined);
	mocks.refresh.mockResolvedValue(undefined);
	mocks.fetch.mockResolvedValue(new Response('OK'));
	vi.stubGlobal('fetch', mocks.fetch);
});
afterEach(() => vi.unstubAllGlobals());

it('stores the code, refreshes the whole container setup and reconnects MQTT — no go2rtc API call', async () => {
	const response = await patch(SECRET);

	expect(response.status).toBe(200);
	expect(await response.json()).toEqual({ success: true });
	expect(mocks.encrypt).toHaveBeenCalledWith(SECRET);
	expect(mocks.save).toHaveBeenCalledWith(expect.objectContaining({ accessCode: 'encrypted-code' }));
	// not only go2rtc.yaml: the ONVIF server setup is refreshed too (8556 needs the login).
	expect(mocks.refresh).toHaveBeenCalledWith(1);
	expect(mocks.forget).toHaveBeenCalledWith(1);
	// PUT :1984/api/streams is not registered any more.
	expect(mocks.fetch).not.toHaveBeenCalled();
	expect(mocks.remove).toHaveBeenCalledWith(1);
	expect(mocks.add).toHaveBeenCalledWith(1);
});

it('a failed config refresh is non-fatal and logs no secret or error text', async () => {
	const error = vi.spyOn(console, 'error').mockImplementation(() => {});
	mocks.refresh.mockRejectedValue(new Error(`ssh failed: rtspx://bblp:${SECRET}@192.0.2.5`));

	const response = await patch(SECRET);

	expect(response.status).toBe(200);
	const body = await response.json();
	expect(body).toMatchObject({ success: true, containerUpdated: false });
	expect(body.warning).toMatch(/nicht aktualisiert/);
	expect(mocks.forget).not.toHaveBeenCalled();
	expect(JSON.stringify(body)).not.toContain(SECRET);
	expect(error).toHaveBeenCalledOnce();
	expect(JSON.stringify(error.mock.calls)).not.toContain(SECRET);
	expect(mocks.add).toHaveBeenCalledWith(1);
});

it('skips the config refresh without a container', async () => {
	mocks.camera.containerIp = null;
	const response = await patch(SECRET);
	expect(response.status).toBe(200);
	expect(mocks.refresh).not.toHaveBeenCalled();
});
