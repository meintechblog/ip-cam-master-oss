// lxc-assets/onvif-gateway.cjs with real sockets.
import { createServer as createHttp, request, type IncomingMessage, type Server as HttpServer } from 'node:http';
import { createServer as createTcp, connect, type AddressInfo, type Server, type Socket } from 'node:net';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import net from 'node:net';
import { once } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parse } from 'yaml';
import { generateOnvifConfig, getOnvifGatewayPatch } from './services/go2rtc';

type Gateway = {
	start: (config: unknown, ports?: { apiPort?: number; rtspPort?: number }) => Server[];
	snapshotPaths: (config: unknown) => Map<string, string>;
	resolveSnapshot: (method: string, url: string, paths: Map<string, string>) => string | null;
	createSnapshotServer: (paths: Map<string, string>, apiPort: number, answerTimeoutMs?: number) => HttpServer;
	createRtspServer: (host: string, port: number, limits?: { maxConnections?: number; connectTimeoutMs?: number; idleTimeoutMs?: number }) => Server;
};
const gateway = createRequire(import.meta.url)(resolve('lxc-assets/onvif-gateway.cjs')) as Gateway;

const config = () =>
	parse(
		generateOnvifConfig({
			streamName: 'cam-1', cameraName: 'Hof', mac: 'bc:24:11:00:00:01', uuid: 'u', width: 1280, height: 720, fps: 20, bitrate: 2000
		})
	).onvif[0];

const open: Server[] = [];
async function listen<T extends Server>(server: T): Promise<number> {
	open.push(server);
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	return (server.address() as AddressInfo).port;
}
afterEach(() => {
	for (const server of open.splice(0)) {
		(server as HttpServer).closeAllConnections?.();
		server.close();
	}
});

/** Raw request, so absolute and odd request targets reach the server unchanged. */
function get(port: number, path: string, method = 'GET'): Promise<{ status: number; body: Buffer; headers: IncomingMessage['headers'] }> {
	return new Promise((done, fail) => {
		request({ host: '127.0.0.1', port, path, method, agent: false }, (res) => {
			const chunks: Buffer[] = [];
			res.on('data', (c) => chunks.push(c));
			res.on('end', () => done({ status: res.statusCode ?? 0, body: Buffer.concat(chunks), headers: res.headers }));
		}).on('error', fail).end();
	});
}

/** Body of a complete 200 answer; anything else throws, so vi.waitFor tries again. */
async function request200(port: number): Promise<Buffer> {
	const res = await get(port, '/api/frame.jpeg?src=cam-1');
	if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
	return res.body;
}

