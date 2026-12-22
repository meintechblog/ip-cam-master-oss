import { describeRtsp } from './rtsps-check';

/** Verify the stream path and credentials without spawning a media process. */
export async function probeRtsp(
	host: string, path: string, username: string, password: string, timeoutMs = 5000
): Promise<{ fps: number | null; resolution?: string }> {
	// a thrown transport error never carries its own text on (it may quote the source).
	let result: Awaited<ReturnType<typeof describeRtsp>>;
	try {
		result = await describeRtsp(host, path, username, password, timeoutMs);
	} catch {
		throw new Error('RTSP stream check failed');
	}
	if (!result.ok) {
		const messages = {
			AUTH: 'RTSP authentication failed',
			REFUSED: 'Camera not reachable on RTSP port 554',
			TIMEOUT: 'RTSP connection timed out',
			STREAM: 'RTSP stream not available'
		};
		throw new Error(messages[result.reason]);
	}
	// Prefer the video section; session-level attributes apply to all media.
	const sections = result.sdp.split(/(?=^m=)/m);
	const video = sections.find((section) => section.startsWith('m=video'));
	if (!video) throw new Error('RTSP stream has no video');
	const session = sections[0].startsWith('m=') ? '' : sections[0];
	const rate = (video.match(/^a=framerate:[ \t]*(\d+(?:\.\d+)?)[ \t]*\r?$/m) ??
		session.match(/^a=framerate:[ \t]*(\d+(?:\.\d+)?)[ \t]*\r?$/m))?.[1];
	const fps = Number(rate);
	const size = video.match(/^a=framesize:\d+[ \t]+(\d+)-(\d+)[ \t]*\r?$/m);
	return {
		fps: Number.isFinite(fps) && fps > 0 ? fps : null,
		...(size ? { resolution: `${size[1]}x${size[2]}` } : {})
	};
}
