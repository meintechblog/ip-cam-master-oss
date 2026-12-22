// the real services
// behind the routes — testMobotixConnection, probeRtsp, checkStreamHealth,
// probeGo2rtc, buildCameraDebugHealth, configureGo2rtc, configureOnvif (template
// step) and the Bambu MQTT subscriber — run unmocked; only the transport
// underneath (HTTP Basic, RTSP DESCRIBE, node:http, go2rtc API, SSH/pct, Proxmox,
// MQTT) is replaced and fails with texts that quote the secret. Results and every
// console line (Error objects included, with message and stack) must stay clean.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { leakedForms, logArg } from './__fixtures__/secret-forms';

const SECRET = 'Kamera-Geheim:1@x/ä';
const CODE = '48151623';
const USER = 'kamera-nutzer';
const NAMES = [USER, 'admin', 'bambu', 'bblp'];

const m = vi.hoisted(() => ({
	basicText: vi.fn(),
	describeRtsp: vi.fn(),
	httpError: '' as string,
	verifyOnvif: vi.fn(),
	fetchBootstrap: vi.fn(),
	getEvents: vi.fn(),
	camRow: null as Record<string, unknown> | null,
	connect: vi.fn(),
	executeOnContainer: vi.fn(),
	runStaticScript: vi.fn(),
	pushFileToContainer: vi.fn(),
	getTemplateVmid: vi.fn(),
	createTemplateFromContainer: vi.fn(),
	mqttClients: [] as any[]
}));

vi.mock('$env/dynamic/private', () => ({ env: { DB_ENCRYPTION_KEY: 'a'.repeat(32) } }));
vi.mock('$lib/server/db/schema', () => ({
	settings: {},
	containers: {},
	credentials: { id: 'id' },
	cameras: { id: 'id', vmid: 'vmid', streamName: 'streamName', cameraType: 'cameraType' },
	streamHealth: { streamKey: 'streamKey' }
}));
vi.mock('$lib/server/db/client', () => {
	const chain: any = { from: () => chain, where: () => chain, get: () => m.camRow, all: () => [], orderBy: () => chain, limit: () => chain };
	return {
		db: { select: () => chain, insert: () => ({ values: () => ({ run: () => ({}), onConflictDoUpdate: () => ({ run: () => ({}) }) }) }), update: () => ({ set: () => ({ where: () => ({ run: () => ({}) }) }) }) },
		sqlite: {},
		DB_ABS_PATH: ''
	};
});
vi.mock('./crypto', () => ({
	decrypt: (v: string) => (v === 'enc:pw' ? SECRET : v === 'enc:code' ? CODE : 'other'),
	encrypt: () => 'enc:new'
}));
vi.mock('./ssh', () => ({
	connectToProxmox: m.connect,
	executeOnContainer: m.executeOnContainer,
	runStaticScript: m.runStaticScript,
	pushFileToContainer: m.pushFileToContainer,
	waitForContainerReady: vi.fn()
}));
vi.mock('./proxmox', () => ({
	createContainer: vi.fn(),
	startContainer: vi.fn(),
	getTemplateVmid: m.getTemplateVmid,
	cloneFromTemplate: vi.fn(),
	createTemplateFromContainer: m.createTemplateFromContainer
}));
vi.mock('./settings', () => ({ getSettings: vi.fn(async () => ({})), getSetting: vi.fn(async () => null) }));
vi.mock('./metrics', () => ({ recordMetric: vi.fn() }));
vi.mock('./protect-bridge', () => ({ fetchBootstrap: m.fetchBootstrap }));
vi.mock('./protect', () => ({ verifyOnvifServer: m.verifyOnvif }));
vi.mock('./events', () => ({ getEvents: m.getEvents, storeEvent: vi.fn() }));
vi.mock('$lib/server/rtsps-check', () => ({ describeRtsp: m.describeRtsp }));
vi.mock('$lib/server/camera-http', async (orig) => ({
	...(await orig<typeof import('$lib/server/camera-http')>()),
	basicText: m.basicText
}));
// MQTT: a fake client per connect; the test emits the library's events on it.
vi.mock('mqtt', () => ({
	default: {
		connect: (_url: string, opts: Record<string, unknown>) => {
			const c: any = new EventEmitter();
			c.opts = opts;
			c.subscribe = (_t: string, cb: (e: Error | null) => void) => cb(new Error(`SUBACK refused for bblp:${CODE}`));
			c.end = vi.fn();
			m.mqttClients.push(c);
			return c;
		}
	}
}));
// node:http as used by the debug device probe: the request fails with a message that quotes the URL.
vi.mock('node:http', async (orig) => ({
	...(await orig<typeof import('node:http')>()),
	request: (_url: unknown, _opts: unknown) => {
		const handlers: Record<string, (e: Error) => void> = {};
		const req = {
			on: (ev: string, fn: (e: Error) => void) => { handlers[ev] = fn; return req; },
			setTimeout: () => req,
			destroy: () => {},
			end: () => queueMicrotask(() => handlers.error?.(new Error(m.httpError)))
		};
		return req;
	}
}));

