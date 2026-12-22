import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { parse } from 'yaml';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, statSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, type Socket, type AddressInfo } from 'node:net';
import { once } from 'node:events';

// RTSP DESCRIBE goes to <containerIp>:8554 over node:net; tests redirect that
// one connection to a local fake go2rtc RTSP server and record the target.
const tcp = vi.hoisted(() => ({ port: 0, targets: [] as Array<{ host?: string; port?: number }> }));
vi.mock('node:net', async (importOriginal) => {
	const net = await importOriginal<typeof import('node:net')>();
	return {
		...net,
		connect: (options: import('node:net').TcpNetConnectOpts) => {
			tcp.targets.push({ host: options.host, port: options.port });
			return net.connect({ ...options, host: '127.0.0.1', port: tcp.port });
		}
	};
});

// Mock $env/dynamic/private
vi.mock('$env/dynamic/private', () => ({
	env: {
		DB_ENCRYPTION_KEY: 'a'.repeat(32)
	}
}));

vi.mock('$lib/server/db/client', () => ({
	db: {}
}));
vi.mock('$lib/server/db/schema', () => ({
	settings: {},
	containers: {},
	cameras: {}
}));

import { generateGo2rtcConfig, generateSystemdUnit, getInstallCommands, checkStreamHealth, generateGo2rtcConfigBambuA1, generateOnvifConfig, generateNginxConfig, generateGo2rtcConfigLoxone, generateGo2rtcConfigBambu, generateBridgeConfig, streamInfoFromSdp, isGo2rtcUp, fetchContainerSnapshot, probeStreamRtsp, GO2RTC_BRIDGE_API_ALLOW_PATHS, GO2RTC_API_ALLOW_PATHS } from './go2rtc';

const rtspAuth = { username: 'viewer', password: 'viewer-pw' };

