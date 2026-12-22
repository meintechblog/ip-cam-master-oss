// no decrypted camera secret in
// any API response or log line, plain, URL-encoded or Base64 — except the one
// explicit POST /api/cameras/[id]/credentials/reveal. Every encrypted column
// decrypts to a marker; error paths quote the marker in their messages.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { leakedForms, logArg, secretForms } from '$lib/server/services/__fixtures__/secret-forms';

const SECRET = 'Kamera-Geheim:1@x/ä'; // Mobotix/Loxone password column
const CODE = '48151623'; // Bambu access code column (8 digits: validated)
const NEW_CODE = '62951413'; // typed by the user in bambu-credentials
const USER = 'kamera-nutzer';
// Second marker with the characters quoting changes: ' " \ + % and space.
const SECRET2 = `Zw'ei"te\\Mar+ke %41 ä`;
const NAMES = [USER, 'bblp', 'bambu', 'SER1', 'admin'];

const m = vi.hoisted(() => ({
	basicStatus: vi.fn(),
	basicFetch: vi.fn(),
	basicText: vi.fn(),
	probeRtsp: vi.fn(),
	fetchA1: vi.fn(),
	httpCalls: [] as Array<Record<string, any>>,
	provStep: vi.fn(),
	testMobotix: vi.fn(),
	saveCameraRecord: vi.fn(),
	configureGo2rtc: vi.fn(),
	refreshContainerSetup: vi.fn(),
	runPreflight: vi.fn(),
	addSub: vi.fn(),
	removeSub: vi.fn(),
	updates: [] as Array<Record<string, unknown>>,
	inserts: [] as Array<Record<string, unknown>>,
	insertError: null as Error | null,
	yolo: false,
	state: { cameras: [] as any[], credentials: [] as any[] }
}));

const tables = vi.hoisted(() => ({
	cameras: { __t: 'cameras', id: 'id', ip: 'ip' },
	credentials: { __t: 'credentials', id: 'id' }
}));

vi.mock('$env/dynamic/private', () => ({ env: { DB_ENCRYPTION_KEY: 'a'.repeat(32) } }));
vi.mock('$lib/server/db/schema', () => tables);
vi.mock('drizzle-orm', () => ({ eq: (col: string, val: unknown) => ({ col, val }) }));
vi.mock('$lib/server/db/client', () => {
	const rowsOf = (t: { __t: string }) => (m.state as any)[t.__t] as any[];
	const match = (cond: any) => (r: any) => !cond || r[cond.col] === cond.val;
	return {
		db: {
			select: () => {
				let t: any;
				let cond: any = null;
				const c: any = {
					from: (x: any) => { t = x; return c; },
					where: (w: any) => { cond = w; return c; },
					get: () => rowsOf(t).find(match(cond)),
					all: () => rowsOf(t).filter(match(cond))
				};
				return c;
			},
			insert: () => ({
				values: (v: Record<string, unknown>) => ({
					run: () => {
						if (m.insertError) throw m.insertError;
						m.inserts.push(v);
						return { lastInsertRowid: 99 };
					}
				})
			}),
			update: () => ({ set: (v: Record<string, unknown>) => ({ where: () => ({ run: () => { m.updates.push(v); } }) }) })
		}
	};
});
vi.mock('$lib/server/services/crypto', () => ({
	decrypt: (v: string) => {
		if (v === 'enc:bad') throw new Error('Unsupported state or unable to authenticate data');
		return v === 'enc:pw' ? SECRET : v === 'enc:code' ? CODE : v === 'enc:pw2' ? SECRET2 : 'other';
	},
	encrypt: () => 'enc:new'
}));
vi.mock('$lib/server/camera-http', async (orig) => ({
	isPrivateAddress: (await orig<typeof import('$lib/server/camera-http')>()).isPrivateAddress,
	PRIVATE_ONLY_ERROR: 'Gespeicherte Logins nur an IP-Adressen im lokalen Netz',
	isValidHost: (v: unknown) => typeof v === 'string' && /^[\w.-]+$/.test(v),
	basicStatus: m.basicStatus,
	basicFetch: m.basicFetch,
	basicText: m.basicText,
	hostUrl: (h: string, p: string) => `http://${h}${p}`
}));
vi.mock('$lib/server/camera-probe', () => ({ probeRtsp: m.probeRtsp }));
vi.mock('$lib/server/services/bambu-a1-camera', () => ({ fetchA1SnapshotJpeg: m.fetchA1 }));
// Direct camera snapshot (node:http): the request fails with a message that quotes the URL.
vi.mock('node:http', async (orig) => ({
	...(await orig<typeof import('node:http')>()),
	request: (url: string, opts: Record<string, any>) => {
		m.httpCalls.push({ url, ...opts });
		const handlers: Record<string, (e: Error) => void> = {};
		const req = {
			on: (ev: string, fn: (e: Error) => void) => { handlers[ev] = fn; return req; },
			setTimeout: () => req,
			destroy: () => {},
			end: () => queueMicrotask(() => handlers.error?.(new Error(`ECONNRESET http://${USER}:${SECRET}@${url}`)))
		};
		return req;
	}
}));
vi.mock('$lib/server/mjpeg', () => ({ firstJpeg: vi.fn() }));
vi.mock('$lib/server/services/auth', () => ({ isYoloMode: () => m.yolo }));
vi.mock('$lib/server/services/onboarding', () => ({
	BAMBU_ADOPTION_USERNAME: 'bambu',
	testMobotixConnection: m.testMobotix,
	saveCameraRecord: m.saveCameraRecord,
	configureGo2rtc: m.configureGo2rtc,
	refreshContainerSetup: m.refreshContainerSetup,
	configureNginx: m.provStep,
	configureOnvif: m.provStep,
	createCameraContainer: m.provStep,
	verifyStream: m.provStep,
	getNextVmid: async () => 2099
}));
vi.mock('$lib/server/services/bambu-preflight', () => ({ runBambuPreflight: m.runPreflight, realDeps: {} }));
vi.mock('$lib/server/services/bambu-discovery', () => ({
	BAMBU_MODEL_ALLOWLIST: ['H2C', 'A1'],
	normalizeBambuModel: (x: string) => x,
	discoverBambuDevices: async () => []
}));
vi.mock('$lib/server/services/bambu-mqtt', () => ({ addBambuSubscriber: m.addSub, removeBambuSubscriber: m.removeSub }));