import { testMobotixConnection, configureGo2rtc, configureOnvif } from './onboarding';
import { checkStreamHealth } from './go2rtc';
import { probeGo2rtc, rtspAuthFor } from './stream-health-sampler';
import { buildCameraDebugHealth } from './camera-debug-health';
import { addBambuSubscriber, removeBambuSubscriber } from './bambu-mqtt';
import { cameraErrorText } from './credential-ref';
import { probeRtsp } from '$lib/server/camera-probe';

const b64 = (s: string) => Buffer.from(s).toString('base64');
const url = `rtsp://${USER}:${encodeURIComponent(SECRET)}@192.0.2.5:554/stream0`;
// Each camera's errors quote that camera's own secret (redaction knows only those).
const quoting = () => new Error(`${url} failed: ${SECRET} Basic ${b64(`${USER}:${SECRET}`)} ${Buffer.from(SECRET).toString('base64url')}`);
const quotingCode = () => new Error(`mqtts://bblp:${CODE}@192.0.2.6:8883 failed (${b64(`bblp:${CODE}`)}, ${Buffer.from(CODE).toString('base64url')})`);

const MOBOTIX = {
	id: 5, vmid: 2005, name: 'Hof', ip: '192.0.2.5', username: USER, password: 'enc:pw', cameraType: 'mobotix',
	containerIp: '192.0.2.60', streamName: 'cam_5', rtspAuthEnabled: true, accessCode: null, serialNumber: null,
	width: 1280, height: 720, fps: 10, bitrate: 2000, streamPath: '/stream0/mobotix.mjpeg'
};
const BAMBU = {
	id: 6, vmid: 2006, name: 'Drucker', ip: '192.0.2.6', username: 'bblp', password: '', cameraType: 'bambu', model: 'H2C',
	accessCode: 'enc:code', serialNumber: 'SER1', containerIp: '192.0.2.61', streamName: 'cam_6', rtspAuthEnabled: true
};

let spies: Array<ReturnType<typeof vi.spyOn>>;
const logs = () => spies.map((s) => s.mock.calls.map((c: unknown[]) => c.map(logArg).join(' ')).join('\n')).join('\n');
function expectClean(value: unknown) {
	const t = typeof value === 'string' ? value : JSON.stringify(value);
	for (const s of [SECRET, CODE]) expect(leakedForms(t, s, NAMES), t.slice(0, 300)).toEqual([]);
}

beforeEach(() => {
	vi.clearAllMocks();
	m.camRow = null;
	m.mqttClients.length = 0;
	m.httpError = `connect ECONNREFUSED http://${USER}:${SECRET}@192.0.2.5/record/current.jpg`;
	m.connect.mockResolvedValue({ dispose: vi.fn() });
	m.runStaticScript.mockResolvedValue({ stdout: '', stderr: '', code: 0 });
	m.executeOnContainer.mockResolvedValue({ stdout: '', stderr: '', code: 0 });
	m.pushFileToContainer.mockResolvedValue(undefined);
	spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((k) => vi.spyOn(console, k));
});
afterEach(() => {
	for (const s of spies) s.mockRestore();
	vi.unstubAllGlobals();
});

describe('log check itself', () => {
	it('an Error object handed to console is seen with its message', () => {
		console.error('failed:', quoting());
		expect(leakedForms(logs(), SECRET, NAMES)).not.toEqual([]);
	});
});

