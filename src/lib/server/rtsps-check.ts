import { connect as connectTls } from 'node:tls';
import { connect as connectTcp } from 'node:net';
import { createHash, randomBytes } from 'node:crypto';
import { basicAuthorization, hostUrl } from './camera-http';

type Result = { ok: true } | { ok: false; reason: 'AUTH' | 'REFUSED' | 'TIMEOUT' };
export type DescribeResult = { ok: true; sdp: string } | { ok: false; reason: 'AUTH' | 'REFUSED' | 'TIMEOUT' | 'STREAM' };

function challengeAuthorization(challenge: string, username: string, password: string, uri: string): string {
	if (/[\r\n]/.test(username + password + challenge)) throw new Error('Invalid RTSP authentication');
	if (/^Basic\b/i.test(challenge)) return basicAuthorization(username, password);
	if (!/^Digest\b/i.test(challenge)) throw new Error('Unsupported RTSP authentication');
	const fields: Record<string, string> = {};
	for (const match of challenge.matchAll(/(\w+)=(?:"((?:\\.|[^"])*)"|([^,\s]+))/g)) {
		fields[match[1].toLowerCase()] = (match[2] ?? match[3]).replace(/\\(.)/g, '$1');
	}
	if (!fields.nonce || fields.realm === undefined) throw new Error('Invalid RTSP challenge');
	const algorithm = (fields.algorithm || 'MD5').toUpperCase();
	if (!['MD5', 'MD5-SESS', 'SHA-256', 'SHA-256-SESS'].includes(algorithm)) throw new Error('Unsupported digest');
	const hash = (value: string) => createHash(algorithm.startsWith('MD5') ? 'md5' : 'sha256').update(value).digest('hex');
	const cnonce = randomBytes(16).toString('hex');
	let ha1 = hash(`${username}:${fields.realm}:${password}`);
	if (algorithm.endsWith('-SESS')) ha1 = hash(`${ha1}:${fields.nonce}:${cnonce}`);
	const ha2 = hash(`DESCRIBE:${uri}`);
	const qop = fields.qop ? fields.qop.split(',').map((s) => s.trim()).includes('auth') : false;
	if (fields.qop && !qop) throw new Error('Unsupported digest qop');
	const response = hash(`${ha1}:${fields.nonce}:${qop ? `00000001:${cnonce}:auth:` : ''}${ha2}`);
	const quote = (value: string) => `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
	return `Digest username=${quote(username)}, realm=${quote(fields.realm)}, nonce=${quote(fields.nonce)}, uri=${quote(uri)}, response=${quote(response)}, algorithm=${algorithm}` +
		(fields.opaque ? `, opaque=${quote(fields.opaque)}` : '') +
		(qop ? `, qop=auth, nc=00000001, cnonce=${quote(cnonce)}` : algorithm.endsWith('-SESS') ? `, cnonce=${quote(cnonce)}` : '');
}

/**
 * Status code of an unauthenticated RTSP OPTIONS request, or null without an RTSP
 * answer. go2rtc answers 401 when its RTSP login applies to the connection, else 200.
 */
export async function rtspOptionsStatus(host: string, port: number, timeoutMs = 3000): Promise<number | null> {
	let uri: string;
	try {
		uri = new URL(hostUrl(host, '/', 'rtsp:', port)).href;
	} catch {
		return null;
	}
	return new Promise((resolve) => {
		const socket = connectTcp({ host, port });
		let text = '';
		const finish = (status: number | null) => {
			clearTimeout(timer);
			socket.destroy();
			resolve(status);
		};
		const timer = setTimeout(() => finish(null), timeoutMs);
		socket.once('connect', () => socket.write(`OPTIONS ${uri} RTSP/1.0\r\nCSeq: 1\r\n\r\n`));
		socket.on('data', (chunk: Buffer) => {
			text += chunk.toString('latin1');
			if (!text.includes('\r\n') && text.length < 1024) return;
			const status = text.match(/^RTSP\/1\.0 (\d{3})\b/)?.[1];
			finish(status ? Number(status) : null);
		});
		socket.once('error', () => finish(null));
		socket.once('close', () => finish(null));
	});
}

/** Preserve the preflight result format while sharing the bounded DESCRIBE client. */
export async function checkRtsps(host: string, username: string, password: string, timeoutMs: number): Promise<Result> {
	const result = await describeRtsp(host, '/streaming/live/1', username, password, timeoutMs, true);
	return result.ok ? { ok: true } : { ok: false, reason: result.reason === 'STREAM' ? 'TIMEOUT' : result.reason };
}

/**
 * Authenticate DESCRIBE over TCP or TLS; secrets never enter process arguments.
 * `port` defaults to 554 (RTSP) or 322 (RTSPS); go2rtc's RTSP server uses 8554.
 */
export async function describeRtsp(
	host: string, path: string, username: string, password: string, timeoutMs = 5000, tls = false,
	port: number = tls ? 322 : 554
): Promise<DescribeResult> {
	if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid RTSP port');
	const uri = new URL(hostUrl(host, path, tls ? 'rtsps:' : 'rtsp:', port)).href;
	return new Promise((resolve) => {
		const socket = tls ? connectTls({ host, port, rejectUnauthorized: false }) : connectTcp({ host, port });
		let buffer = Buffer.alloc(0);
		let authenticated = false;
		let settled = false;
		const finish = (result: DescribeResult) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			socket.destroy();
			resolve(result);
		};
		const timer = setTimeout(() => finish({ ok: false, reason: 'TIMEOUT' }), timeoutMs);
		const send = (authorization?: string) => socket.write(
			`DESCRIBE ${uri} RTSP/1.0\r\nCSeq: ${authenticated ? 2 : 1}\r\nAccept: application/sdp\r\n` +
			(authorization ? `Authorization: ${authorization}\r\n` : '') + '\r\n'
		);
		socket.once(tls ? 'secureConnect' : 'connect', () => send());
		socket.on('data', (chunk: Buffer) => {
			if (settled) return;
			if (buffer.length + chunk.length > 64 * 1024) return finish({ ok: false, reason: 'TIMEOUT' });
			buffer = Buffer.concat([buffer, chunk]);
			const end = buffer.indexOf('\r\n\r\n');
			if (end < 0) return;
			const headers = buffer.subarray(0, end).toString('utf8');
			const lengthHeader = headers.match(/^Content-Length:[ \t]*([^\r\n]*)/im)?.[1]?.trim();
			if (lengthHeader !== undefined && !/^\d+$/.test(lengthHeader)) return finish({ ok: false, reason: 'STREAM' });
			const length = Number(lengthHeader || 0);
			if (!Number.isSafeInteger(length) || end + 4 + length > 64 * 1024) return finish({ ok: false, reason: 'TIMEOUT' });
			if (buffer.length < end + 4 + length) return;
			const code = Number(headers.match(/^RTSP\/1\.0 (\d+)/)?.[1]);
			const sdp = buffer.subarray(end + 4, end + 4 + length).toString('utf8');
			buffer = buffer.subarray(end + 4 + length);
			if (code === 200) return finish({ ok: true, sdp });
			if (code === 401 && !authenticated) {
				const challenges = Array.from(
					headers.matchAll(/^WWW-Authenticate:[ \t]*([^\r\n]*)/gim),
					(match) => match[1].trim()
				);
				// Try every usable Digest before Basic, regardless of header order.
				for (const scheme of [/^Digest\b/i, /^Basic\b/i]) {
					for (const challenge of challenges.filter((value) => scheme.test(value))) {
						try {
							const authorization = challengeAuthorization(challenge, username, password, uri);
							authenticated = true;
							send(authorization);
							return;
						} catch { /* try the next supported challenge */ }
					}
				}
			}
			finish({ ok: false, reason: code === 401 || code === 403 ? 'AUTH' : 'STREAM' });
		});
		socket.once('error', (err: NodeJS.ErrnoException) =>
			finish({ ok: false, reason: err.code === 'ECONNREFUSED' ? 'REFUSED' : 'TIMEOUT' }));
		socket.once('close', () => finish({ ok: false, reason: 'TIMEOUT' }));
	});
}