import { GET as credList, POST as credCreate } from './credentials/+server';
import { GET as credGet } from './credentials/[id]/+server';
import { POST as credTest } from './credentials/test/+server';
import { GET as camCredGet, PUT as camCredPut } from './cameras/[id]/credentials/+server';
import { POST as reveal } from './cameras/[id]/credentials/reveal/+server';
import { POST as testConnection } from './onboarding/test-connection/+server';
import { POST as snapshot } from './onboarding/snapshot/+server';
import { POST as saveCamera } from './onboarding/save-camera/+server';
import { POST as register } from './cameras/register/+server';
import { POST as bambuPreflight } from './onboarding/bambu/preflight/+server';
import { POST as bambuSave } from './onboarding/bambu/save-camera/+server';
import { POST as refreshSetup } from './cameras/[id]/refresh-setup/+server';
import { PATCH as bambuCreds } from './cameras/[id]/bambu-credentials/+server';
import { POST as reboot } from './cameras/[id]/reboot/+server';
import { GET as probe } from './cameras/[id]/probe/+server';
import { GET as a1Snapshot } from './cameras/[id]/a1-snapshot/+server';
import { GET as camSnapshot } from './cameras/[id]/snapshot/+server';
import * as discoveryRoute from './discovery/+server';
import { POST as cfgGo2rtc } from './onboarding/configure-go2rtc/+server';
import { POST as cfgNginx } from './onboarding/configure-nginx/+server';
import { POST as cfgOnvif } from './onboarding/configure-onvif/+server';
import { POST as createCt } from './onboarding/create-container/+server';
import { POST as verifyStreamRoute } from './onboarding/verify-stream/+server';
import { POST as bambuProvision } from './onboarding/bambu/provision/+server';
import { redactSecrets, isSameOrigin, resolveBasicCredential, resolveBambuCredential, secretSpellings } from '$lib/server/services/credential-ref';

const HOST = 'box.local:3000';
// As hooks.server.ts: a user only in a request with a valid session, none in YOLO mode.
const SESSION = { user: { userId: 1, username: 'admin', expiresAt: new Date(0) } };
const locals = () => (m.yolo ? {} : SESSION);
// isSameOrigin reads the configured ORIGIN of the service.
vi.stubEnv('ORIGIN', `http://${HOST}`);
function ev(params: Record<string, string>, body?: unknown, init: { method?: string; headers?: Record<string, string> } = {}) {
	const url = new URL(`http://${HOST}/api/x`);
	const request = new Request(url, {
		method: init.method ?? (body === undefined ? 'GET' : 'POST'),
		// Default same-origin; tests that pass headers decide themselves.
		headers: { 'Content-Type': 'application/json', host: HOST,
			...(init.headers ?? { origin: `http://${HOST}`, 'sec-fetch-site': 'same-origin' }) },
		body: body === undefined ? undefined : JSON.stringify(body)
	});
	return { params, request, url, locals: locals() } as never;
}
/** the scan is a same-origin POST; query as before. */
const SAME = { origin: `http://${HOST}`, 'sec-fetch-site': 'same-origin' };
function scan(query: string, headers: Record<string, string> = SAME): Promise<Response> {
	const url = new URL(`http://${HOST}/api/discovery?${query}`);
	const post = (discoveryRoute as Record<string, unknown>).POST as (e: unknown) => Promise<Response>;
	return post({ url, request: new Request(url, { method: 'POST', headers: { host: HOST, ...headers } }), params: {}, locals: locals() });
}
const b64 = (s: string) => Buffer.from(s).toString('base64');
const b64url = (s: string) => Buffer.from(s).toString('base64url');

/** Every response text and log line except the reveal answer. */
let transcript: string[];
/** The same across the whole file: every answer and log line of every test. */
const allSeen: string[] = [];
let spies: Array<ReturnType<typeof vi.spyOn>>;
async function text(res: Response | Promise<Response>): Promise<string> {
	const t = await (await res).text();
	transcript.push(t);
	allSeen.push(t);
	return t;
}
/** Console lines as text; Error objects with message, stack and cause. */
function logs(): string {
	return spies.map((s) => s.mock.calls.map((c: unknown[]) => c.map(logArg).join(' ')).join('\n')).join('\n');
}
function expectClean(t: string, secrets = [SECRET, CODE]) {
	for (const s of secrets) expect(leakedForms(t, s, NAMES), `leak of ${s.slice(0, 3)}… in ${t.slice(0, 200)}`).toEqual([]);
}

beforeEach(() => {
	vi.clearAllMocks();
	transcript = [];
	m.updates.length = 0;
	m.inserts.length = 0;
	m.httpCalls.length = 0;
	m.insertError = null;
	m.yolo = false;
	m.state.credentials = [
		{ id: 1, name: 'Mobotix Hof', type: 'mobotix', username: USER, password: 'enc:pw', accessCode: null, serialNumber: null, priority: 0 },
		{ id: 2, name: 'Drucker', type: 'bambu', username: 'bblp', password: 'enc:code', accessCode: 'enc:code', serialNumber: 'SER1', priority: 1 }
	];
	m.state.cameras = [
		{ id: 5, vmid: 2005, name: 'Hof', ip: '192.168.2.5', username: USER, password: 'enc:pw', cameraType: 'mobotix', accessCode: null, serialNumber: null, rtspAuthEnabled: true },
		{ id: 6, vmid: 2006, name: 'Drucker', ip: '192.168.2.6', username: 'bblp', password: '', cameraType: 'bambu', accessCode: 'enc:code', serialNumber: 'SER1', rtspAuthEnabled: true, containerIp: '192.168.2.60' },
		{ id: 7, vmid: 2007, name: 'A1', ip: '192.168.2.17', username: 'bblp', password: '', cameraType: 'bambu', model: 'A1', accessCode: 'enc:code', serialNumber: 'SER2', rtspAuthEnabled: false }
	];
	spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((k) => vi.spyOn(console, k));
});
afterEach(() => {
	allSeen.push(logs());
	for (const s of spies) s.mockRestore();
	vi.unstubAllGlobals();
});