describe('services unmocked, transport throws errors that quote the secret', () => {
	it('probeRtsp: a thrown DESCRIBE error leaves only a fixed text', async () => {
		m.describeRtsp.mockRejectedValueOnce(quoting());
		const err = await probeRtsp('192.0.2.5', '/stream0', USER, SECRET).catch((e: Error) => e);
		expect(err).toBeInstanceOf(Error);
		expect((err as Error).message).toBe('RTSP stream check failed');
		expect(m.describeRtsp).toHaveBeenCalledWith('192.0.2.5', '/stream0', USER, SECRET, 5000);
	});

	it('testMobotixConnection: HTTP and RTSP failures quoting the secret → clean error, clean logs', async () => {
		m.basicText.mockRejectedValue(quoting());
		m.describeRtsp.mockRejectedValue(quoting());
		const r = await testMobotixConnection('192.0.2.5', USER, SECRET);
		expect(r.success).toBe(false);
		expect(m.describeRtsp).toHaveBeenCalledWith('192.0.2.5', '/stream0/mobotix.mjpeg', USER, SECRET, 5000);
		expectClean(r);

		m.describeRtsp.mockResolvedValueOnce({ ok: false, reason: 'AUTH' });
		const auth = await testMobotixConnection('192.0.2.5', USER, SECRET);
		expect(auth).toEqual({ success: false, error: 'RTSP authentication failed' });
		expectClean(logs());
	});

	it('checkStreamHealth / probeGo2rtc: DESCRIBE with the container login throws → fixed reason only', async () => {
		const auth = rtspAuthFor({ cameraType: 'mobotix', rtspAuthEnabled: true, username: USER, password: 'enc:pw' });
		expect(auth).toEqual({ username: USER, password: SECRET }); // marker is live
		m.describeRtsp.mockRejectedValue(quoting());
		expectClean(await checkStreamHealth('192.0.2.60', 'cam_5', auth));

		vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 200 })));
		const p = await probeGo2rtc('192.0.2.60', 'cam_5', auth);
		expect(m.describeRtsp).toHaveBeenLastCalledWith('192.0.2.60', '/cam_5', USER, SECRET, expect.any(Number), false, 8554);
		expectClean(p);
		expectClean(logs());
	});

	it('buildCameraDebugHealth: device, ONVIF, go2rtc and Protect errors quoting the secret → clean JSON and logs', async () => {
		m.verifyOnvif.mockRejectedValue(quoting());
		m.fetchBootstrap.mockRejectedValue(quoting());
		m.getEvents.mockReturnValue({ events: [] }); // local DB read, no camera transport
		m.describeRtsp.mockRejectedValue(quoting());
		vi.stubGlobal('fetch', vi.fn(async () => { throw quoting(); }));
		const health = await buildCameraDebugHealth(MOBOTIX as never);
		expect(health).toBeTruthy();
		expectClean(health);
		expectClean(logs());
	});

	it('configureGo2rtc: pct push stderr quoting the generated config → service logs nothing, route text is redacted', async () => {
		m.camRow = MOBOTIX;
		m.pushFileToContainer.mockImplementationOnce(async (_ssh: unknown, _vmid: number, content: string) => {
			expect(content).toContain(encodeURIComponent(SECRET)); // the real config carries the source login, URL-encoded
			throw new Error(`pct push failed: ${content}`);
		});
		const err = await configureGo2rtc(5, true).catch((e: unknown) => e);
		expect(err).toBeInstanceOf(Error);
		expectClean(logs()); // the service itself does not log the error
		expectClean(cameraErrorText(err, 5, 'go2rtc-Konfiguration')); // what configure-go2rtc / bambu/provision answer

		m.camRow = BAMBU;
		m.runStaticScript.mockRejectedValueOnce(new Error(`go2rtc: rtspx://bblp:${CODE}@192.0.2.6:322/streaming/live/1 refused`));
		const err2 = await configureGo2rtc(6, true).catch((e: unknown) => e);
		expect(err2).toBeInstanceOf(Error);
		expectClean(cameraErrorText(err2, 6, 'go2rtc-Konfiguration'));
		expectClean(logs());
	});

	it('configureOnvif: failing template creation is logged without the camera secret', async () => {
		m.camRow = MOBOTIX;
		m.getTemplateVmid.mockResolvedValue(null);
		m.createTemplateFromContainer.mockRejectedValue(quoting());
		m.basicText.mockResolvedValue('<td>MOBOTIX S15D-Sec</td>');
		await configureOnvif(5, false);
		await new Promise((r) => setTimeout(r, 0)); // fire-and-forget catch
		expect(m.createTemplateFromContainer).toHaveBeenCalledWith(2005);
		expect(logs()).toContain('[template] Failed to create template');
		expectClean(logs());
	});

	it('bambu-mqtt: connect, subscribe and error events quoting the access code stay out of the log', async () => {
		m.camRow = BAMBU;
		await addBambuSubscriber(6);
		const c = m.mqttClients.at(-1);
		expect(c.opts.password).toBe(CODE); // marker is live
		c.emit('connect'); // subscribe callback fails with the code in its text
		c.emit('error', Object.assign(quotingCode(), { code: 'ECONNRESET' }));
		c.emit('error', Object.assign(new Error(`Connection refused: Bad username or password bblp:${CODE}`), { code: 4 }));
		removeBambuSubscriber(6);
		expect(logs()).toContain('cam=6');
		expectClean(logs());
	});
});
