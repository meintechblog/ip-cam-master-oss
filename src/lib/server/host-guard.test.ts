// host check against DNS rebinding and
// loopback routes that check the socket address, not only the Host header.
import { describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({ write: vi.fn(), stop: vi.fn(), run: vi.fn(async () => undefined) }));
vi.mock('$lib/server/services/update-state-store', () => ({ writeUpdateState: m.write }));
vi.mock('$lib/server/services/scheduler', () => ({ stopScheduler: m.stop }));
vi.mock('$lib/server/db/client', () => ({ db: { run: m.run } }));

import { checkHost, clientAddressOf, hasProxyHeaders, isLoopbackAddress, isLoopbackRequest, normalizeHost } from './host-guard';
import { POST as ackRollback } from '../../routes/api/update/ack-rollback/+server';
import { POST as drain } from '../../routes/api/internal/prepare-for-shutdown/+server';

const ENV = { ORIGIN: 'http://192.168.3.50' };

describe('normalizeHost', () => {
	it.each([
		['192.168.3.50', '192.168.3.50:80'],
		['192.168.3.50:80', '192.168.3.50:80'],
		['BOX.Local.', 'box.local:80'],
		['box.local:8080', 'box.local:8080'],
		['[::1]', '[::1]:80'],
		['[FE80::1]:80', '[fe80::1]:80']
	])('%s → %s', (v, want) => expect(normalizeHost(v, 'http:')).toBe(want));

	it.each(['', '   ', 'a b', 'evil.example/x', 'u@box.local', 'box.local?x', 'box.local#x', 'box\\local', '[::1', 'box:99999'])(
		'%j → null',
		(v) => expect(normalizeHost(v, 'http:')).toBeNull()
	);

	it('https: default port 443', () => expect(normalizeHost('box.local', 'https:')).toBe('box.local:443'));
});

describe('isLoopbackAddress', () => {
	it.each(['127.0.0.1', '127.1.2.3', '::1', '::ffff:127.0.0.1'])('%s is loopback', (a) => expect(isLoopbackAddress(a)).toBe(true));
	it.each(['192.168.1.10', '::ffff:192.168.1.10', '10.127.0.1', '', null, 'fe80::1', '128.0.0.1'])('%j is not', (a) =>
		expect(isLoopbackAddress(a as string | null)).toBe(false)
	);
});

describe('checkHost', () => {
	it.each([
		['the ORIGIN host', '192.168.3.50', '192.168.3.20'],
		['ORIGIN host with default port', '192.168.3.50:80', '192.168.3.20'],
		['loopback name from loopback (update.sh)', '127.0.0.1', '127.0.0.1'],
		['localhost with port from ::1 (vite dev)', 'localhost:5173', '::1'],
		['[::1] from IPv4-mapped loopback', '[::1]', '::ffff:127.0.0.1']
	])('allowed: %s', (_n, host, client) => expect(checkHost(host, client, ENV)).toEqual({ ok: true }));

	it.each([
		['DNS rebinding (own host name)', 'evil.example', '192.168.3.20', 'host_not_allowed'],
		['rebinding with the right port', 'evil.example:80', '192.168.3.20', 'host_not_allowed'],
		['ORIGIN host, other port', '192.168.3.50:8080', '192.168.3.20', 'host_not_allowed'],
		['alias not configured', 'box.local', '192.168.3.20', 'host_not_allowed'],
		['loopback name from the LAN', 'localhost', '192.168.3.20', 'loopback_name_from_lan'],
		['127.0.0.1 from the LAN', '127.0.0.1', '192.168.3.20', 'loopback_name_from_lan'],
		['127.0.0.1 without client address', '127.0.0.1', null, 'loopback_name_from_lan'],
		['no Host', null, '192.168.3.20', 'no_host'],
		['broken Host', 'a b', '192.168.3.20', 'no_host']
	])('refused: %s', (_n, host, client, reason) => expect(checkHost(host, client, ENV)).toEqual({ ok: false, reason }));

	it('loopback name from loopback via a local proxy (forwarding headers) is refused on all paths', () => {
		for (const h of ['forwarded', 'x-forwarded-for', 'x-forwarded-host', 'x-real-ip', 'via']) {
			const proxied = hasProxyHeaders(new Headers({ [h]: '192.168.1.10' }));
			expect(proxied, h).toBe(true);
			expect(checkHost('localhost', '127.0.0.1', ENV, proxied)).toEqual({ ok: false, reason: 'loopback_via_proxy' });
		}
		expect(hasProxyHeaders(new Headers({ host: '127.0.0.1' }))).toBe(false);
		// the ORIGIN host through a proxy that keeps Host stays allowed
		expect(checkHost('192.168.3.50', '127.0.0.1', ENV, true)).toEqual({ ok: true });
	});

	it('ALLOWED_HOSTS adds names (normalised, with or without port); X-Forwarded-Host plays no part', () => {
		const env = { ...ENV, ALLOWED_HOSTS: ' Box.Local. , nvr.lan:80,, kaputt/x ' };
		expect(checkHost('box.local', '192.168.3.20', env)).toEqual({ ok: true });
		expect(checkHost('BOX.LOCAL:80', '192.168.3.20', env)).toEqual({ ok: true });
		expect(checkHost('nvr.lan', '192.168.3.20', env)).toEqual({ ok: true });
		expect(checkHost('kaputt', '192.168.3.20', env).ok).toBe(false);
		expect(checkHost('evil.example', '192.168.3.20', env).ok).toBe(false);
	});

	it('without a valid ORIGIN: everything but loopback is refused (fail closed)', () => {
		for (const env of [{}, { ORIGIN: '' }, { ORIGIN: 'kein-url' }, { ORIGIN: 'ftp://192.168.3.50' }]) {
			expect(checkHost('192.168.3.50', '192.168.3.20', env)).toEqual({ ok: false, reason: 'no_origin' });
			expect(checkHost('127.0.0.1', '127.0.0.1', env)).toEqual({ ok: true });
		}
	});

	it('https ORIGIN: Host with :443 or without port matches, :80 does not', () => {
		const env = { ORIGIN: 'https://box.local' };
		expect(checkHost('box.local', '192.168.3.20', env)).toEqual({ ok: true });
		expect(checkHost('box.local:443', '192.168.3.20', env)).toEqual({ ok: true });
		expect(checkHost('box.local:80', '192.168.3.20', env).ok).toBe(false);
	});
});

