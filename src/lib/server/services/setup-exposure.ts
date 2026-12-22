/**
 * setup-exposure.ts - finds camera containers whose setup is older than the current one and
 * still leaves go2rtc open in the LAN.
 *
 * Only status codes are read, never an answer body. Results live in memory; after a restart of the app the
 * next health tick checks again.
 */
import { hostUrl } from '$lib/server/camera-http';
import { rtspOptionsStatus } from '$lib/server/rtsps-check';
import { storeHealthEvent } from './events';
import { ONVIF_RTSP_PORT, ONVIF_SNAPSHOT_PORT } from './go2rtc';

const RECHECK_MS = 24 * 60 * 60_000;
const TIMEOUT_MS = 3000;

const _results = new Map<number, { outdated: boolean; checkedAt: number }>();
/** Number of refreshes per camera: a check that one of them overtook is void. */
const _refreshes = new Map<number, number>();

/** HTTP status of a GET, or null without an HTTP answer. The body is discarded unread. */
async function httpStatus(host: string, port: number, path: string): Promise<number | null> {
	try {
		const res = await fetch(hostUrl(host, path, 'http:', port), {
			signal: AbortSignal.timeout(TIMEOUT_MS),
			redirect: 'manual'
		});
		await res.body?.cancel();
		return res.status;
	} catch {
		return null;
	}
}

/**
 * True when the container answers in a way the current setup rules out
 * (status codes only, on go2rtc's API port, the snapshot port and the RTSP port).
 */
export async function isContainerExposed(containerIp: string): Promise<boolean> {
	const [api, proxied, rtsp] = await Promise.all([
		httpStatus(containerIp, 1984, '/api'),
		httpStatus(containerIp, ONVIF_SNAPSHOT_PORT, '/api'),
		rtspOptionsStatus(containerIp, ONVIF_RTSP_PORT, TIMEOUT_MS)
	]);
	return api !== null || (proxied !== null && proxied !== 404) || rtsp === 200;
}

/**
 * Once a day per camera, from the health tick while go2rtc runs (an idle printer's
 * container would look closed). Stores an event when the finding is new.
 */
export async function checkSetupExposure(
	cam: { id: number; name: string; containerIp: string | null },
	now = Date.now()
): Promise<void> {
	if (!cam.containerIp) return;
	const last = _results.get(cam.id);
	if (last && now - last.checkedAt < RECHECK_MS) return;
	const refreshes = _refreshes.get(cam.id);
	const outdated = await isContainerExposed(cam.containerIp);
	if (_refreshes.get(cam.id) !== refreshes) return;
	_results.set(cam.id, { outdated, checkedAt: now });
	if (outdated && !last?.outdated) {
		storeHealthEvent(
			cam.id,
			cam.name,
			`${cam.name}: Container läuft mit alter Einrichtung, go2rtc ist im Netz offen. Auf der Kameraseite „Neu einrichten“ wählen.`,
			'warning'
		);
	}
}

/** Key of the hub bridge in the result map; camera ids are positive. */
const BRIDGE = 0;

/** Same for the hub bridge: source URLs and on-demand streams must not be served. */
export async function checkBridgeExposure(containerIp: string, now = Date.now()): Promise<void> {
	const last = _results.get(BRIDGE);
	if (last && now - last.checkedAt < RECHECK_MS) return;
	const statuses = await Promise.all(
		['/api/streams', '/api/ws'].map((path) => httpStatus(containerIp, 1984, path))
	);
	const outdated = statuses.some((status) => status !== null && status !== 404);
	_results.set(BRIDGE, { outdated, checkedAt: now });
	if (outdated && !last?.outdated) {
		storeHealthEvent(
			0,
			'Protect Hub Bridge',
			'Protect Hub Bridge läuft mit alter Konfiguration, go2rtc ist im Netz offen. In den Protect-Hub-Einstellungen den Abgleich starten.',
			'warning'
		);
	}
}

/** Last known finding; false until the first check. */
export function isSetupOutdated(cameraId: number): boolean {
	return _results.get(cameraId)?.outdated ?? false;
}

/** After a refreshed setup: forget the finding, the next health tick checks again. */
export function forgetSetupExposure(cameraId: number): void {
	_results.delete(cameraId);
	_refreshes.set(cameraId, (_refreshes.get(cameraId) ?? 0) + 1);
}
