import { EventEmitter, once } from 'node:events';
import { createServer, type Socket } from 'node:net';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ connect: vi.fn(), exec: vi.fn(), execSync: vi.fn(), execFile: vi.fn(), spawn: vi.fn() }));
const tcp = vi.hoisted(() => ({ port: 0, targets: [] as Array<number | undefined> }));
vi.mock('node:net', async (importOriginal) => {
	const net = await importOriginal<typeof import('node:net')>();
	return {
		...net,
		// Production retains its standard RTSP port; only the test transport
		// redirects that connection to the local server's ephemeral port.
		connect: (options: import('node:net').TcpNetConnectOpts) => {
			tcp.targets.push(options.port);
			return net.connect({ ...options, host: '127.0.0.1', port: tcp.port });
		}
	};
});
vi.mock('node:tls', () => ({ connect: mocks.connect }));
vi.mock('node:child_process', () => mocks);
import { checkRtsps, describeRtsp } from './rtsps-check';

let socket: EventEmitter & { write: ReturnType<typeof vi.fn>; destroy: ReturnType<typeof vi.fn> };
beforeEach(() => {
	vi.clearAllMocks();
	vi.useFakeTimers();
	socket = Object.assign(new EventEmitter(), { write: vi.fn(), destroy: vi.fn() });
	mocks.connect.mockReturnValue(socket);
});
afterEach(() => vi.useRealTimers());

it.each(['Basic realm="example.invalid"', 'Digest realm="example.invalid", nonce="test", qop="auth"'])('authenticates over TLS with %s and no child process', async (challenge) => {
	const username = '`id`';
	const password = 'a"$(touch /tmp/x)"';
	const result = checkRtsps('192.0.2.1', username, password, 1000);
	socket.emit('secureConnect');
	socket.emit('data', Buffer.from(`RTSP/1.0 401 Unauthorized\r\nWWW-Authenticate: ${challenge}\r\n\r\n`));
	const request = socket.write.mock.calls[1][0] as string;
	expect(request).toContain('Authorization: ');
	expect(request.split('\r\n')[0]).toBe('DESCRIBE rtsps://192.0.2.1:322/streaming/live/1 RTSP/1.0');
	if (challenge.startsWith('Basic')) expect(request).toContain(Buffer.from(`${username}:${password}`).toString('base64'));
	else expect(request).not.toContain(password);
	socket.emit('data', Buffer.from('RTSP/1.0 200 OK\r\nContent-Length: 0\r\n\r\n'));
	expect(await result).toEqual({ ok: true });
	expect(socket.destroy).toHaveBeenCalledOnce();
	for (const fn of [mocks.exec, mocks.execSync, mocks.execFile, mocks.spawn]) expect(fn).not.toHaveBeenCalled();
});

it('returns AUTH when the credentials are rejected', async () => {
	const result = checkRtsps('192.0.2.1', '`id`', 'a"$(touch /tmp/x)"', 1000);
	socket.emit('data', Buffer.from('RTSP/1.0 401 Unauthorized\r\nWWW-Authenticate: Basic realm="example.invalid"\r\n\r\n'));
	socket.emit('data', Buffer.from('RTSP/1.0 401 Unauthorized\r\n\r\n'));
	expect(await result).toEqual({ ok: false, reason: 'AUTH' });
});

it('closes stalled connections at the deadline', async () => {
	const result = checkRtsps('192.0.2.1', '`id`', 'a"$(touch /tmp/x)"', 1000);
	await vi.advanceTimersByTimeAsync(1000);
	expect(await result).toEqual({ ok: false, reason: 'TIMEOUT' });
	expect(socket.destroy).toHaveBeenCalledOnce();
});

it.each(['1.2.3.4;id', '$(id)'])('rejects invalid host %s before TLS', async (host) => {
	await expect(checkRtsps(host, '`id`', 'a"$(touch /tmp/x)"', 1000)).rejects.toThrow();
	expect(mocks.connect).not.toHaveBeenCalled();
});

