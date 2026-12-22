import type { RequestHandler } from './$types';
import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { normalizeMessage } from '$lib/server/services/journal';
import { redactLogText } from '$lib/server/services/log-redact';

/**
 * one journal line for the browser, or null when it is not readable.
 * Only the four fields the page shows, never the raw line (it also carries the
 * command line and environment ids of the process), the message redacted.
 */
function shownLine(line: string): string | null {
	let raw: Record<string, unknown>;
	try {
		raw = JSON.parse(line);
	} catch {
		return null;
	}
	if (typeof raw !== 'object' || raw === null) return null;
	return JSON.stringify({
		__REALTIME_TIMESTAMP: raw.__REALTIME_TIMESTAMP,
		PRIORITY: raw.PRIORITY,
		_PID: raw._PID,
		MESSAGE: redactLogText(normalizeMessage(raw.MESSAGE))
	});
}

const VALID_SEVERITY = new Set(['error', 'warning', 'info', 'all']);

export const GET: RequestHandler = async ({ url, request }) => {
	const severityRaw = url.searchParams.get('severity') ?? 'all';
	const severity = VALID_SEVERITY.has(severityRaw) ? severityRaw : 'all';
	const priorityArg =
		severity === 'error'
			? 'err'
			: severity === 'warning'
				? 'warning'
				: severity === 'info'
					? 'info'
					: 'debug';

	const child = spawn(
		'journalctl',
		[
			'-u',
			'ip-cam-master',
			'-f',
			'-n',
			'100',
			'-o',
			'json',
			'-p',
			priorityArg,
			'--no-pager'
		],
		{ stdio: ['ignore', 'pipe', 'pipe'] }
	);

	const encoder = new TextEncoder();
	const decoder = new StringDecoder('utf8'); // a character split over two chunks stays whole
	let buffer = '';
	let heartbeat: ReturnType<typeof setInterval> | null = null;
	let killed = false;

	const killChild = () => {
		if (killed) return;
		killed = true;
		if (heartbeat) {
			clearInterval(heartbeat);
			heartbeat = null;
		}
		try {
			child.kill('SIGTERM');
		} catch {
			/* already exited */
		}
	};

	const stream = new ReadableStream({
		start(controller) {
			child.stdout.on('data', (chunk: Buffer) => {
				buffer += decoder.write(chunk);
				let idx: number;
				while ((idx = buffer.indexOf('\n')) !== -1) {
					const line = buffer.slice(0, idx).trim();
					buffer = buffer.slice(idx + 1);
					if (line.length === 0) continue;
					const shown = shownLine(line);
					if (shown === null) continue;
					try {
						controller.enqueue(encoder.encode(`event: entry\ndata: ${shown}\n\n`));
					} catch {
						killChild();
						return;
					}
				}
			});

			child.on('exit', () => {
				try {
					controller.close();
				} catch {
					/* already closed */
				}
			});

			heartbeat = setInterval(() => {
				try {
					controller.enqueue(encoder.encode(`: heartbeat\n\n`));
				} catch {
					killChild();
				}
			}, 15_000);

			// CRITICAL: cleanup journalctl -f child to avoid orphan zombies when client disconnects
			request.signal.addEventListener('abort', () => {
				killChild();
				try {
					controller.close();
				} catch {
					/* already closed */
				}
			});
		},
		cancel() {
			killChild();
		}
	});

	return new Response(stream, {
		headers: {
			'Content-Type': 'text/event-stream',
			'Cache-Control': 'no-cache, no-transform',
			Connection: 'keep-alive',
			'X-Accel-Buffering': 'no'
		}
	});
};