describe('responses without the secret', () => {
	it('GET /api/credentials and /api/credentials/[id]: name, user, serial, hasSecret — no secret', async () => {
		// List: hasSecret only, not even the secret's length; unreadable/missing = false.
		m.state.credentials.push({ id: 3, name: 'Kaputt', type: 'mobotix', username: 'x', password: 'enc:bad', accessCode: null, serialNumber: null, priority: 2 });
		m.state.credentials.push({ id: 4, name: 'Ohne', type: 'bambu', username: 'bblp', password: '', accessCode: null, serialNumber: 'SER3', priority: 3 });
		const list = JSON.parse(await text(credList(ev({}))));
		expect(list).toEqual([
			{ id: 1, name: 'Mobotix Hof', type: 'mobotix', username: USER, hasSecret: true, priority: 0 },
			{ id: 2, name: 'Drucker', type: 'bambu', serialNumber: 'SER1', hasSecret: true, priority: 1 },
			{ id: 3, name: 'Kaputt', type: 'mobotix', username: 'x', hasSecret: false, priority: 2 },
			{ id: 4, name: 'Ohne', type: 'bambu', serialNumber: 'SER3', hasSecret: false, priority: 3 }
		]);
		const mob = JSON.parse(await text(credGet(ev({ id: '1' }))));
		const bam = JSON.parse(await text(credGet(ev({ id: '2' }))));
		expect(mob).toEqual({ id: 1, name: 'Mobotix Hof', type: 'mobotix', username: USER, hasSecret: true });
		expect(bam).toEqual({ id: 2, name: 'Drucker', type: 'bambu', serialNumber: 'SER1', hasSecret: true });
		expectClean(transcript.join('\n'));
	});

	it('POST /api/credentials/test: credentialId, tested and untested, never the password; Bambu rows not tried', async () => {
		m.basicStatus.mockResolvedValue('200');
		const ok = JSON.parse(await text(credTest(ev({}, { ip: '192.168.2.5', cameraType: 'mobotix' }))));
		expect(ok).toEqual({ success: true, credentialId: 1, name: 'Mobotix Hof', username: USER });
		// Marker is live: the probe used the decrypted password, and only the Mobotix row.
		expect(m.basicStatus).toHaveBeenCalledWith('192.168.2.5', '/record/current.jpg', USER, SECRET, 3000);
		expect(JSON.stringify(m.basicStatus.mock.calls)).not.toContain(CODE);

		m.basicStatus.mockResolvedValue('401');
		const untested = JSON.parse(await text(credTest(ev({}, { ip: '192.168.2.5', cameraType: 'mobotix' }))));
		expect(untested).toMatchObject({ success: true, credentialId: 1, untested: true });
		expect(untested).not.toHaveProperty('password');
		await text(credTest(ev({}, { ip: '192.168.2.5' })));

		// the probe throws an error quoting the source URL and the Basic header.
		m.basicStatus.mockReset();
		m.basicStatus.mockRejectedValue(
			new Error(`curl http://${USER}:${encodeURIComponent(SECRET)}@192.168.2.5/record/current.jpg (Basic ${b64(`${USER}:${SECRET}`)}) ${SECRET}`)
		);
		const thrown = JSON.parse(await text(credTest(ev({}, { ip: '192.168.2.5', cameraType: 'mobotix' }))));
		expect(thrown).toMatchObject({ success: true, credentialId: 1, untested: true });
		expect(m.basicStatus).toHaveBeenCalledWith('192.168.2.5', '/record/current.jpg', USER, SECRET, 3000);
		const none = JSON.parse(await text(credTest(ev({}, { ip: '192.168.2.5' }))));
		expect(none.success).toBe(false);
		expectClean(transcript.join('\n') + logs());
	});

	it('GET /api/cameras/[id]/credentials: username + hasPassword, no secret (Mobotix and Bambu)', async () => {
		const mob = JSON.parse(await text(camCredGet(ev({ id: '5' }))));
		const bam = JSON.parse(await text(camCredGet(ev({ id: '6' }))));
		expect(mob).toEqual({ username: USER, hasPassword: true, rtspAuthEnabled: true, cameraType: 'mobotix' });
		expect(bam).toEqual({ username: 'bambu', hasPassword: true, rtspAuthEnabled: true, cameraType: 'bambu' });
		expectClean(transcript.join('\n'));
	});

	it('PUT /api/cameras/[id]/credentials: empty field = unchanged (tests stored), removal only explicit, errors without secret', async () => {
		m.basicStatus.mockResolvedValue('200');
		const keep = JSON.parse(await text(camCredPut(ev({ id: '5' }, { username: USER, password: '', test: true }, { method: 'PUT' }))));
		expect(keep.success).toBe(true);
		expect(m.basicStatus).toHaveBeenCalledWith('192.168.2.5', '/record/current.jpg', USER, SECRET, 3000);
		expect(m.updates.at(-1)).not.toHaveProperty('password');

		m.basicStatus.mockResolvedValue(`401 ${SECRET}`); // status text that echoes input
		const bad = JSON.parse(await text(camCredPut(ev({ id: '5' }, { username: USER, test: true }, { method: 'PUT' }))));
		expect(bad.success).toBe(false);

		const cleared = JSON.parse(await text(camCredPut(ev({ id: '5' }, { username: USER, clearPassword: true }, { method: 'PUT' }))));
		expect(cleared.success).toBe(true);
		expect(m.updates.at(-1)).toMatchObject({ password: '' });

		const both = await camCredPut(ev({ id: '5' }, { username: USER, password: 'neu', clearPassword: true }, { method: 'PUT' }));
		expect(both.status).toBe(400);
		await text(both); // into the transcript
		expectClean(transcript.join('\n') + logs());
	});
});