describe('go2rtc service', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		vi.restoreAllMocks();
	});

	describe('generateOnvifConfig', () => {
		const params = {
			streamName: 'cam-200', cameraName: 'Front door', mac: '02:00:00:00:00:01',
			uuid: 'camera-200', width: 1280, height: 720, fps: 20, bitrate: 2000
		};

		it.each(['a\nadmin: x', 'a\radmin: x', 'a\tb', 'a\0b', 'a\x7fb', 'a\u0085b', 'a\u2028b'])('rejects camera names containing line breaks or controls (%j)', (cameraName) => {
			expect(() => generateOnvifConfig({ ...params, cameraName })).toThrow(/Invalid camera name/);
		});

		it('quotes camera names as a single YAML value and preserves apostrophes', () => {
			const cameraName = "Front: John's #1";
			const config = generateOnvifConfig({ ...params, cameraName });
			expect(config).toContain("name: 'Front: John''s #1'");
			expect(parse(config).onvif[0].name).toBe(cameraName);
		});

		it('validates the stream name before generating ONVIF paths', () => {
			expect(() => generateOnvifConfig({ ...params, streamName: 'a\nadmin: x' })).toThrow(/Invalid stream name/);
		});
	});

	describe('generateNginxConfig', () => {
		it.each([
			['fd00::5', 'http://[fd00::5]/mjpg/'],
			['192.0.2.5', 'http://192.0.2.5/mjpg/'],
			['intercom.example', 'http://intercom.example/mjpg/']
		])('generates a valid proxy URL for %s', (host, url) => {
			const config = generateNginxConfig(host, 'admin', 'secret');
			expect(config).toContain(`proxy_pass ${url};`);
			expect(config).toContain(`Authorization "Basic ${Buffer.from('admin:secret').toString('base64')}"`);
		});
	});

	describe('generateGo2rtcConfig', () => {
		it('produces YAML with correct stream name and all hash params', () => {
			const yaml = generateGo2rtcConfig({
				streamName: 'cam-200',
				cameraIp: '192.0.2.22',
				username: 'admin',
				password: 'secret',
				width: 1280,
				height: 720,
				fps: 20,
				bitrate: 2000,
				rtspAuth
			});

			expect(yaml).toContain('cam-200:');
			expect(yaml).toContain('#width=1280');
			expect(yaml).toContain('#height=720');
			expect(yaml).toContain('#video=h264');
			expect(yaml).toContain('192.0.2.22');
			expect(yaml).toContain('admin:secret');
		});

		it('includes #hardware=vaapi', () => {
			const yaml = generateGo2rtcConfig({
				streamName: 'cam',
				cameraIp: '192.0.2.22',
				username: 'admin',
				password: 'secret',
				width: 1280,
				height: 720,
				fps: 20,
				bitrate: 2000,
				rtspAuth
			});

			expect(yaml).toContain('#hardware=vaapi');
		});

		it('calculates bufsize as bitrate*2', () => {
			const yaml = generateGo2rtcConfig({
				streamName: 'cam',
				cameraIp: '192.0.2.22',
				username: 'admin',
				password: 'secret',
				width: 1280,
				height: 720,
				fps: 20,
				bitrate: 2000,
				rtspAuth
			});

			expect(yaml).toContain('-bufsize 4000k');
		});

		it('uses a camera-specific native MJPEG source and RTSP audio passthrough', () => {
			const yaml = generateGo2rtcConfig({
				streamName: 'cam-200',
				cameraIp: '192.0.2.22',
				username: 'admin',
				password: 'secret',
				width: 1280,
				height: 720,
				fps: 20,
				bitrate: 2000,
				rtspAuth
			});

			// Native HTTP video source and local RTSP transport
			expect(yaml).toContain('http://admin:secret@192.0.2.22/control/faststream.jpg');
			expect(yaml).toContain('stream=full');
			expect(yaml).toContain('-rtsp_transport tcp');
			// RTSP audio passthrough
			expect(yaml).toContain('rtsp://admin:secret@192.0.2.22:554/stream0/mobotix.mjpeg');
			expect(yaml).toContain('rtsp://admin:secret@192.0.2.22:554/stream0/mobotix.mjpeg');
			expect(yaml).toContain('ffmpeg:cam-200-source');
			for (const line of yaml.split('\n').filter((line) => line.includes('ffmpeg:'))) expect(line).not.toContain('admin:secret');
		});

		it('keeps native source aliases distinct for different camera VMIDs', () => {
			for (const vmid of [200, 201]) {
				const yaml = generateGo2rtcConfig({
					streamName: `cam-${vmid}`, cameraIp: '192.0.2.22',
					username: '`id`', password: 'a"$(touch /tmp/x)"',
					width: 1280, height: 720, fps: 20, bitrate: 2000, rtspAuth
				});
				expect(yaml).toContain(`cam-${vmid}-source:`);
				expect(yaml).toContain(`ffmpeg:cam-${vmid}-source#`);
				expect(yaml).not.toContain(`cam-${vmid === 200 ? 201 : 200}-source`);
			}
		});
	});

	describe('generateSystemdUnit', () => {
		it('contains ExecStart and Restart=always', () => {
			const unit = generateSystemdUnit();

			expect(unit).toContain('ExecStart=/usr/local/bin/go2rtc');
			expect(unit).toContain('Restart=always');
			expect(unit).toContain('-config /etc/go2rtc/go2rtc.yaml');
		});
	});

	describe('getInstallCommands', () => {
		it('includes ffmpeg install and go2rtc binary download', () => {
			const cmds = getInstallCommands();

			expect(cmds.length).toBeGreaterThanOrEqual(3);
			expect(cmds.some((c: string) => c.includes('ffmpeg'))).toBe(true);
			expect(cmds.some((c: string) => c.includes('go2rtc_linux_amd64'))).toBe(true);
			expect(cmds.some((c: string) => c.includes('mkdir -p /etc/go2rtc'))).toBe(true);
		});

		it('installs a pinned go2rtc release only after the SHA-256 matches', () => {
			const cmds = getInstallCommands();
			const install = cmds.find((c: string) => c.includes('go2rtc_linux_amd64'));
			expect(install).toBeDefined();
			expect(install).not.toContain('releases/latest');
			expect(install).toContain('/releases/download/v1.9.14/go2rtc_linux_amd64');
			expect(install).toContain(
				'32d616af226bd731678ffde328b94cfb94e30339bfefc469cfb76323144615a6'
			);
			// checksum is verified before the binary is moved into place and made executable
			const check = install!.indexOf('sha256sum -c');
			expect(check).toBeGreaterThan(-1);
			expect(check).toBeLessThan(install!.indexOf('/usr/local/bin/go2rtc'));
			expect(check).toBeLessThan(install!.indexOf('chmod 755'));
		});

		// Runs the real command text in bash with the install directory moved to a
		// temp dir and `wget` replaced by a copy of a local fixture file.
		const hasTools = ['bash', 'sha256sum'].every(
			(tool) => spawnSync('sh', ['-c', `command -v ${tool}`]).status === 0
		);
		describe.skipIf(!hasTools)('install command in a shell', () => {
			const PINNED = '32d616af226bd731678ffde328b94cfb94e30339bfefc469cfb76323144615a6';
			const dirs: string[] = [];
			afterEach(() => {
				for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
			});
			function run(fixture: string, expectedHash: string) {
				const dir = mkdtempSync(join(tmpdir(), 'go2rtc-install-'));
				dirs.push(dir);
				const bin = join(dir, 'bin');
				const fake = join(dir, 'fake');
				mkdirSync(bin);
				mkdirSync(fake);
				writeFileSync(join(dir, 'asset'), fixture);
				writeFileSync(join(bin, 'go2rtc'), 'old');
				// wget -q URL -O TARGET  →  copy the fixture to TARGET
				writeFileSync(join(fake, 'wget'), `#!/bin/sh\ncp '${join(dir, 'asset')}' "$4"\n`, { mode: 0o755 });
				const install = getInstallCommands().find((c: string) => c.includes('go2rtc_linux_amd64'))!;
				const script = install.split('/usr/local/bin').join(bin).split(PINNED).join(expectedHash);
				const res = spawnSync('bash', ['-s'], {
					input: script,
					env: { ...process.env, PATH: `${fake}:${process.env.PATH}` }
				});
				return { res, bin };
			}
			const sha = (s: string) => createHash('sha256').update(s).digest('hex');

			it('installs an executable binary when the hash matches and leaves no temp file', () => {
				const { res, bin } = run('new-binary', sha('new-binary'));
				expect(res.status).toBe(0);
				expect(readFileSync(join(bin, 'go2rtc'), 'utf8')).toBe('new-binary');
				expect(statSync(join(bin, 'go2rtc')).mode & 0o111).not.toBe(0);
				expect(readdirSync(bin)).toEqual(['go2rtc']);
			});

			it('fails, keeps the old binary and removes the download on a hash mismatch', () => {
				const { res, bin } = run('tampered', sha('something else'));
				expect(res.status).not.toBe(0);
				expect(readFileSync(join(bin, 'go2rtc'), 'utf8')).toBe('old');
				expect(readdirSync(bin)).toEqual(['go2rtc']);
			});
		});
	});

	describe('api.allow_paths', () => {
		const EXPECTED = ['/api/frame.jpeg'];
		const BRIDGE = ['/api', '/api/stream.mjpeg'];
		const auth = { username: 'user', password: 'GEHEIM-ATTRAPPE-123' };
		const configs: Array<[string, string, string]> = [
			['mobotix', generateGo2rtcConfig({ streamName: 'cam-1', cameraIp: '192.0.2.22', username: 'admin', password: 'secret', width: 1280, height: 720, fps: 20, bitrate: 2000, rtspAuth: auth }), '127.0.0.1:1984'],
			['loxone', generateGo2rtcConfigLoxone({ streamName: 'lox-1', width: 1280, height: 720, fps: 20, bitrate: 2000, rtspAuth: auth }), '127.0.0.1:1984'],
			['bambu', generateGo2rtcConfigBambu({ streamName: 'bambu-1', printerIp: '192.0.2.30', accessCode: 'abcd1234', rtspAuth: auth }), '127.0.0.1:1984'],
			['bambu-a1', generateGo2rtcConfigBambuA1({ streamName: 'a1-1', printerIp: '192.0.2.31', accessCode: '12345678', rtspAuth: auth }), '127.0.0.1:1984'],
			['bridge', generateBridgeConfig(), '0.0.0.0:1984']
		];

		it('exports exactly the agreed list', () => {
			expect([...GO2RTC_API_ALLOW_PATHS]).toEqual(EXPECTED);
			expect([...GO2RTC_BRIDGE_API_ALLOW_PATHS]).toEqual(BRIDGE);
		});

		it.each(configs)('%s config parses with exactly the allow-list and no forbidden path', (kind, yaml, listen) => {
			const doc = parse(yaml);
			expect(doc.api.listen).toBe(listen);
			expect(doc.api.allow_paths).toEqual(kind === 'bridge' ? BRIDGE : EXPECTED);
			for (const forbidden of ['/api/streams', '/api/config', '/api/restart', '/api/exit', '/api/log']) {
				expect(doc.api.allow_paths).not.toContain(forbidden);
			}
			expect(doc.streams).toBeTruthy();
		});

		it('bridge keeps ui_editor: false', () => {
			expect(parse(generateBridgeConfig()).api.ui_editor).toBe(false);
		});
	});

	describe('streamInfoFromSdp', () => {
		it('H264 video + PCMU audio', () => {
			const sdp = 'v=0\r\no=- 0 0 IN IP4 0.0.0.0\r\ns=-\r\nt=0 0\r\n' +
				'm=video 0 RTP/AVP 96\r\na=rtpmap:96 H264/90000\r\na=fmtp:96 packetization-mode=1\r\na=control:trackID=0\r\n' +
				'm=audio 0 RTP/AVP 0\r\na=rtpmap:0 PCMU/8000\r\na=control:trackID=1\r\n';
			expect(streamInfoFromSdp(sdp)).toEqual({ active: true, codec: 'H264', audioCodec: 'PCMU', producers: 1, resolution: null });
		});

		it('video only, resolution from a=x-dimensions', () => {
			const sdp = 'v=0\nm=video 0 RTP/AVP 97\na=rtpmap:97 H265/90000\na=x-dimensions:1920,1080\n';
			expect(streamInfoFromSdp(sdp)).toEqual({ active: true, codec: 'H265', audioCodec: null, producers: 1, resolution: '1920x1080' });
		});

		it('resolution only from the video section and its payload type', () => {
			const sdp = 'v=0\r\na=x-dimensions:640,480\r\n' +
				'm=video 0 RTP/AVP 96\r\na=rtpmap:96 H264/90000\r\na=framesize:97 320-240\r\n' +
				'm=video 0 RTP/AVP 98\r\na=rtpmap:98 H265/90000\r\na=framesize:98 3840-2160\r\n';
			expect(streamInfoFromSdp(sdp).resolution).toBeNull();
			const own = 'v=0\r\nm=video 0 RTP/AVP 96\r\na=rtpmap:96 H264/90000\r\na=framesize:96 1280-720\r\n' +
				'm=audio 0 RTP/AVP 0\r\na=x-dimensions:1,1\r\n';
			expect(streamInfoFromSdp(own)).toMatchObject({ codec: 'H264', resolution: '1280x720' });
		});

		it('static payload type without rtpmap', () => {
			expect(streamInfoFromSdp('v=0\r\nm=video 0 RTP/AVP 26\r\nm=audio 0 RTP/AVP 8\r\n'))
				.toEqual({ active: true, codec: 'JPEG', audioCodec: 'PCMA', producers: 1, resolution: null });
		});

		it.each(['', 'v=0\r\n', 'v=0\r\nm=audio 0 RTP/AVP 0\r\na=rtpmap:0 PCMU/8000\r\n'])('no video section -> inactive (%j)', (sdp) => {
			expect(streamInfoFromSdp(sdp)).toEqual({ active: false, codec: null, audioCodec: null, producers: 0, resolution: null });
		});
	});

	describe('checkStreamHealth (RTSP DESCRIBE against go2rtc :8554)', () => {
		const SECRET = 'GEHEIM-ATTRAPPE-123';
		const SDP = 'v=0\r\nm=video 0 RTP/AVP 96\r\na=rtpmap:96 H264/90000\r\nm=audio 0 RTP/AVP 0\r\na=rtpmap:0 PCMU/8000\r\n';
		let server: ReturnType<typeof createServer>;
		let peers: Set<Socket>;
		let requests: string[];
		let reply: (n: number) => string;

		beforeEach(async () => {
			tcp.targets.length = 0;
			peers = new Set();
			requests = [];
			reply = (n) => n === 1
				// go2rtc 1.9.14's RTSP server offers Basic only (pkg/rtsp/server.go).
				? 'RTSP/1.0 401 Unauthorized\r\nCSeq: 1\r\nWWW-Authenticate: Basic realm="go2rtc"\r\n\r\n'
				: `RTSP/1.0 200 OK\r\nCSeq: 2\r\nContent-Type: application/sdp\r\nContent-Length: ${Buffer.byteLength(SDP)}\r\n\r\n${SDP}`;
			server = createServer((peer) => {
				peers.add(peer);
				peer.on('close', () => peers.delete(peer));
				let buffer = '';
				peer.on('data', (chunk) => {
					buffer += chunk.toString('utf8');
					let end: number;
					while ((end = buffer.indexOf('\r\n\r\n')) >= 0) {
						requests.push(buffer.slice(0, end));
						buffer = buffer.slice(end + 4);
						peer.write(reply(requests.length));
					}
				});
			});
			server.listen(0, '127.0.0.1');
			await once(server, 'listening');
			tcp.port = (server.address() as AddressInfo).port;
		});

		afterEach(async () => {
			for (const peer of peers) peer.destroy();
			await new Promise<void>((resolve) => server.close(() => resolve()));
		});

		it('DESCRIBEs rtsp://<ip>:8554/<stream> with the container credentials and parses the SDP', async () => {
			const fetchSpy = vi.spyOn(globalThis, 'fetch');
			const result = await checkStreamHealth('192.0.2.50', 'cam-200', { username: 'user', password: SECRET }, 2000);
			expect(result).toEqual({ active: true, codec: 'H264', audioCodec: 'PCMU', producers: 1, resolution: null });
			expect(tcp.targets).toEqual([{ host: '192.0.2.50', port: 8554 }]);
			expect(requests[0].split('\r\n')[0]).toBe('DESCRIBE rtsp://192.0.2.50:8554/cam-200 RTSP/1.0');
			expect(requests[1]).toContain(`Authorization: Basic ${Buffer.from(`user:${SECRET}`).toString('base64')}`);
			expect(fetchSpy).not.toHaveBeenCalled(); // no HTTP API call, in particular no /api/streams
		});

		it('never puts the password into the result or any console output', async () => {
			const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m));
			const ok = await checkStreamHealth('192.0.2.50', 'cam-200', { username: 'user', password: SECRET }, 2000);
			requests.length = 0; // fresh exchange: challenge, then the submitted credentials are rejected
			reply = (n) => n === 1
				? 'RTSP/1.0 401 Unauthorized\r\nCSeq: 1\r\nWWW-Authenticate: Basic realm="go2rtc"\r\n\r\n'
				: 'RTSP/1.0 401 Unauthorized\r\nCSeq: 2\r\n\r\n';
			const rejected = await probeStreamRtsp('192.0.2.50', 'cam-200', { username: 'user', password: SECRET }, 2000);
			expect(requests).toHaveLength(2);
			expect(requests[1]).toContain('Authorization: Basic ');
			expect(rejected).toEqual({
				info: { active: false, codec: null, audioCodec: null, producers: 0, resolution: null },
				reason: 'AUTH'
			});
			// Klartext und Basic-Wert (Base64 von user:Kennwort),
			const basic = Buffer.from(`user:${SECRET}`).toString('base64');
			for (const marker of [SECRET, basic]) {
				expect(JSON.stringify([ok, rejected])).not.toContain(marker);
				for (const spy of spies) {
					expect(JSON.stringify(spy.mock.calls)).not.toContain(marker);
				}
			}
		});

		it('unauthenticated DESCRIBE when RTSP auth is off', async () => {
			reply = () => `RTSP/1.0 200 OK\r\nCSeq: 1\r\nContent-Length: ${Buffer.byteLength(SDP)}\r\n\r\n${SDP}`;
			const result = await checkStreamHealth('192.0.2.50', 'cam-200', undefined, 2000);
			expect(result.active).toBe(true);
			expect(requests).toHaveLength(1);
			expect(requests[0]).not.toContain('Authorization:');
		});

		it('404 for the stream -> inactive, reason STREAM', async () => {
			reply = () => 'RTSP/1.0 404 Not Found\r\nCSeq: 1\r\n\r\n';
			const result = await probeStreamRtsp('192.0.2.50', 'cam-200', undefined, 2000);
			expect(result).toEqual({
				info: { active: false, codec: null, audioCodec: null, producers: 0, resolution: null },
				reason: 'STREAM'
			});
		});

		it('no answer -> inactive after the timeout, reason TIMEOUT', async () => {
			reply = () => '';
			const started = Date.now();
			const result = await probeStreamRtsp('192.0.2.50', 'cam-200', undefined, 300);
			expect(result.reason).toBe('TIMEOUT');
			expect(result.info.active).toBe(false);
			expect(Date.now() - started).toBeLessThan(2000);
		});

		it('connection closed in the middle of the SDP -> inactive, reason TIMEOUT', async () => {
			server.removeAllListeners('connection');
			server.on('connection', (peer: Socket) => {
				peers.add(peer);
				peer.once('data', () => peer.end(`RTSP/1.0 200 OK\r\nCSeq: 1\r\nContent-Length: ${Buffer.byteLength(SDP) + 50}\r\n\r\n${SDP}`));
			});
			const result = await probeStreamRtsp('192.0.2.50', 'cam-200', undefined, 2000);
			expect(result.reason).toBe('TIMEOUT');
			expect(result.info.active).toBe(false);
		});

		it('SDP without video -> reason NO_VIDEO', async () => {
			const audioOnly = 'v=0\r\nm=audio 0 RTP/AVP 0\r\n';
			reply = () => `RTSP/1.0 200 OK\r\nCSeq: 1\r\nContent-Length: ${Buffer.byteLength(audioOnly)}\r\n\r\n${audioOnly}`;
			expect((await probeStreamRtsp('192.0.2.50', 'cam-200', undefined, 2000)).reason).toBe('NO_VIDEO');
		});

		it('connection refused -> inactive, no throw', async () => {
			await new Promise<void>((resolve) => server.close(() => resolve()));
			server = createServer(); // afterEach closes this one
			server.listen(0, '127.0.0.1');
			await once(server, 'listening');
			const closedPort = tcp.port;
			await new Promise<void>((resolve) => server.close(() => resolve()));
			tcp.port = closedPort;
			server = createServer();
			const result = await probeStreamRtsp('192.0.2.50', 'cam-200', undefined, 2000);
			expect(result.info.active).toBe(false);
			expect(result.reason).toBe('REFUSED');
		});

		it('invalid stream name -> inactive without connecting', async () => {
			const result = await checkStreamHealth('192.0.2.50', 'cam 200/../x', undefined, 2000);
			expect(result.active).toBe(false);
			expect((await probeStreamRtsp('192.0.2.50', 'cam 200/../x', undefined, 2000)).reason).toBe('INVALID');
			expect(tcp.targets).toEqual([]);
		});
	});

	describe('isGo2rtcUp', () => {
		async function against(answer: string | null) {
			const server = createServer((s) => {
				s.on('error', () => {});
				s.once('data', (d) => {
					expect(String(d)).toBe('OPTIONS rtsp://192.0.2.50:8554/ RTSP/1.0\r\nCSeq: 1\r\n\r\n');
					if (answer !== null) s.end(answer);
				});
			});
			server.listen(0, '127.0.0.1');
			await once(server, 'listening');
			tcp.port = (server.address() as AddressInfo).port;
			tcp.targets.length = 0;
			try {
				return await isGo2rtcUp('192.0.2.50', 300);
			} finally {
				expect(tcp.targets).toEqual([{ host: '192.0.2.50', port: 8554 }]);
				server.close();
			}
		}

		it.each([
			['answers', 'RTSP/1.0 200 OK\r\nCSeq: 1\r\n\r\n', true],
			['asks for the login', 'RTSP/1.0 401 Unauthorized\r\n\r\n', true],
			['is something else', 'HTTP/1.1 400 Bad Request\r\n\r\n', false],
			['closes without an answer', '', false],
			['stays silent', null, false]
		])('%s', async (_name, answer, up) => {
			expect(await against(answer)).toBe(up);
		});

		it('port closed -> false', async () => {
			const server = createServer();
			server.listen(0, '127.0.0.1');
			await once(server, 'listening');
			tcp.port = (server.address() as AddressInfo).port;
			await new Promise<void>((done) => server.close(() => done()));
			expect(await isGo2rtcUp('192.0.2.50', 300)).toBe(false);
		});
	});

	describe('fetchContainerSnapshot', () => {
		it('asks the container gateway on 8580, never go2rtc on 1984', async () => {
			const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response('jpeg'));
			expect((await fetchContainerSnapshot('192.0.2.50', 'cam-1'))?.toString()).toBe('jpeg');
			expect(String(spy.mock.calls[0][0])).toBe('http://192.0.2.50:8580/api/frame.jpeg?src=cam-1');
		});

		it('null on HTTP error, network error and bad stream name', async () => {
			const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response('', { status: 502 }))
				.mockRejectedValueOnce(new Error('ECONNREFUSED'));
			expect(await fetchContainerSnapshot('192.0.2.50', 'cam-1')).toBeNull();
			expect(await fetchContainerSnapshot('192.0.2.50', 'cam-1')).toBeNull();
			expect(await fetchContainerSnapshot('192.0.2.50', 'cam-1&name=x')).toBeNull();
			expect(spy).toHaveBeenCalledTimes(2);
		});
	});

	describe('generateGo2rtcConfigBambuA1 (Phase 18 / BAMBU-A1-08)', () => {
		it('emits single-stream exec: pipeline via a1-transcode.sh wrapper', () => {
			const yaml = generateGo2rtcConfigBambuA1({
				streamName: 'bambu_a1_test',
				printerIp: '192.0.2.195',
				accessCode: '12345678',
				rtspAuth
			});

			expect(yaml).toContain('bambu_a1_test:');
			// systemd loads the access code from the private environment file.
			expect(yaml).not.toContain('12345678');
			expect(generateSystemdUnit()).toContain('EnvironmentFile=-/etc/go2rtc/a1.env');
			// Shell wrapper handles node | ffmpeg transcoding inline
			expect(yaml).toContain('/opt/ipcm/a1-transcode.sh');
			// The command is constant; the address is inherited through the environment.
			expect(yaml).toContain('exec:/opt/ipcm/a1-transcode.sh#killsignal=15');
			expect(yaml).toContain('#killsignal=15');
			expect(yaml).toContain('#killtimeout=5');
			// Belt-and-suspenders: CLI arg form of access code must never appear
			expect(yaml).not.toContain('--access-code=');
		});

		it.each([undefined, { username: '', password: 'x' }, { username: 'x', password: '' }])(
			'refuses a configuration without a complete login (%j)',
			(auth) => {
				const login = { rtspAuth: auth as unknown as typeof rtspAuth };
				const size = { width: 1280, height: 720, fps: 20, bitrate: 2000 };
				const camera = { streamName: 'cam-1', cameraIp: '192.0.2.22', username: 'a', password: 'b' };
				const printer = { streamName: 'p-1', printerIp: '192.0.2.30', accessCode: '12345678' };
				expect(() => generateGo2rtcConfig({ ...camera, ...size, ...login })).toThrow('RTSP login required');
				expect(() => generateGo2rtcConfigLoxone({ streamName: 'l-1', ...size, ...login })).toThrow('RTSP login required');
				expect(() => generateGo2rtcConfigBambu({ ...printer, ...login })).toThrow('RTSP login required');
				expect(() => generateGo2rtcConfigBambuA1({ ...printer, ...login })).toThrow('RTSP login required');
			}
		);

		it('includes the rtsp server block when rtspAuth is provided', () => {
			const yaml = generateGo2rtcConfigBambuA1({
				streamName: 'bambu_a1',
				printerIp: '10.0.0.1',
				accessCode: '00000001',
				rtspAuth: { username: 'bambu', password: '00000001' }
			});

			expect(yaml).toContain('rtsp:');
			expect(yaml).toContain("username: 'bambu'");
		});

		// Phase 18 / CR-01: Defence-in-depth validation at the generator.
		// The route handler is the primary gate, but if a future caller
		// bypasses it, the generator must still refuse unsafe input.
		it('throws on non-digit access code (shell injection guard)', () => {
			expect(() =>
				generateGo2rtcConfigBambuA1({
					streamName: 'bambu_a1',
					printerIp: '10.0.0.1',
					accessCode: 'abcd1234',
					rtspAuth
				})
			).toThrow(/8 digits/);
		});

		it('throws on access code with whitespace', () => {
			expect(() =>
				generateGo2rtcConfigBambuA1({
					streamName: 'bambu_a1',
					printerIp: '10.0.0.1',
					accessCode: '12345 67',
					rtspAuth
				})
			).toThrow(/8 digits/);
		});

		it('throws on access code shorter than 8 chars', () => {
			expect(() =>
				generateGo2rtcConfigBambuA1({
					streamName: 'bambu_a1',
					printerIp: '10.0.0.1',
					accessCode: '1234567',
					rtspAuth
				})
			).toThrow(/8 digits/);
		});

		it('throws on IP with shell meta-character', () => {
			expect(() =>
				generateGo2rtcConfigBambuA1({
					streamName: 'bambu_a1',
					printerIp: '10.0.0.1; rm -rf /',
					accessCode: '12345678',
					rtspAuth
				})
			).toThrow(/IPv4 dotted-quad/);
		});

		it('throws on IP with out-of-range octet', () => {
			expect(() =>
				generateGo2rtcConfigBambuA1({
					streamName: 'bambu_a1',
					printerIp: '999.1.1.1',
					accessCode: '12345678',
					rtspAuth
				})
			).toThrow(/0-255/);
		});
	});

	describe('getInstallCommands — Bambu A1 Node hoist (Phase 18 / Pitfall 5)', () => {
		it('without forBambuA1 flag, installs the existing baseline (no Node)', () => {
			const cmds = getInstallCommands();
			expect(cmds.some((c) => c.includes('nodesource.com'))).toBe(false);
		});

		it('with forBambuA1=true, appends exactly one NodeSource Node 22 install line', () => {
			const base = getInstallCommands();
			const withA1 = getInstallCommands(true);

			expect(withA1.length).toBe(base.length + 1);
			expect(withA1[withA1.length - 1]).toMatch(/nodesource\.com\/setup_22\.x/);
			expect(withA1[withA1.length - 1]).toContain('nodejs');
		});
	});
});

it('keeps shell-looking credentials out of generated FFmpeg arguments', () => {
	const yaml = generateGo2rtcConfig({ streamName: 'camera', cameraIp: '192.0.2.1', username: '`id`', password: 'a"$(touch /tmp/x)"', width: 640, height: 480, fps: 15, bitrate: 1000, rtspAuth });
	const sources = yaml.split('\n').filter((line) => line.includes('ffmpeg:'));
	expect(sources.join('\n')).not.toContain('touch');
	expect(sources.join('\n')).not.toContain('`id`');
	expect(yaml).toContain(encodeURIComponent('a"$(touch /tmp/x)"'));
});
