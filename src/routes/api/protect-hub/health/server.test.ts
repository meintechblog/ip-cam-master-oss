// bridge readiness via GET :1984/api; streamCount from the bridge
// YAML built from the DB (the bridge's /api/streams is not registered).
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ bridge: vi.fn(), count: vi.fn(), busy: vi.fn(), fetch: vi.fn() }));
vi.mock('$lib/server/orchestration/protect-hub/bridge-lifecycle', () => ({ getBridgeStatus: mocks.bridge }));
vi.mock('$lib/server/orchestration/protect-hub/reconcile', () => ({
	configuredBridgeStreamCount: mocks.count,
	isReconcilerBusy: mocks.busy
}));

import { GET } from './+server';

beforeEach(() => {
	vi.clearAllMocks();
	mocks.bridge.mockReturnValue({ containerIp: '192.0.2.139', status: 'running', lastReconciledAt: null, lastDeployedYamlHash: null });
	mocks.count.mockReturnValue(4);
	mocks.busy.mockReturnValue(false);
	vi.stubGlobal('fetch', mocks.fetch);
});
afterEach(() => vi.unstubAllGlobals());

it('ready bridge: probes /api, streamCount from the configured YAML', async () => {
	mocks.fetch.mockResolvedValue(new Response('{"version":"1.9.14"}', { status: 200 }));
	const body = await (await GET({} as never)).json();
	expect(String(mocks.fetch.mock.calls[0][0])).toBe('http://192.0.2.139:1984/api');
	expect(body).toMatchObject({ ok: true, go2rtcReady: true, bridgeHealthy: true, streamCount: 4 });
});

it('go2rtc down: not ready, streamCount 0, YAML not consulted', async () => {
	mocks.fetch.mockRejectedValue(new Error('ECONNREFUSED'));
	const body = await (await GET({} as never)).json();
	expect(body).toMatchObject({ go2rtcReady: false, bridgeHealthy: false, streamCount: 0 });
	expect(mocks.count).not.toHaveBeenCalled();
});

it('YAML not buildable -> streamCount null (configuration error, not "no streams")', async () => {
	mocks.fetch.mockResolvedValue(new Response('{}', { status: 200 }));
	mocks.count.mockReturnValue(null);
	const body = await (await GET({} as never)).json();
	expect(body.streamCount).toBeNull();
});
