import { beforeEach, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({ execCommand: vi.fn().mockResolvedValue({ code: 0 }), dispose: vi.fn() }));
vi.mock('$lib/server/services/ssh', () => ({ connectToProxmox: async () => mocks }));
vi.mock('$lib/server/db/schema', () => ({ cameras: { id: 'id' } }));
vi.mock('drizzle-orm', () => ({ eq: vi.fn() }));
vi.mock('$lib/server/db/client', () => ({ db: {
	select: () => ({ from: () => ({ where: () => ({ get: () => ({ vmid: 200 }) }) }) }),
	update: () => ({ set: () => ({ where: () => ({ run: vi.fn() }) }) })
} }));
import { PUT } from './+server';

beforeEach(() => {
	vi.clearAllMocks();
	mocks.execCommand.mockReset().mockResolvedValue({ code: 0 });
});

it('keeps the derived hostname in the SSH stdin argument array', async () => {
	const response = await PUT({ params: { id: '1' }, request: new Request('http://example.invalid/', {
		method: 'PUT', body: JSON.stringify({ name: 'a"$(touch /tmp/x)"`id`' })
	}) } as never);
	expect(await response.json()).toEqual({ success: true });
	const [command, options] = mocks.execCommand.mock.calls[0];
	expect(command).not.toContain('touch');
	expect(JSON.parse(options.stdin).argv).toEqual(['pct', 'set', '200', '-hostname', 'cam-atouchtmpxid']);
	expect(mocks.dispose).toHaveBeenCalledOnce();
});

it('disposes SSH even when the rename fails', async () => {
	mocks.execCommand.mockRejectedValue(new Error('connection lost'));
	const response = await PUT({ params: { id: '1' }, request: new Request('http://example.invalid/', {
		method: 'PUT', body: JSON.stringify({ name: 'Camera' })
	}) } as never);
	expect(await response.json()).toEqual({ success: true });
	expect(mocks.dispose).toHaveBeenCalledOnce();
});
