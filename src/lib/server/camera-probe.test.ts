import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ connect: vi.fn(), exec: vi.fn(), execSync: vi.fn(), execFile: vi.fn(), spawn: vi.fn() }));
vi.mock('node:net', async (importOriginal) => ({
	...await importOriginal<typeof import('node:net')>(), connect: mocks.connect
}));
vi.mock('node:child_process', () => mocks);
import { probeRtsp } from './camera-probe';

const username = '`id`';
const password = 'a"$(touch /tmp/x)"';
const uri = 'rtsp://192.0.2.1:554/stream0/mobotix.mjpeg';
let socket: EventEmitter & { write: ReturnType<typeof vi.fn>; destroy: ReturnType<typeof vi.fn> };
beforeEach(() => {
	vi.clearAllMocks();
	vi.useFakeTimers();
	socket = Object.assign(new EventEmitter(), { write: vi.fn(), destroy: vi.fn() });
	mocks.connect.mockReturnValue(socket);
});
afterEach(() => vi.useRealTimers());

function reply(sdp: string) {
	const bytes = Buffer.from(`RTSP/1.0 200 OK\r\nContent-Length: ${Buffer.byteLength(sdp)}\r\n\r\n${sdp}`);
	for (const chunk of [bytes.subarray(0, 17), bytes.subarray(17, -3), bytes.subarray(-3)]) socket.emit('data', chunk);
}

it.each(['Basic realm="example.invalid"', 'Digest realm="example.invalid", nonce="test", qop="auth"'])('authenticates TCP DESCRIBE with %s and extracts SDP fps', async (challenge) => {
	const pending = probeRtsp('192.0.2.1', '/stream0/mobotix.mjpeg', username, password);
	socket.emit('connect');
	expect(socket.write.mock.calls[0][0]).toContain(`DESCRIBE ${uri} RTSP/1.0`);
	socket.emit('data', Buffer.from(`RTSP/1.0 401 Unauthorized\r\nWWW-Authenticate: ${challenge}\r\n\r\n`));
	const request = socket.write.mock.calls[1][0] as string;
	if (challenge.startsWith('Basic')) {
		expect(request).toContain(`Authorization: Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`);
	} else {
		const cnonce = request.match(/cnonce="([^"]+)"/)![1];
		const md5 = (text: string) => createHash('md5').update(text).digest('hex');
		const response = md5(`${md5(`${username}:example.invalid:${password}`)}:test:00000001:${cnonce}:auth:${md5(`DESCRIBE:${uri}`)}`);
		expect(request).toContain(`response="${response}"`);
		expect(request).not.toContain(password);
	}
	reply('v=0\r\nm=video 0 RTP/AVP 96\r\na=framesize:96 1280-720\r\na=framerate:25\r\n');
	expect(await pending).toEqual({ fps: 25, resolution: '1280x720' });
	expect(socket.destroy).toHaveBeenCalledOnce();
	for (const fn of [mocks.exec, mocks.execSync, mocks.execFile, mocks.spawn]) expect(fn).not.toHaveBeenCalled();
});

it.each([
	['v=0\r\nm=video 0 RTP/AVP 96\r\n', null],
	['v=0\r\na=framerate:12.5\r\nm=video 0 RTP/AVP 96\r\n', 12.5],
	['v=0\r\nm=audio 0 RTP/AVP 0\r\na=framerate:99\r\nm=video 0 RTP/AVP 96\r\na=framerate:20\r\n', 20]
])('uses video/session framerate or null for %s', async (sdp, fps) => {
	const pending = probeRtsp('192.0.2.1', '/stream', username, password);
	reply(sdp as string);
	expect((await pending).fps).toBe(fps);
});

it('rejects wrong credentials after the challenge without accepting TCP reachability', async () => {
	const pending = probeRtsp('192.0.2.1', '/stream', username, password);
	const rejection = expect(pending).rejects.toThrow('RTSP authentication failed');
	socket.emit('data', Buffer.from('RTSP/1.0 401 Unauthorized\r\nWWW-Authenticate: Basic realm="example.invalid"\r\n\r\n'));
	socket.emit('data', Buffer.from('RTSP/1.0 401 Unauthorized\r\n\r\n'));
	await rejection;
	expect(socket.destroy).toHaveBeenCalledOnce();
});

it('bounds the whole exchange including an incomplete SDP body', async () => {
	const pending = probeRtsp('192.0.2.1', '/stream', username, password, 1000);
	const rejection = expect(pending).rejects.toThrow('timed out');
	socket.emit('data', Buffer.from('RTSP/1.0 200 OK\r\nContent-Length: 100\r\n\r\nv=0'));
	await vi.advanceTimersByTimeAsync(1000);
	await rejection;
	expect(socket.destroy).toHaveBeenCalledOnce();
});

it.each(['RTSP/1.0 200 OK\r\nContent-Length: 65536\r\n\r\n', 'x'.repeat(65537)])('bounds headers and SDP memory', async (response) => {
	const pending = probeRtsp('192.0.2.1', '/stream', username, password);
	const rejection = expect(pending).rejects.toThrow('timed out');
	socket.emit('data', Buffer.from(response));
	await rejection;
	expect(socket.destroy).toHaveBeenCalledOnce();
});

it.each(['1.2.3.4;id', '$(id)'])('rejects invalid host %s before invoking a process', async (host) => {
	await expect(probeRtsp(host, '/stream', username, password)).rejects.toThrow();
	expect(mocks.connect).not.toHaveBeenCalled();
	expect(mocks.execFile).not.toHaveBeenCalled();
});