describe('snapshot port', () => {
	const JPEG = Buffer.from('ffd8ffe0aabb', 'hex');

	async function setup(handler?: Parameters<typeof createHttp>[1], answerTimeoutMs?: number) {
		const seen: string[] = [];
		const apiPort = await listen(
			createHttp((req, res) => {
				seen.push(`${req.method} ${req.url}`);
				if (handler) return (handler as (a: typeof req, b: typeof res) => void)(req, res);
				res.writeHead(200, { 'Content-Type': 'image/jpeg', 'X-Upstream': 'go2rtc' });
				res.end(JPEG);
			})
		);
		const port = await listen(gateway.createSnapshotServer(gateway.snapshotPaths(config()), apiPort, answerTimeoutMs));
		return { port, seen };
	}

	it('serves the configured snapshot and passes nothing else of the query on', async () => {
		const { port, seen } = await setup();
		const res = await get(port, '/api/frame.jpeg?src=cam-1&name=cam-1&width=9999');
		expect(res.status).toBe(200);
		expect(res.body.equals(JPEG)).toBe(true);
		expect(res.headers['x-upstream']).toBeUndefined();
		expect(seen).toEqual(['GET /api/frame.jpeg?src=cam-1']);
	});

	it.each([
		['foreign URL as source', 'GET', '/api/frame.jpeg?src=http%3A%2F%2F192.0.2.9%2Fx.jpg'],
		['foreign URL replacing the stream', 'GET', '/api/frame.jpeg?src=http%3A%2F%2F192.0.2.9%2Fx.jpg&name=cam-1'],
		['second src', 'GET', '/api/frame.jpeg?src=cam-1&src=http%3A%2F%2F192.0.2.9%2Fx.jpg'],
		['internal source stream', 'GET', '/api/frame.jpeg?src=cam-1-source'],
		['no src', 'GET', '/api/frame.jpeg'],
		['version', 'GET', '/api'],
		['streams', 'GET', '/api/streams'],
		['config', 'GET', '/api/config'],
		['player', 'GET', '/api/ws?src=cam-1'],
		['mjpeg', 'GET', '/api/stream.mjpeg?src=cam-1'],
		['path trick', 'GET', '/api/frame.jpeg/../streams?src=cam-1'],
		['encoded path trick', 'GET', '/api/%66rame.jpeg?src=cam-1'],
		['POST', 'POST', '/api/frame.jpeg?src=cam-1'],
		['PUT', 'PUT', '/api/frame.jpeg?src=cam-1'],
		['unparsable target', 'GET', 'http://[?src=cam-1']
	])('404 without a request to go2rtc: %s', async (_name, method, path) => {
		const { port, seen } = await setup();
		expect((await get(port, path, method)).status).toBe(404);
		expect(seen).toEqual([]);
	});

	it('hides upstream errors and foreign content types', async () => {
		const { port } = await setup((_req, res) => {
			res.writeHead(500, { 'Content-Type': 'text/plain' });
			res.end('http://user:secret@192.0.2.22');
		});
		const res = await get(port, '/api/frame.jpeg?src=cam-1');
		expect(res.status).toBe(502);
		expect(res.body.toString()).toBe('');
		const html = await setup((_req, res) => res.writeHead(200, { 'Content-Type': 'text/html' }).end('<p>'));
		expect((await get(html.port, '/api/frame.jpeg?src=cam-1')).status).toBe(502);
	});

	it('502 when go2rtc is not running', async () => {
		const free = await listen(createTcp());
		await new Promise((done) => open.pop()!.close(done));
		const port = await listen(gateway.createSnapshotServer(gateway.snapshotPaths(config()), free));
		expect((await get(port, '/api/frame.jpeg?src=cam-1')).status).toBe(502);
	});

	it('limits parallel snapshots and frees the slots again', async () => {
		const waiting: Array<() => void> = [];
		const { port, seen } = await setup((_req, res) => {
			waiting.push(() => res.writeHead(200, { 'Content-Type': 'image/jpeg' }).end(JPEG));
		});
		const first = Array.from({ length: 4 }, () => get(port, '/api/frame.jpeg?src=cam-1'));
		await vi.waitFor(() => expect(seen).toHaveLength(4));
		expect((await get(port, '/api/frame.jpeg?src=cam-1')).status).toBe(503);
		waiting.splice(0).forEach((answer) => answer());
		expect((await Promise.all(first)).map((r) => r.status)).toEqual([200, 200, 200, 200]);
		const next = get(port, '/api/frame.jpeg?src=cam-1');
		await vi.waitFor(() => expect(waiting).toHaveLength(1));
		waiting[0]();
		expect((await next).status).toBe(200);
	});

	it('clients that read slowly lose their slot after the deadline', async () => {
		// Larger than the socket buffers, so the answer cannot finish without a reader.
		const large = Buffer.alloc(32 * 1024 * 1024);
		const { port, seen } = await setup((_req, res) => void res.writeHead(200, { 'Content-Type': 'image/jpeg' }).end(large), 600);
		const slow = Array.from({ length: 4 }, () => {
			const client = connect(port, '127.0.0.1').on('error', () => {});
			client.pause();
			client.write('GET /api/frame.jpeg?src=cam-1 HTTP/1.1\r\nHost: cam\r\n\r\n');
			return client;
		});
		await vi.waitFor(() => expect(seen).toHaveLength(4));
		expect((await get(port, '/api/frame.jpeg?src=cam-1')).status).toBe(503);
		await vi.waitFor(async () => expect((await request200(port)).length).toBe(large.length), { timeout: 5000, interval: 200 });
		slow.forEach((client) => client.destroy());
	});

	it('pipelined requests of a client that hangs up free all their slots', async () => {
		let answer = false;
		const { port, seen } = await setup((_req, res) => {
			if (answer) res.writeHead(200, { 'Content-Type': 'image/jpeg' }).end(JPEG);
		});
		const client = connect(port, '127.0.0.1').on('error', () => {});
		client.write('GET /api/frame.jpeg?src=cam-1 HTTP/1.1\r\nHost: cam\r\n\r\n'.repeat(4));
		await vi.waitFor(() => expect(seen.length).toBeGreaterThan(0));
		await new Promise((done) => setTimeout(done, 100));
		client.destroy();
		answer = true;
		await vi.waitFor(async () => expect((await request200(port)).equals(JPEG)).toBe(true), { timeout: 2000 });
		// All four slots again, not only one.
		const again = await Promise.all(Array.from({ length: 4 }, () => get(port, '/api/frame.jpeg?src=cam-1')));
		expect(again.map((r) => r.status)).toEqual([200, 200, 200, 200]);
	});

	it('drops clients that send their request slowly', () => {
		const server = gateway.createSnapshotServer(new Map(), 1);
		expect(server.headersTimeout).toBeLessThanOrEqual(10000);
		expect(server.requestTimeout).toBeGreaterThan(0);
		expect(server.requestTimeout).toBeLessThanOrEqual(10000);
		server.close();
	});

	it('a client that hangs up ends the request to go2rtc', async () => {
		let closed = false;
		const { port, seen } = await setup((req) => void req.on('close', () => (closed = true)));
		const req = request({ host: '127.0.0.1', port, path: '/api/frame.jpeg?src=cam-1', agent: false }).on('error', () => {});
		req.end();
		await vi.waitFor(() => expect(seen).toHaveLength(1));
		req.destroy();
		await vi.waitFor(() => expect(closed).toBe(true));
	});
});

