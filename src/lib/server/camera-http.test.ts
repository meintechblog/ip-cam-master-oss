import { afterEach, describe, expect, it, vi } from 'vitest';
import { basicAuthorization, basicFetch, basicStatus, hostUrl, isValidHost, settingsHost } from './camera-http';

const username = '`id`';
const password = 'a"$(touch /tmp/x)"';

afterEach(() => vi.unstubAllGlobals());

describe('camera HTTP transport', () => {
	it.each(['192.0.2.1', 'example.invalid', 'camera-1.example.invalid', '2001:db8::1'])('accepts host %s', (host) => {
		expect(isValidHost(host)).toBe(true);
	});

	it.each(['1.2.3.4;id', '$(id)', 'fe80::1%eth0', '2001:db8::1%eth0', '-option', '256.0.0.1', '127.1', '0x7f000001', 'user@example.invalid', 'example.invalid/a', 'example.invalid:80', 'a_b', 'a\n', ''])('rejects host %s', async (host) => {
		const fetch = vi.fn();
		vi.stubGlobal('fetch', fetch);
		expect(isValidHost(host)).toBe(false);
		await expect(basicFetch(host, '/', username, password)).rejects.toThrow();
		expect(fetch).not.toHaveBeenCalled();
	});

	it('encodes hostile credentials only in the Basic header', async () => {
		const fetch = vi.fn().mockResolvedValue(new Response('ok'));
		vi.stubGlobal('fetch', fetch);
		await basicFetch('192.0.2.1', '/', username, password);
		expect(basicAuthorization(username, password)).toBe(`Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`);
		expect(fetch).toHaveBeenCalledWith('http://192.0.2.1/', expect.objectContaining({
			headers: { Authorization: basicAuthorization(username, password) },
			redirect: 'manual', signal: expect.any(AbortSignal)
		}));
	});

	it('cancels a never-ending MJPEG response after reading its status', async () => {
		const cancel = vi.fn();
		vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(new ReadableStream({ cancel }), { status: 206 })));
		expect(await basicStatus('192.0.2.1', '/', username, password)).toBe('206');
		expect(cancel).toHaveBeenCalledOnce();
	});

	it('preserves IPv6 and safely parses settings ports', () => {
		expect(settingsHost('[2001:db8::1]:8006')).toBe('2001:db8::1');
		expect(settingsHost('example.invalid:8006')).toBe('example.invalid');
		expect(hostUrl('2001:db8::1', '/')).toBe('http://[2001:db8::1]/');
		expect(() => settingsHost('example.invalid:8006;id')).toThrow();
		expect(() => hostUrl('example.invalid', '//other.invalid/')).toThrow();
	});
});