describe('loopback routes: Host header alone is not enough', () => {
	const req = (host: string) => new Request('http://127.0.0.1/x', { method: 'POST', headers: { host } });
	it('isLoopbackRequest needs loopback name AND loopback socket', () => {
		expect(isLoopbackRequest(req('127.0.0.1'), '127.0.0.1')).toBe(true);
		expect(isLoopbackRequest(req('localhost:80'), '::1')).toBe(true);
		expect(isLoopbackRequest(req('localhost'), '192.168.1.10')).toBe(false);
		expect(isLoopbackRequest(req('192.168.3.50'), '127.0.0.1')).toBe(false);
		expect(isLoopbackRequest(req('127.0.0.1'), null)).toBe(false);
	});

	it('isLoopbackRequest refuses loopback requests carrying proxy headers (local reverse proxy)', () => {
		for (const h of ['forwarded', 'x-forwarded-for', 'x-forwarded-host', 'x-real-ip', 'via']) {
			const r = new Request('http://127.0.0.1/x', { method: 'POST', headers: { host: '127.0.0.1', [h]: '192.168.1.10' } });
			expect(isLoopbackRequest(r, '127.0.0.1'), h).toBe(false);
		}
	});

	it('clientAddressOf prefers the socket address over getClientAddress (ADDRESS_HEADER spoofing)', () => {
		const spoofed = { getClientAddress: () => '127.0.0.1', platform: { req: { socket: { remoteAddress: '192.168.1.10' } } } };
		expect(clientAddressOf(spoofed)).toBe('192.168.1.10');
		expect(clientAddressOf({ getClientAddress: () => '::1' })).toBe('::1');
		expect(clientAddressOf({ getClientAddress: () => { throw new Error('x'); } })).toBeNull();
		expect(clientAddressOf({ platform: { req: { socket: {} } } })).toBeNull();
		expect(clientAddressOf({})).toBeNull();
	});

	const ev = (host: string, client: string) => ({ request: req(host), getClientAddress: () => client }) as never;

	it('ack-rollback: LAN client with Host: localhost → 403, state untouched; loopback → 200', async () => {
		m.write.mockClear();
		const bad = await ackRollback(ev('localhost', '192.168.1.10'));
		expect(bad.status).toBe(403);
		expect(m.write).not.toHaveBeenCalled();
		const good = await ackRollback(ev('127.0.0.1', '127.0.0.1'));
		expect(good.status).toBe(200);
		expect(m.write).toHaveBeenCalledOnce();
	});

	it('prepare-for-shutdown: LAN client with Host: 127.0.0.1 → 403, no drain; loopback → 200', async () => {
		m.stop.mockClear();
		await expect(drain(ev('127.0.0.1', '192.168.1.10'))).rejects.toMatchObject({ status: 403 });
		expect(m.stop).not.toHaveBeenCalled();
		const good = await drain(ev('127.0.0.1', '127.0.0.1'));
		expect(good.status).toBe(200);
		expect(m.stop).toHaveBeenCalledOnce();
	});
});