describe('routes take credentialId and resolve on the server; error texts redacted', () => {
	it('test-connection: resolves id, error text quoting the RTSP URL / Basic header is redacted', async () => {
		m.testMobotix.mockResolvedValueOnce({
			success: false,
			error: `ffprobe rtsp://${USER}:${encodeURIComponent(SECRET)}@192.168.2.5:554 failed (Basic ${b64(`${USER}:${SECRET}`)})`
		});
		const r1 = JSON.parse(await text(testConnection(ev({}, { ip: '192.168.2.5', credentialId: 1, cameraType: 'mobotix' }))));
		expect(r1.success).toBe(false);
		expect(m.testMobotix).toHaveBeenCalledWith('192.168.2.5', USER, SECRET);

		m.testMobotix.mockRejectedValueOnce(
			new Error(`spawn failed for ${SECRET} / ${b64url(`${USER}:${SECRET}`)} / ${encodeURIComponent(encodeURIComponent(SECRET))}`)
		);
		const r2 = await testConnection(ev({}, { ip: '192.168.2.5', credentialId: 1, cameraType: 'mobotix' }));
		expect(r2.status).toBe(500);
		await text(r2);

		const unknown = await testConnection(ev({}, { ip: '192.168.2.5', credentialId: 2 })); // Bambu row is no camera login
		expect(unknown.status).toBe(404);
		await text(unknown);
		expectClean(transcript.join('\n') + logs());
	});

	it('snapshot / save-camera / register: id resolved, thrown messages redacted', async () => {
		m.basicFetch.mockRejectedValueOnce(new Error(`GET http://${USER}:${SECRET}@192.168.2.5/record/current.jpg`));
		const snap = await snapshot(ev({}, { ip: '192.168.2.5', credentialId: 1 }));
		expect(snap.status).toBe(500);
		expect(await text(snap)).toContain('***'); // the redacted first error answer is in the transcript
		expect(m.basicFetch).toHaveBeenCalledWith('192.168.2.5', '/record/current.jpg', USER, SECRET, 5000);

		m.saveCameraRecord.mockRejectedValueOnce(new Error(`insert failed: ${SECRET}`));
		const s1 = await saveCamera(ev({}, { name: 'Neu', ip: '192.168.2.7', credentialId: 1, vmid: 2007 }));
		expect(s1.status).toBe(500);
		await text(s1);
		m.saveCameraRecord.mockResolvedValueOnce(77);
		const s2 = JSON.parse(await text(saveCamera(ev({}, { name: 'Neu', ip: '192.168.2.7', credentialId: 1, vmid: 2007 }))));
		expect(s2).toEqual({ success: true, cameraId: 77 });
		expect(m.saveCameraRecord).toHaveBeenLastCalledWith(expect.objectContaining({ username: USER, password: SECRET }));

		m.insertError = new Error(`UNIQUE failed (${b64(SECRET)})`);
		const r1 = await register(ev({}, { name: 'Onvif', ip: '192.168.2.8', credentialId: 1 }));
		expect(r1.status).toBe(500);
		await text(r1);
		m.insertError = null;
		await text(register(ev({}, { name: 'Onvif', ip: '192.168.2.8', credentialId: 1 })));
		expect(m.inserts.at(-1)).toMatchObject({ username: USER, password: 'enc:new' });
		expectClean(transcript.join('\n') + logs());
	});

	it('Bambu preflight / save-camera: saved access code by id; preflight error hint redacted', async () => {
		m.runPreflight.mockRejectedValueOnce(new Error(`TLS to bblp:${CODE}@192.168.2.6 (${b64url(`bblp:${CODE}`)})`));
		const p1 = await bambuPreflight(ev({}, { ip: '192.168.2.6', serialNumber: 'SER1', credentialId: 2, model: 'H2C' }));
		expect(p1.status).toBe(500);
		await text(p1);
		expect(m.runPreflight).toHaveBeenCalledWith({ ip: '192.168.2.6', serialNumber: 'SER1', accessCode: CODE }, {}, 'H2C');
		m.runPreflight.mockResolvedValueOnce({ ok: true });
		await text(bambuPreflight(ev({}, { ip: '192.168.2.6', serialNumber: 'SER1', credentialId: 2 })));

		const notBambu = await bambuPreflight(ev({}, { ip: '192.168.2.6', serialNumber: 'SER1', credentialId: 1 }));
		expect(notBambu.status).toBe(404);
		await text(notBambu);

		const saved = JSON.parse(await text(bambuSave(ev({}, { name: 'Drucker 2', ip: '192.168.2.16', credentialId: 2, model: 'H2C' }))));
		expect(saved).toEqual({ success: true, cameraId: 99 });
		expect(m.inserts.at(-1)).toMatchObject({ serialNumber: 'SER1', accessCode: 'enc:new' });
		expectClean(transcript.join('\n') + logs());
	});

	it('refresh-setup: errors are redacted, one run per camera, foreign origin refused', async () => {
		expect((await refreshSetup(ev({ id: '5' }, {}))).status).toBe(400); // no container yet
		Object.assign(m.state.cameras.find((c) => c.id === 5), { vmid: 2005, containerIp: '192.0.2.50' });
		Object.assign(m.state.cameras.find((c) => c.id === 6), { vmid: 2006, containerIp: '192.0.2.61' });
		m.refreshContainerSetup.mockRejectedValueOnce(new Error(`bambu source rtspx://bblp:${CODE}@192.168.2.6:322`));
		const printer = await refreshSetup(ev({ id: '6' }, {}));
		expect(printer.status).toBe(500);
		expect(await text(printer)).toContain('Neu einrichten fehlgeschlagen');
		m.refreshContainerSetup.mockRejectedValueOnce(
			new Error(`go2rtc: rtsp://${USER}:${encodeURIComponent(encodeURIComponent(SECRET))}@192.168.2.5/x ${SECRET} ${encodeURIComponent(SECRET)} ${b64(`${USER}:${SECRET}`)}`)
		);
		const failed = await refreshSetup(ev({ id: '5' }, {}));
		expect(failed.status).toBe(500);
		expect(await text(failed)).toContain('Neu einrichten fehlgeschlagen');
		expectClean(transcript.join('\n') + logs());

		let finish = () => {};
		m.refreshContainerSetup.mockImplementationOnce(() => new Promise<void>((done) => (finish = done)));
		const first = refreshSetup(ev({ id: '5' }, {}));
		expect((await refreshSetup(ev({ id: '5' }, {}))).status).toBe(409);
		finish();
		expect(await (await first).json()).toEqual({ success: true });

		m.refreshContainerSetup.mockClear();
		expect((await refreshSetup(ev({ id: '5' }, {}, { headers: { origin: 'http://evil.example' } }))).status).toBe(403);
		expect((await refreshSetup(ev({ id: '4711' }, {}))).status).toBe(404);
		expect(m.refreshContainerSetup).not.toHaveBeenCalled();
	});

	it('bambu-credentials: MQTT reconnect error with the new code stays out of the log', async () => {
		m.addSub.mockRejectedValueOnce(new Error(`mqtts://bblp:${NEW_CODE}@192.168.2.6:8883 refused`));
		await text(bambuCreds(ev({ id: '6' }, { accessCode: NEW_CODE }, { method: 'PATCH' })));
		expectClean(transcript.join('\n') + logs(), [NEW_CODE, CODE]);
		expect(logs()).toContain('cam=6');
	});

	it('POST /api/credentials (typed by a human) answers without echoing it', async () => {
		await text(credCreate(ev({}, { name: 'Neu', type: 'mobotix', username: USER, password: SECRET })));
		await text(credCreate(ev({}, { name: 'Neu B', type: 'bambu', accessCode: CODE })));
		expectClean(transcript.join('\n') + logs());
	});
});