describe('RTSP port', () => {
	it('connects to the given address, pipes both ways and closes both sides', async () => {
		const peers: Socket[] = [];
		const rtspPort = await listen(createTcp((s) => void (peers.push(s), s.on('error', () => {}), s.on('data', (d) => s.write(`re:${d}`)))));
		const port = await listen(gateway.createRtspServer('127.0.0.1', rtspPort));
		const client = connect(port, '127.0.0.1');
		client.write('OPTIONS');
		expect(String((await once(client, 'data'))[0])).toBe('re:OPTIONS');
		client.destroy();
		await once(peers[0], 'close');
	});

	it('closes the client when go2rtc is not running', async () => {
		const free = await listen(createTcp());
		await new Promise((done) => open.pop()!.close(done));
		const client = connect(await listen(gateway.createRtspServer('127.0.0.1', free)), '127.0.0.1').on('error', () => {});
		await once(client, 'close');
	});

	// no idle timer and no cap let a silent upstream pin sockets and memory forever.
	describe('limits', () => {
		const silentUpstream = async () => {
			const peers: Socket[] = [];
			const port = await listen(createTcp((s) => void (peers.push(s), s.on('error', () => {}))));
			return { port, peers };
		};
		const closed = (s: Socket) => s.destroyed || s.readyState === 'closed';

		it('drops both sockets of a pair that is silent in both directions', async () => {
			const up = await silentUpstream();
			const port = await listen(gateway.createRtspServer('127.0.0.1', up.port, { idleTimeoutMs: 150 }));
			const client = connect(port, '127.0.0.1').on('error', () => {});
			await vi.waitFor(() => expect(up.peers).toHaveLength(1));
			await vi.waitFor(() => expect(closed(client) && closed(up.peers[0])).toBe(true), { timeout: 1500 });
		});

		it('keeps a stream that keeps sending data alive past the idle time', async () => {
			const up = await silentUpstream();
			const port = await listen(gateway.createRtspServer('127.0.0.1', up.port, { idleTimeoutMs: 200 }));
			const client = connect(port, '127.0.0.1').on('error', () => {});
			let received = 0;
			client.on('data', (d) => (received += d.length));
			await vi.waitFor(() => expect(up.peers).toHaveLength(1));
			const tick = setInterval(() => up.peers[0].write('x'), 50);
			await new Promise((done) => setTimeout(done, 700));
			clearInterval(tick);
			expect(closed(client)).toBe(false);
			expect(received).toBeGreaterThan(5);
		});

		it('refuses connections beyond the cap and frees a slot once per pair', async () => {
			const up = await silentUpstream();
			const port = await listen(gateway.createRtspServer('127.0.0.1', up.port, { maxConnections: 2, idleTimeoutMs: 60000 }));
			const a = connect(port, '127.0.0.1').on('error', () => {});
			const b = connect(port, '127.0.0.1').on('error', () => {});
			await vi.waitFor(() => expect(up.peers).toHaveLength(2));
			const c = connect(port, '127.0.0.1').on('error', () => {});
			await vi.waitFor(() => expect(closed(c)).toBe(true), { timeout: 1500 });
			expect(up.peers).toHaveLength(2);
			a.destroy();
			await vi.waitFor(() => expect(closed(up.peers[0])).toBe(true));
			const d = connect(port, '127.0.0.1').on('error', () => {});
			await vi.waitFor(() => expect(up.peers).toHaveLength(3));
			// the freed slot is not freed twice: b and d fill the cap again, a further client is refused
			const e = connect(port, '127.0.0.1').on('error', () => {});
			await vi.waitFor(() => expect(closed(e)).toBe(true), { timeout: 1500 });
			expect(up.peers).toHaveLength(3);
			expect(closed(b) || closed(d)).toBe(false);
		});

		it('gives up when the upstream does not answer the connect in time', async () => {
			const pending = new net.Socket();
			const spy = vi.spyOn(net, 'connect').mockReturnValue(pending as never);
			try {
				const port = await listen(gateway.createRtspServer('127.0.0.1', 1, { connectTimeoutMs: 100 }));
				const client = connect(port, '127.0.0.1').on('error', () => {});
				await vi.waitFor(() => expect(closed(client) && pending.destroyed).toBe(true), { timeout: 1500 });
			} finally {
				spy.mockRestore();
			}
		});
	});
});

