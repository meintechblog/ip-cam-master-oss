import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
	settings: { proxmox_host: '192.0.2.1:8006', proxmox_token_id: '`id`', proxmox_token_secret: 'a"$(touch /tmp/x)"' },
	fetch: vi.fn(),
	agents: [] as { close: ReturnType<typeof vi.fn> }[],
	settingsError: null as Error | null,
	exec: vi.fn(), execSync: vi.fn(), execFile: vi.fn(), spawn: vi.fn()
}));
vi.mock('node:child_process', () => mocks);
vi.mock('$lib/server/services/settings', () => ({
	getSettings: async () => {
		if (mocks.settingsError) throw mocks.settingsError;
		return mocks.settings;
	}
}));
vi.mock('undici', () => ({
	fetch: mocks.fetch,
	Agent: class {
		close = vi.fn();
		options: unknown;
		constructor(options: unknown) { this.options = options; mocks.agents.push(this); }
	}
}));
import { GET } from './+server';

const fetchMock = mocks.fetch;
beforeEach(() => {
	vi.clearAllMocks();
	mocks.agents.length = 0;
	mocks.settings.proxmox_host = '192.0.2.1:8006';
	mocks.settingsError = null;
	vi.stubGlobal('fetch', vi.fn(() => { throw new Error('Global fetch must not receive an undici dispatcher'); }));
});
afterEach(() => vi.unstubAllGlobals());

it('keeps tokens in headers, encodes node path segments, and closes per-request TLS agents', async () => {
	const node = 'a"$(touch /tmp/x)"`id`';
	fetchMock
		.mockResolvedValueOnce(Response.json({ data: [{ node }] }))
		.mockResolvedValueOnce(Response.json({ data: [{ type: 'bridge', iface: 'vmbr0' }] }))
		.mockResolvedValueOnce(Response.json({ data: [] }));
	const result = await GET({} as never);
	expect(await result.json()).toEqual({ bridges: [{ name: 'vmbr0', comment: '' }], storages: [] });
	expect(fetchMock.mock.calls[1][0]).toContain(encodeURIComponent(node));
	for (const [url, options] of fetchMock.mock.calls) {
		expect(url).not.toContain(mocks.settings.proxmox_token_secret);
		expect(options.headers.Authorization).toBe(`PVEAPIToken=\`id\`=${mocks.settings.proxmox_token_secret}`);
		expect(options.dispatcher.options.connect.rejectUnauthorized).toBe(false);
		expect(options.redirect).toBe('manual');
	}
	expect(mocks.agents).toHaveLength(3);
	for (const agent of mocks.agents) expect(agent.close).toHaveBeenCalledOnce();
	expect(mocks.exec).not.toHaveBeenCalled();
	expect(mocks.execSync).not.toHaveBeenCalled();
	expect(mocks.execFile).not.toHaveBeenCalled();
	expect(mocks.spawn).not.toHaveBeenCalled();
});

it.each(['1.2.3.4;id', '$(id)'])('rejects invalid host %s using the existing error response', async (host) => {
	mocks.settings.proxmox_host = host;
	expect((await (await GET({} as never)).json()).error).toBeTruthy();
	expect(fetchMock).not.toHaveBeenCalled();
});

it('closes the agent when fetch fails', async () => {
	fetchMock.mockRejectedValue(new Error('timeout'));
	await GET({} as never);
	expect(mocks.agents[0].close).toHaveBeenCalledOnce();
});

it('an error quoting the token answers without any spelling of the secret', async () => {
	const secret = mocks.settings.proxmox_token_secret;
	fetchMock.mockRejectedValue(new Error(`401 Authorization: PVEAPIToken=\`id\`=${secret} / ${encodeURIComponent(secret)}`));
	const body = await (await GET({} as never)).json();
	expect(body.error).toContain('***');
	expect(body.error).not.toContain(secret);
	expect(body.error).not.toContain(encodeURIComponent(secret));
	expect(body.error).not.toContain('touch');
});

it('settings unreadable: fixed text, never the raw DB error', async () => {
	mocks.settingsError = new Error('SQLITE_CORRUPT: rohe-db-meldung');
	const body = await (await GET({} as never)).json();
	expect(body).toEqual({ bridges: [], storages: [], error: 'Proxmox-Fehler – Details im Server-Log' });
	expect(fetchMock).not.toHaveBeenCalled();
});