describe('provisioning steps by cameraId: remote errors quoting the generated config are redacted', () => {
	const pwErr = () => new Error(`pct push stderr: rtsp://${USER}:${encodeURIComponent(SECRET)}@192.168.2.5:554/x ${SECRET} ${b64(`${USER}:${SECRET}`)}`);
	const codeErr = () => new Error(`go2rtc: rtspx://bblp:${CODE}@192.168.2.6:322/streaming/live/1 (${b64url(`bblp:${CODE}`)}) ${CODE}`);

	it.each([
		['configure-go2rtc', () => cfgGo2rtc, 'configureGo2rtc'],
		['configure-nginx', () => cfgNginx, 'provStep'],
		['configure-onvif', () => cfgOnvif, 'provStep'],
		['create-container', () => createCt, 'provStep'],
		['verify-stream', () => verifyStreamRoute, 'provStep']
	] as const)('%s: 500 answer is a fixed text, the detail in the log redacted (Mobotix and Bambu)', async (_n, route, mockName) => {
		(m as any)[mockName].mockRejectedValueOnce(pwErr());
		const r1 = await route()(ev({}, { cameraId: 5 }));
		expect(r1.status).toBe(500);
		const t1 = await text(r1);
		expect(t1).toContain('fehlgeschlagen – Details im Server-Log');
		expect(t1).not.toContain('***'); // no remote text at all
		expect(logs()).toContain('camera=5 failed: Error: pct push stderr: rtsp://');
		(m as any)[mockName].mockRejectedValueOnce(codeErr());
		const r2 = await route()(ev({}, { cameraId: '6' }));
		expect(r2.status).toBe(500);
		expect(await text(r2)).toContain('fehlgeschlagen – Details im Server-Log');
		expect(logs()).toContain('camera=6 failed: Error: go2rtc: rtspx://*** (***) ***'); // stream links lose login, host and path
		expectClean(transcript.join('\n') + logs());
	});

	it('second marker with quote characters: every config quoting in a remote error is removed from the log', async () => {
		m.state.cameras.push({ id: 8, vmid: 2008, name: 'Quote', ip: '192.168.2.8', username: USER, password: 'enc:pw2', cameraType: 'mobotix', accessCode: null, serialNumber: null, rtspAuthEnabled: true });
		const yamlSq = SECRET2.replace(/'/g, "''");
		const shSq = SECRET2.replace(/'/g, `'\\''`);
		const jsonEsc = JSON.stringify(SECRET2).slice(1, -1);
		const lower = encodeURIComponent(SECRET2).replace(/%[0-9A-F]{2}/g, (x) => x.toLowerCase());
		const plus = new URLSearchParams({ x: SECRET2 }).toString().slice(2);
		m.configureGo2rtc.mockRejectedValueOnce(
			new Error(`yaml: password: '${yamlSq}' | sh: echo '${shSq}' | json: "${jsonEsc}" | ${lower} | ${plus} | ${SECRET2}`)
		);
		const r = await cfgGo2rtc(ev({}, { cameraId: 8 }));
		expect(r.status).toBe(500);
		expect(await text(r)).toContain('go2rtc-Konfiguration fehlgeschlagen');
		expect(logs()).toContain("yaml: password: '***' | sh: echo '***' | json: \"***\" | *** | *** | ***");
		expectClean(transcript.join('\n') + logs(), [SECRET, CODE, SECRET2]);
	});

	it('bambu/provision: failing step and failing MQTT subscriber stay without the access code', async () => {
		m.provStep.mockRejectedValueOnce(codeErr());
		const r1 = await bambuProvision(ev({}, { cameraId: 6 }));
		expect(r1.status).toBe(500);
		expect(await text(r1)).toContain('Bambu-Einrichtung fehlgeschlagen – Details im Server-Log');

		m.provStep
			.mockResolvedValueOnce({ vmid: 2006, containerIp: '192.168.2.60', fromTemplate: true }) // createCameraContainer
			.mockResolvedValueOnce(undefined) // configureOnvif
			.mockResolvedValueOnce({ success: true, rtspUrl: 'rtsp://192.168.2.60:8554/cam_6', streamInfo: {} }); // verifyStream
		m.configureGo2rtc.mockResolvedValueOnce(undefined);
		m.addSub.mockRejectedValueOnce(codeErr());
		const r2 = JSON.parse(await text(bambuProvision(ev({}, { cameraId: 6 }))));
		expect(r2.success).toBe(true);
		await new Promise((r) => setTimeout(r, 0)); // fire-and-forget subscriber catch
		expect(logs()).toContain('[provision bambu-mqtt subscriber] camera=6 failed: Error: go2rtc: rtspx://*** (***) ***');
		expectClean(transcript.join('\n') + logs());
	});
});

describe('the other routes that decrypt a camera secret (reboot, probe, snapshots, discovery)', () => {
	const quoting = () => new Error(`http://${USER}:${encodeURIComponent(SECRET)}@192.168.2.5/x ${SECRET} Basic ${b64(`${USER}:${SECRET}`)} ${b64url(CODE)} ${CODE}`);

	it('reboot: camera answers and thrown errors quoting the secret stay out of answer and log', async () => {
		m.basicText.mockRejectedValueOnce(quoting());
		const r = await reboot(ev({ id: '5' }, {}));
		expect(r.status).toBe(500);
		await text(r);
		expect(m.basicText).toHaveBeenCalledWith('192.168.2.5', '/admin/rcontrol?action=reboot', USER, SECRET, 5000);
		m.basicText.mockResolvedValueOnce(`no ${SECRET}`);
		m.basicStatus.mockResolvedValueOnce(`500 ${SECRET}`);
		await text(reboot(ev({ id: '5' }, {})));
		expectClean(transcript.join('\n') + logs());
	});

	it('probe: HTTP and RTSP failures quoting the secret → null fields only', async () => {
		m.basicText.mockRejectedValueOnce(quoting());
		m.probeRtsp.mockRejectedValueOnce(quoting());
		const p = JSON.parse(await text(probe(ev({ id: '5' }))));
		expect(p).toMatchObject({ liveFps: null, cameraModel: null, firmwareVersion: null });
		expect(m.probeRtsp).toHaveBeenCalledWith('192.168.2.5', '/stream0/mobotix.mjpeg', USER, SECRET);
		expectClean(transcript.join('\n') + logs());
	});

	it('a1-snapshot: access code goes to the printer only; failure answer is a fixed text', async () => {
		m.fetchA1.mockResolvedValueOnce(null);
		const r = await a1Snapshot(ev({ id: '7' }));
		expect(r.status).toBe(502);
		await text(r);
		expect(m.fetchA1).toHaveBeenCalledWith('192.168.2.17', CODE, 8000);
		expectClean(transcript.join('\n') + logs());
	});

	it('cameras/[id]/snapshot: direct Mobotix fallback with Basic header; transport error quoting the URL → 502 fixed text', async () => {
		const r = await camSnapshot(ev({ id: '5' }));
		expect(r.status).toBe(502);
		await text(r);
		expect(m.httpCalls[0]?.headers?.Authorization).toBe(`Basic ${b64(`${USER}:${SECRET}`)}`); // marker is live
		expectClean(transcript.join('\n') + logs());
	});

	it('discovery: name lookup with saved logins; thrown errors and camera pages stay out of the answer', async () => {
		vi.stubGlobal('fetch', vi.fn(async (u: string) =>
			String(u).includes('/onvif/') ? new Response('', { status: 404 }) : new Response('<html>MOBOTIX</html>', { status: 200 })
		));
		m.basicFetch.mockRejectedValue(quoting());
		const body = JSON.parse(await text(scan('subnet=192.168.2&start=9&end=9')));
		expect(body.cameras).toEqual([{ ip: '192.168.2.9', type: 'mobotix', alreadyOnboarded: false, name: null }]);
		expect(m.basicFetch).toHaveBeenCalledWith('192.168.2.9', '/', USER, SECRET, 2000);
		expectClean(transcript.join('\n') + logs());
	});
});

describe('POST /api/cameras/[id]/credentials/reveal', () => {
	const same = { origin: `http://${HOST}`, 'sec-fetch-site': 'same-origin' };

	it('same origin: the secret, Cache-Control no-store, log with camera id and time only', async () => {
		const res = await reveal(ev({ id: '5' }, {}, { headers: same }));
		expect(res.status).toBe(200);
		expect(res.headers.get('cache-control')).toBe('no-store');
		expect(await res.json()).toEqual({ username: USER, password: SECRET });
		const bam = await reveal(ev({ id: '6' }, {}, { headers: same }));
		expect(await bam.json()).toEqual({ username: 'bambu', password: CODE });
		expect(logs()).toContain('reveal camera=5');
		expectClean(logs());
	});

	it.each([
		['foreign origin', { origin: 'http://evil.example' }],
		['no origin', {}],
		['cross-site fetch', { origin: `http://${HOST}`, 'sec-fetch-site': 'cross-site' }],
		['malformed origin', { origin: 'null' }],
		['Sec-Fetch-Site none', { origin: `http://${HOST}`, 'sec-fetch-site': 'none' }],
		['Sec-Fetch-Site same-site', { origin: `http://${HOST}`, 'sec-fetch-site': 'same-site' }],
		['rebinding: foreign Origin and matching Host', { origin: 'http://rebind.example', host: 'rebind.example' }]
	])('%s → 403 without secret', async (_n, headers) => {
		const res = await reveal(ev({ id: '5' }, {}, { headers }));
		expect(res.status).toBe(403);
		expect(res.headers.get('cache-control')).toBe('no-store');
		expectClean(await text(res) + logs());
	});

	it('YOLO mode (no login): 403 even from the same origin, no secret', async () => {
		m.yolo = true;
		const res = await reveal(ev({ id: '5' }, {}, { headers: same }));
		expect(res.status).toBe(403);
		expect(res.headers.get('cache-control')).toBe('no-store');
		expect(await text(res)).toContain('ohne Anmeldung');
		expectClean(transcript.join('\n') + logs());
	});

	it('positive proof: across all other routes exercised above the marker appears only in reveal', async () => {
		// Replays the read paths in one transcript and contrasts it with reveal.
		m.basicStatus.mockResolvedValue('200');
		await text(credList(ev({})));
		await text(credGet(ev({ id: '1' })));
		await text(credGet(ev({ id: '2' })));
		await text(credTest(ev({}, { ip: '192.168.2.5', cameraType: 'mobotix' })));
		await text(camCredGet(ev({ id: '5' })));
		await text(camCredGet(ev({ id: '6' })));
		expectClean(transcript.join('\n') + logs());
		const revealed = await (await reveal(ev({ id: '5' }, {}, { headers: same }))).text();
		expect(revealed).toContain(JSON.stringify(SECRET).slice(1, -1));
	});
});

describe('saved logins never go to a public or named host', () => {
	const PUB = '203.0.113.7';
	const PRIVATE_ONLY = 'Gespeicherte Logins nur an IP-Adressen im lokalen Netz';

	it.each([
		['test-connection', () => testConnection(ev({}, { ip: PUB, cameraType: 'mobotix', credentialId: 1 }))],
		['test-connection (Loxone)', () => testConnection(ev({}, { ip: 'cam.example', cameraType: 'loxone', credentialId: 1 }))],
		['snapshot', () => snapshot(ev({}, { ip: PUB, cameraType: 'mobotix', credentialId: 1 }))],
		['save-camera', () => saveCamera(ev({}, { name: 'X', ip: PUB, vmid: 2099, credentialId: 1 }))],
		['register', () => register(ev({}, { name: 'X', ip: PUB, cameraType: 'mobotix', credentialId: 1 }))],
		['credentials/test', () => credTest(ev({}, { ip: PUB, cameraType: 'mobotix' }))],
		['bambu preflight', () => bambuPreflight(ev({}, { ip: PUB, credentialId: 2, serialNumber: 'SER1' }))],
		['bambu save-camera', () => bambuSave(ev({}, { name: 'B', ip: PUB, credentialId: 2, serialNumber: 'SER1', model: 'H2C' }))]
	])('%s: 400, nothing sent, nothing stored', async (_n, call) => {
		const res = await call();
		expect(res.status).toBe(400);
		const t = await text(res);
		expect(t).toContain(PRIVATE_ONLY);
		for (const f of [m.basicStatus, m.basicFetch, m.basicText, m.testMobotix, m.runPreflight, m.saveCameraRecord]) expect(f).not.toHaveBeenCalled();
		expect(m.inserts).toEqual([]);
		expect(m.updates).toEqual([]);
		expectClean(transcript.join('\n') + logs());
	});

	// a cross-site POST (text/plain JSON, no preflight) must not
	// send a saved login even to a private target.
	const LAN = '192.168.2.50';
	const CROSS = { headers: { origin: 'http://evil.example', 'sec-fetch-site': 'cross-site' } };
	it.each([
		['test-connection', () => testConnection(ev({}, { ip: LAN, cameraType: 'mobotix', credentialId: 1 }, CROSS))],
		['snapshot', () => snapshot(ev({}, { ip: LAN, cameraType: 'mobotix', credentialId: 1 }, CROSS))],
		['save-camera', () => saveCamera(ev({}, { name: 'X', ip: LAN, vmid: 2099, credentialId: 1 }, CROSS))],
		['register', () => register(ev({}, { name: 'X', ip: LAN, cameraType: 'mobotix', credentialId: 1 }, CROSS))],
		['credentials/test', () => credTest(ev({}, { ip: LAN, cameraType: 'mobotix' }, CROSS))],
		['bambu preflight', () => bambuPreflight(ev({}, { ip: LAN, credentialId: 2, serialNumber: 'SER1' }, CROSS))],
		['bambu save-camera', () => bambuSave(ev({}, { name: 'B', ip: LAN, credentialId: 2, serialNumber: 'SER1', model: 'H2C' }, CROSS))],
		['credentials/test without Origin', () => credTest(ev({}, { ip: LAN, cameraType: 'mobotix' }, { headers: {} }))]
	])('%s cross-site: 403, nothing sent, nothing stored', async (_n, call) => {
		const res = await call();
		expect(res.status).toBe(403);
		expect(res.headers.get('cache-control')).toBe('no-store');
		await text(res);
		for (const f of [m.basicStatus, m.basicFetch, m.basicText, m.testMobotix, m.runPreflight, m.saveCameraRecord]) expect(f).not.toHaveBeenCalled();
		expect(m.inserts).toEqual([]);
		expect(m.updates).toEqual([]);
	});

	it('discovery: a public subnet is refused, nothing is sent', async () => {
		const fetched = vi.fn();
		vi.stubGlobal('fetch', fetched);
		const res = await scan('subnet=203.0.113&start=9&end=9');
		expect(res.status).toBe(400);
		await text(res);
		expect(fetched).not.toHaveBeenCalled();
		expect(m.basicFetch).not.toHaveBeenCalled();
	});

	it.each([
		['credentials/test', () => credTest],
		['credentials POST', () => credCreate],
		['configure-go2rtc', () => cfgGo2rtc],
		['configure-nginx', () => cfgNginx],
		['configure-onvif', () => cfgOnvif],
		['create-container', () => createCt],
		['verify-stream', () => verifyStreamRoute],
		['bambu/provision', () => bambuProvision]
	] as const)('%s: invalid JSON → 400, not 500', async (_n, route) => {
		const url = new URL(`http://${HOST}/api/x`);
		const headers = { origin: `http://${HOST}`, 'sec-fetch-site': 'same-origin' };
		const res = await (route() as any)({ request: new Request(url, { method: 'POST', headers, body: '{kaputt' }), url, params: {}, locals: locals() } as never);
		expect(res.status).toBe(400);
		await text(res);
	});
});

// Must stay the last describe block before the helpers: tests in a file run in order.
describe('exclusivity over the whole file', () => {
	it('every answer and log line of every route test above is clean; only reveal carries the marker', async () => {
		expect(allSeen.length).toBeGreaterThan(60); // all tests contributed (answers + one log dump each)
		expectClean(allSeen.join('\n'), [SECRET, CODE, NEW_CODE]);
		const same = { origin: `http://${HOST}`, 'sec-fetch-site': 'same-origin' };
		const revealed = await (await reveal(ev({ id: '5' }, {}, { headers: same }))).text();
		expect(revealed).toContain(JSON.stringify(SECRET).slice(1, -1));
	});
});

describe('credential-ref helpers', () => {
	it('typed login wins over credentialId; id as string accepted; garbage rejected', () => {
		const LAN = '192.168.2.5';
		expect(resolveBasicCredential({ username: 'u', password: 'p', credentialId: 1 }, LAN, locals())).toEqual({ ok: true, username: 'u', password: 'p', credentialId: null });
		expect(resolveBasicCredential({ credentialId: '1' }, LAN, locals())).toMatchObject({ ok: true, username: USER, password: SECRET, credentialId: 1 });
		expect(resolveBasicCredential({ credentialId: '1; drop' }, LAN, locals())).toMatchObject({ ok: false, status: 400 });
		expect(resolveBasicCredential({ credentialId: 9 }, LAN, locals())).toMatchObject({ ok: false, status: 404 });
	});

	it('Bambu: a typed serial wins over the saved one', () => {
		expect(resolveBambuCredential({ credentialId: 2, serialNumber: ' SER9 ' }, '192.168.2.6', locals())).toMatchObject({ ok: true, serialNumber: 'SER9', accessCode: CODE });
		expect(resolveBambuCredential({ credentialId: 2 }, '192.168.2.6', locals())).toMatchObject({ ok: true, serialNumber: 'SER1' });
		expect(resolveBambuCredential({ credentialId: 2, serialNumber: '' }, '192.168.2.6', locals())).toMatchObject({ ok: true, serialNumber: 'SER1' });
	});

	it('a saved login resolves only for a private IP literal; a typed login for any host', () => {
		for (const host of ['203.0.113.7', 'cam.example', 'cam.local', '127.0.0.1', '::1', '::ffff:192.168.2.5', '', undefined, 5]) {
			expect(resolveBasicCredential({ credentialId: 1 }, host, locals()), String(host)).toMatchObject({ ok: false, status: 400 });
			expect(resolveBambuCredential({ credentialId: 2 }, host, locals()), String(host)).toMatchObject({ ok: false, status: 400 });
		}
		for (const host of ['10.1.2.3', '172.16.0.9', '172.31.255.1', '192.168.2.5', '169.254.1.1', 'fd00::5', 'fe80::1', ' 192.168.2.5 ']) {
			expect(resolveBasicCredential({ credentialId: 1 }, host, locals()), host).toMatchObject({ ok: true, password: SECRET });
		}
		for (const host of ['172.15.0.1', '172.32.0.1', '192.169.0.1', 'fec0::1']) {
			expect(resolveBasicCredential({ credentialId: 1 }, host, locals()), host).toMatchObject({ ok: false, status: 400 });
		}
		expect(resolveBasicCredential({ username: 'u', password: 'p' }, '203.0.113.7', locals())).toMatchObject({ ok: true, credentialId: null });
		expect(resolveBambuCredential({ accessCode: '11112222' }, '203.0.113.7', locals())).toMatchObject({ ok: true, credentialId: null });
	});

	it('redactSecrets removes every form, longest first', () => {
		// b64url(user:secret) differs from Base64 here ('/' vs '_'), so the url variant is really covered.
		expect(b64url(`${USER}:${SECRET}`)).not.toBe(b64(`${USER}:${SECRET}`).replace(/=+$/, ''));
		const t = `a ${SECRET} b ${encodeURIComponent(SECRET)} c ${b64(`${USER}:${SECRET}`)} d ${b64url(SECRET)} e ${encodeURIComponent(encodeURIComponent(SECRET))} f ${b64url(`${USER}:${SECRET}`)}`;
		const out = redactSecrets(t, [SECRET], [USER]);
		expect(leakedForms(out, SECRET, [USER])).toEqual([]);
		expect(out).toBe('a *** b *** c *** d *** e *** f ***');
	});

	it('redactSecrets: second marker with quote characters, every spelling', () => {
		const forms = secretForms(SECRET2, [USER]);
		expect(forms.length).toBeGreaterThanOrEqual(12); // 12 spellings + Base64 of value and user:value
		const out = redactSecrets(forms.map((f, i) => `<${i}:${f}>`).join(' '), [SECRET2], [USER]);
		expect(leakedForms(out, SECRET2, [USER])).toEqual([]);
		expect(out).toBe(forms.map((_f, i) => `<${i}:***>`).join(' '));
		// the implementation also knows the quoted forms of the encoded value
		expect(secretSpellings(SECRET2)).toEqual(expect.arrayContaining([
			encodeURIComponent(SECRET2).replace(/'/g, "''"),
			JSON.stringify(SECRET2).slice(1, -1).replace('ä', '\\u00e4')
		]));
	});

	it('isSameOrigin compares Origin with the request origin only, never with the Host header', () => {
		const url = new URL(`http://${HOST}/x`);
		const req = (h: Record<string, string>) => new Request(url, { method: 'POST', headers: h });
		expect(isSameOrigin(req({ origin: `http://${HOST}` }), url)).toBe(true);
		expect(isSameOrigin(req({ origin: `http://${HOST}`, 'sec-fetch-site': 'same-origin' }), url)).toBe(true);
		expect(isSameOrigin(req({ origin: `https://${HOST}` }), url)).toBe(false); // scheme counts
		expect(isSameOrigin(req({ origin: 'http://proxy.example', host: 'proxy.example' }), url)).toBe(false); // Host fallback gone
		expect(isSameOrigin(req({ origin: `http://${HOST}.evil.example` }), url)).toBe(false);
		expect(isSameOrigin(req({ origin: `http://${HOST}`, 'sec-fetch-site': 'none' }), url)).toBe(false);
		expect(isSameOrigin(req({ origin: `http://${HOST}`, 'sec-fetch-site': 'same-site' }), url)).toBe(false);
		expect(isSameOrigin(req({}), url)).toBe(false);
	});

	it('isSameOrigin fails closed without a configured ORIGIN or when url.origin differs from it', () => {
		const url = new URL(`http://${HOST}/x`);
		const req = (h: Record<string, string>) => new Request(url, { method: 'POST', headers: h });
		const same = { origin: `http://${HOST}`, 'sec-fetch-site': 'same-origin' };
		try {
			vi.stubEnv('ORIGIN', '');
			expect(isSameOrigin(req(same), url)).toBe(false); // adapter-node took url from the Host header
			vi.stubEnv('ORIGIN', 'http://192.168.3.50');
			expect(isSameOrigin(req(same), url)).toBe(false); // url and Origin agree, configured ORIGIN does not
			vi.stubEnv('ORIGIN', 'kein url');
			expect(isSameOrigin(req(same), url)).toBe(false);
		} finally {
			vi.stubEnv('ORIGIN', `http://${HOST}`);
		}
		expect(isSameOrigin(req(same), url)).toBe(true);
	});
});

describe('saved logins only with a login, discovery only same-origin', () => {
	const LAN = '192.168.3.99'; // a private IP the app does not know (attacker in the LAN)
	const mobotixPage = () => vi.stubGlobal('fetch', vi.fn(async (u: string) =>
		String(u).includes('/onvif/') ? new Response('', { status: 404 }) : new Response('<html>MOBOTIX</html>', { status: 200 })
	));

	it('credentials/test without a login (YOLO): 403, no saved login leaves the box', async () => {
		m.yolo = true;
		m.basicStatus.mockResolvedValue('401');
		const res = await credTest(ev({}, { ip: LAN, cameraType: 'mobotix' }));
		expect(res.status).toBe(403);
		expect(res.headers.get('cache-control')).toBe('no-store');
		await text(res);
		expect(m.basicStatus).not.toHaveBeenCalled();
	});

	it('saved login by id without a login (YOLO): refused for every target, typed logins still work', () => {
		m.yolo = true;
		expect(resolveBasicCredential({ credentialId: 1 }, LAN, locals())).toMatchObject({ ok: false, status: 403 });
		expect(resolveBambuCredential({ credentialId: 2 }, LAN, locals())).toMatchObject({ ok: false, status: 403 });
		expect(resolveBasicCredential({ username: 'u', password: 'p' }, LAN, locals())).toMatchObject({ ok: true, username: 'u', password: 'p' });
		expect(resolveBambuCredential({ accessCode: '12345678' }, LAN, locals())).toMatchObject({ ok: true, accessCode: '12345678' });
		m.yolo = false;
		expect(resolveBasicCredential({ credentialId: 1 }, LAN, locals())).toMatchObject({ ok: true, password: SECRET });
	});

	it('discovery has no GET any more (an <img> or link cannot start it)', () => {
		expect((discoveryRoute as Record<string, unknown>).GET).toBeUndefined();
	});

	it.each([
		['without Origin', {}],
		['from another page', { origin: 'http://192.168.3.99' }],
		['cross-site', { origin: `http://${HOST}`, 'sec-fetch-site': 'cross-site' }]
	])('discovery %s: 403, no scan, no saved login', async (_n, headers) => {
		mobotixPage();
		m.basicFetch.mockResolvedValue(new Response('<title>Hof Live</title>'));
		const res = await scan('subnet=192.168.2&start=9&end=9', headers as Record<string, string>);
		expect(res.status).toBe(403);
		await text(res);
		expect(fetch).not.toHaveBeenCalled();
		expect(m.basicFetch).not.toHaveBeenCalled();
	});

	it('discovery with a login: name lookup with Mobotix/Loxone logins only, never a Bambu access code', async () => {
		mobotixPage();
		// No title: the loop goes on through every saved login it would try.
		m.basicFetch.mockImplementation(async () => new Response('<html></html>'));
		const body = JSON.parse(await text(scan('subnet=192.168.2&start=9&end=9')));
		expect(body.cameras).toHaveLength(1);
		expect(m.basicFetch.mock.calls.map((c) => [c[2], c[3]])).toEqual([[USER, SECRET]]);
	});

	// the hook let the request through without a session; the login is switched on while it runs.
	it('discovery started in YOLO mode, login switched on during the scan: no saved login is sent', async () => {
		m.yolo = true;
		vi.stubGlobal('fetch', vi.fn(async (u: string) => {
			m.yolo = false;
			return String(u).includes('/onvif/') ? new Response('', { status: 404 }) : new Response('<html>MOBOTIX</html>');
		}));
		const body = JSON.parse(await text(scan('subnet=192.168.2&start=9&end=9')));
		expect(m.yolo).toBe(false);
		expect(body.cameras).toEqual([{ ip: '192.168.2.9', type: 'mobotix', alreadyOnboarded: false, name: null }]);
		expect(m.basicFetch).not.toHaveBeenCalled();
	});

	it('discovery started with a login, YOLO mode switched on during the scan: no saved login is sent', async () => {
		vi.stubGlobal('fetch', vi.fn(async (u: string) => {
			m.yolo = true;
			return String(u).includes('/onvif/') ? new Response('', { status: 404 }) : new Response('<html>MOBOTIX</html>');
		}));
		expect(JSON.parse(await text(scan('subnet=192.168.2&start=9&end=9'))).cameras).toHaveLength(1);
		expect(m.basicFetch).not.toHaveBeenCalled();
	});

	it.each([
		['test-connection', testConnection, { cameraType: 'mobotix', credentialId: 1 }],
		['snapshot', snapshot, { cameraType: 'mobotix', credentialId: 1 }],
		['save-camera', saveCamera, { name: 'X', vmid: 2099, credentialId: 1 }],
		['register', register, { name: 'X', cameraType: 'mobotix', credentialId: 1 }],
		['bambu preflight', bambuPreflight, { credentialId: 2, serialNumber: 'SER1' }],
		['bambu save-camera', bambuSave, { name: 'B', credentialId: 2, serialNumber: 'SER1', model: 'H2C' }]
	])('%s started in YOLO mode, login switched on while the body is read: refused, nothing sent or stored', async (_n, handler, body) => {
		m.yolo = true;
		const event = ev({}, { ip: LAN, ...body }) as { request: Request };
		const read = event.request.json.bind(event.request);
		event.request.json = async () => {
			m.yolo = false;
			return read();
		};
		const res = await (handler as unknown as (e: unknown) => Promise<Response>)(event);
		expect(res.status).toBe(_n === 'snapshot' ? 400 : 403); // snapshot: fixed 400 for every unresolved login
		await text(res);
		for (const f of [m.basicStatus, m.basicFetch, m.basicText, m.testMobotix, m.runPreflight, m.saveCameraRecord]) expect(f).not.toHaveBeenCalled();
		expect(m.inserts).toEqual([]);
	});

	it('discovery without a login (YOLO): devices are found, no saved login is sent', async () => {
		m.yolo = true;
		mobotixPage();
		const body = JSON.parse(await text(scan('subnet=192.168.2&start=9&end=9')));
		expect(body.cameras).toEqual([{ ip: '192.168.2.9', type: 'mobotix', alreadyOnboarded: false, name: null }]);
		expect(m.basicFetch).not.toHaveBeenCalled();
	});
});
