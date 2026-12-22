'use strict';
/**
 * Runs inside a camera container, loaded by the patched onvif-server
 * (/root/onvif-server/src/gateway.cjs, see getOnvifGatewayPatch). Replaces the two
 * plain TCP proxies of onvif-server's main.js:
 *
 *  - snapshot port (8580): only GET for the snapshot paths written in config.yaml;
 *    the request to go2rtc is always that configured path, nothing of the client's
 *    query is passed on.
 *  - RTSP port (8556): the connection goes to the container's own LAN address, so
 *    go2rtc asks every client for the login.
 *
 * The generated config.yaml has no `target.ports`, so main.js starts no proxy of its
 * own. With an older config.yaml that still names them, this module leaves the port to
 * main.js instead of fighting over it.
 */
const http = require('http');
const net = require('net');

const SNAPSHOT_PATH = '/api/frame.jpeg';
/** Every snapshot may cost go2rtc an ffmpeg run. */
const MAX_PARALLEL_SNAPSHOTS = 4;
const UPSTREAM_TIMEOUT_MS = 10000;
/** A slot is taken for at most this long, also when the client reads slowly or not at all. */
const ANSWER_TIMEOUT_MS = 20000;
/** Limits for a client that sends its request slowly; node only looks every `connectionsCheckingInterval`. */
const REQUEST_LIMITS = { headersTimeout: 5000, requestTimeout: 5000, connectionsCheckingInterval: 2000 };

/** Map of stream name -> configured snapshot path (high and low quality profile). */
function snapshotPaths(config) {
	const paths = new Map();
	for (const profile of [config.highQuality, config.lowQuality]) {
		if (!profile || !profile.snapshot) continue;
		const url = new URL(profile.snapshot, 'http://localhost');
		const src = url.searchParams.get('src');
		if (url.pathname === SNAPSHOT_PATH && src) paths.set(src, `${SNAPSHOT_PATH}?src=${encodeURIComponent(src)}`);
	}
	return paths;
}

/** The configured go2rtc path for a request, or null when it must not be served. */
function resolveSnapshot(method, requestUrl, paths) {
	if (method !== 'GET') return null;
	let url;
	try {
		url = new URL(requestUrl, 'http://localhost');
	} catch {
		return null;
	}
	if (url.pathname !== SNAPSHOT_PATH) return null;
	const sources = url.searchParams.getAll('src');
	return sources.length === 1 ? (paths.get(sources[0]) ?? null) : null;
}

function createSnapshotServer(paths, apiPort, answerTimeoutMs = ANSWER_TIMEOUT_MS) {
	let running = 0;
	const refuse = (res, status) => {
		if (res.headersSent) return res.destroy();
		res.writeHead(status, { 'Content-Type': 'text/plain', Connection: 'close' });
		res.end();
	};
	return http.createServer(REQUEST_LIMITS, (req, res) => {
		const path = resolveSnapshot(req.method, req.url, paths);
		if (!path) return refuse(res, 404);
		if (running >= MAX_PARALLEL_SNAPSHOTS) return refuse(res, 503);
		running++;
		const deadline = setTimeout(() => req.socket.destroy(), answerTimeoutMs);
		const upstream = http.get({ host: '127.0.0.1', port: apiPort, path, agent: false, timeout: UPSTREAM_TIMEOUT_MS }, (answer) => {
			if (answer.statusCode !== 200 || !/^image\/jpeg\b/i.test(answer.headers['content-type'] || '')) {
				answer.resume();
				return refuse(res, 502);
			}
			const headers = { 'Content-Type': 'image/jpeg', 'Cache-Control': 'no-store' };
			if (answer.headers['content-length']) headers['Content-Length'] = answer.headers['content-length'];
			res.writeHead(200, headers);
			answer.on('error', () => res.destroy());
			answer.pipe(res);
		});
		upstream.on('timeout', () => upstream.destroy(new Error('timeout')));
		upstream.on('error', () => refuse(res, 502));
		// A pipelined answer that never got its turn emits no 'close' when the client hangs
		// up, so the slot also hangs on the connection; `released` keeps it at one release.
		const { socket } = req;
		let released = false;
		const release = () => {
			if (released) return;
			released = true;
			clearTimeout(deadline);
			socket.off('close', release);
			running--;
			upstream.destroy();
		};
		res.once('close', release);
		socket.once('close', release);
	});
}

/**
 * Limits of the RTSP proxy. Every pair costs two sockets of the shared ONVIF
 * process, so a silent upstream or a flood of clients must not keep them for good.
 *  - cap: a camera has a handful of viewers (Protect, a few apps); 32 pairs leave room
 *    and stay far below the file-descriptor limit.
 *  - connect: the upstream is the container's own address, it answers in milliseconds.
 *  - idle: no byte in either direction. A playing stream sends data all the time; a
 *    paused or waiting RTSP session is kept alive by the client (default session timeout
 *    60 s, keepalive at most that often). 120 s is twice that, so no live stream is cut.
 */
const MAX_RTSP_CONNECTIONS = 32;
const RTSP_CONNECT_TIMEOUT_MS = 10000;
const RTSP_IDLE_TIMEOUT_MS = 120000;

function createRtspServer(host, rtspPort, limits = {}) {
	const max = limits.maxConnections ?? MAX_RTSP_CONNECTIONS;
	const connectTimeout = limits.connectTimeoutMs ?? RTSP_CONNECT_TIMEOUT_MS;
	const idleTimeout = limits.idleTimeoutMs ?? RTSP_IDLE_TIMEOUT_MS;
	let running = 0;
	return net.createServer((client) => {
		client.on('error', () => {});
		if (running >= max) return client.destroy();
		running++;
		const upstream = net.connect({ host, port: rtspPort });
		// Freed exactly once, whichever side ends first; both sockets always go together.
		let released = false;
		const release = () => {
			if (released) return;
			released = true;
			running--;
			client.destroy();
			upstream.destroy();
		};
		upstream.setTimeout(connectTimeout);
		upstream.once('connect', () => upstream.setTimeout(idleTimeout));
		client.setTimeout(idleTimeout);
		for (const [a, b] of [[client, upstream], [upstream, client]]) {
			a.setNoDelay(true);
			a.on('timeout', release);
			a.on('error', release);
			a.on('close', release);
			a.pipe(b);
		}
	});
}

/**
 * Starts both listeners for one `onvif` entry of config.yaml; `config.hostname` is the
 * container's LAN address (set by OnvifServer from the MAC). A port that cannot be
 * bound ends the process, systemd restarts it (as with the former proxies).
 */
function start(config, { apiPort = 1984, rtspPort = 8554 } = {}) {
	const servers = [];
	const oldPorts = (config.target && config.target.ports) || {};
	if (config.ports.snapshot && !oldPorts.snapshot) {
		servers.push(createSnapshotServer(snapshotPaths(config), apiPort).listen(config.ports.snapshot));
	}
	if (config.ports.rtsp && !oldPorts.rtsp) {
		if (!net.isIP(config.hostname || '') || /^(127\.|::1$)/.test(config.hostname)) {
			throw new Error('gateway: container has no LAN address');
		}
		servers.push(createRtspServer(config.hostname, rtspPort).listen(config.ports.rtsp));
	}
	return servers;
}

module.exports = { start, snapshotPaths, resolveSnapshot, createSnapshotServer, createRtspServer };