it.each([
	['Basic then Digest', ['Basic realm="camera"', 'Digest realm="camera", nonce="test", qop="auth"'], 'Digest'],
	['Basic only', ['Basic realm="camera"'], 'Basic'],
	['unsupported Digest then Basic', ['Digest realm="camera", nonce="test", algorithm=UNKNOWN', 'Basic realm="camera"'], 'Basic'],
	['Digest only', ['Digest realm="camera", nonce="test"'], 'Digest'],
	['unsupported then supported Digest', ['Digest realm="camera", nonce="test", algorithm=UNKNOWN', 'Basic realm="camera"', 'Digest realm="camera", nonce="test", algorithm=SHA-256'], 'Digest'],
	['unsupported qop then Basic', ['Digest realm="camera", nonce="test", qop="auth-int"', 'Basic realm="camera"'], 'Basic']
])('selects authentication over a real local TCP connection: %s', async (_name, challenges, scheme) => {
	vi.useRealTimers();
	const peers = new Set<Socket>();
	const requests: string[] = [];
	const sdp = 'v=0\r\n';
	const server = createServer((peer) => {
		peers.add(peer);
		peer.on('close', () => peers.delete(peer));
		let buffer = '';
		peer.on('data', (chunk) => {
			buffer += chunk.toString('utf8');
			let end: number;
			while ((end = buffer.indexOf('\r\n\r\n')) >= 0) {
				requests.push(buffer.slice(0, end));
				buffer = buffer.slice(end + 4);
				if (requests.length === 1) {
					peer.write('RTSP/1.0 401 Unauthorized\r\n' +
						(challenges as string[]).map((value) => `WWW-Authenticate: ${value}\r\n`).join('') + '\r\n');
				} else {
					peer.end(`RTSP/1.0 200 OK\r\nContent-Length: ${Buffer.byteLength(sdp)}\r\n\r\n${sdp}`);
				}
			}
		});
	});
	try {
		server.listen(0, '127.0.0.1');
		await once(server, 'listening');
		tcp.port = (server.address() as import('node:net').AddressInfo).port;
		expect(await describeRtsp('127.0.0.1', '/live', 'user', 'password', 2000)).toEqual({ ok: true, sdp });
		expect(requests).toHaveLength(2);
		expect(requests[0]).not.toContain('Authorization:');
		expect(requests[1]).toContain(`Authorization: ${scheme} `);
		if (scheme === 'Digest') expect(requests[1]).not.toContain('password');
		else expect(requests[1]).toContain(Buffer.from('user:password').toString('base64'));
	} finally {
		for (const peer of peers) peer.destroy();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
});

it('explicit port: DESCRIBE goes to that port and into the request URI (go2rtc :8554)', async () => {
	vi.useRealTimers();
	tcp.targets.length = 0;
	const requests: string[] = [];
	const sdp = 'v=0\r\nm=video 0 RTP/AVP 96\r\n';
	const server = createServer((peer) => {
		peer.on('data', (chunk) => {
			requests.push(chunk.toString('utf8'));
			peer.end(`RTSP/1.0 200 OK\r\nContent-Length: ${Buffer.byteLength(sdp)}\r\n\r\n${sdp}`);
		});
	});
	try {
		server.listen(0, '127.0.0.1');
		await once(server, 'listening');
		tcp.port = (server.address() as import('node:net').AddressInfo).port;
		expect(await describeRtsp('192.0.2.40', '/cam-1', '', '', 2000, false, 8554)).toEqual({ ok: true, sdp });
		expect(tcp.targets).toEqual([8554]);
		expect(requests[0].split('\r\n')[0]).toBe('DESCRIBE rtsp://192.0.2.40:8554/cam-1 RTSP/1.0');
	} finally {
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
});

it.each([0, 70000, 1.5])('rejects invalid port %s before connecting', async (port) => {
	tcp.targets.length = 0;
	await expect(describeRtsp('192.0.2.40', '/cam-1', '', '', 1000, false, port)).rejects.toThrow('Invalid RTSP port');
	expect(tcp.targets).toEqual([]);
});
