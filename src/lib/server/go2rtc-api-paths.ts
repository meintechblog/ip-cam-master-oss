/**
 * go2rtc API paths the app, the ONVIF server and Loxone actually use.
 * go2rtc 1.9.14 does not register any path missing from
 * `api.allow_paths` (internal/api/api.go HandleFunc) - on every listener,
 * localhost included. Deliberately absent: everything that reads or changes
 * the configuration or the streams (`/api/streams`, `/api/config`,
 * `/api/restart`, `/api/exit`, `/api/log`, `/api/preload`, `/api/ffmpeg`).
 *
 * frame.jpeg and /api/ws can create a stream on demand; stream.mjpeg only
 * serves streams that already exist.
 *
 * Camera containers therefore listen on 127.0.0.1 only and register nothing but
 * `/api/frame.jpeg`; its single consumer is lxc-assets/onvif-gateway.cjs, which
 * serves the configured stream's snapshot on port 8580.
 *
 * Pure module (no I/O) so the hub yaml-builder can share it.
 */
export const GO2RTC_API_ALLOW_PATHS: readonly string[] = Object.freeze(['/api/frame.jpeg']);

/**
 * Hub bridge: consumers only use `/api` (liveness) and `/api/stream.mjpeg`
 * (Loxone, card previews). It registers neither `/api/frame.jpeg` nor
 * `/api/ws`, so it only serves its configured streams.
 */
export const GO2RTC_BRIDGE_API_ALLOW_PATHS: readonly string[] = Object.freeze(['/api', '/api/stream.mjpeg']);