describe('start', () => {
	it('generated config names no raw proxy target and keeps both announced ports', () => {
		const c = config();
		expect(c.target.ports).toEqual({});
		expect(c.ports).toMatchObject({ rtsp: 8556, snapshot: 8580 });
	});

	it.each([undefined, null, '', 'localhost', '127.0.0.1', '::1'])('refuses to pass RTSP on to localhost (hostname %s)', (hostname) => {
		const c = { ...config(), hostname, ports: { rtsp: 1 } };
		expect(() => gateway.start(c)).toThrow('no LAN address');
	});

	it('leaves the ports to main.js while config.yaml is still the old one', () => {
		const old = { ...config(), hostname: '192.0.2.50', target: { hostname: 'localhost', ports: { rtsp: 8554, snapshot: 1984 } } };
		expect(gateway.start(old)).toEqual([]);
	});

	it('starts both listeners for the new config', async () => {
		const c = { ...config(), hostname: '192.0.2.50' };
		c.ports = { rtsp: await freePort(), snapshot: await freePort() };
		const servers = gateway.start(c);
		open.push(...servers);
		await Promise.all(servers.map((s) => s.listening || once(s, 'listening')));
		expect(servers.map((s) => (s.address() as AddressInfo).port).sort()).toEqual([c.ports.rtsp, c.ports.snapshot].sort());
	});
});

async function freePort(): Promise<number> {
	const port = await listen(createTcp());
	await new Promise((done) => open.pop()!.close(done));
	return port;
}

describe('getOnvifGatewayPatch', () => {
	function patch(source: string) {
		const dir = mkdtempSync(join(tmpdir(), 'gateway-patch-'));
		try {
			const target = join(dir, 'onvif-server.js');
			writeFileSync(target, source);
			const script = join(dir, 'patch.js');
			writeFileSync(script, getOnvifGatewayPatch().replace('/root/onvif-server/src/onvif-server.js', target));
			const run = () => spawnSync(process.execPath, [script], { encoding: 'utf8' });
			return { first: run(), second: run(), code: readFileSync(target, 'utf8') };
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}

	it('adds the call once, also on a second run', () => {
		const { first, second, code } = patch('class OnvifServer {\n    startServer() {\n        listen();\n    }\n}\n');
		expect([first.status, second.status]).toEqual([0, 0]);
		expect(code).toBe("class OnvifServer {\n    startServer() {\n        require('./gateway.cjs').start(this.config);\n        listen();\n    }\n}\n");
	});

	it('fails instead of leaving the ports unserved when the place is missing', () => {
		expect(patch('class OnvifServer {}\n').first.status).toBe(1);
	});
});
