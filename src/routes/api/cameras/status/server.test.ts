// v1.3 Phase 22 Plan 02 Task 1 — GET /api/cameras/status response shape regression.
//
// Verifies HUB-UI-01: the response includes the 6 hub scalar fields plus
// `streamCatalog` and `outputs` arrays for every cam row. External cams get
// populated arrays from a batched DB load (no N+1); managed cams get [].
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

// ────────────────────────────────────────────────────────────────────────────
// Fixture rows — minimal shape mirroring `cameras.$inferSelect`. Only the
// columns the handler reads need realistic values; the rest can be defaults.
// ────────────────────────────────────────────────────────────────────────────
const managedCam = {
	id: 1,
	vmid: 2001,
	name: 'Hof',
	ip: '192.0.2.91',
	username: 'admin',
	password: 'enc:dummy',
	cameraType: 'mobotix',
	streamPath: '/stream0/mobotix.mjpeg',
	width: 1280,
	height: 720,
	fps: 20,
	bitrate: 2000,
	streamName: 'hof',
	rtspUrl: null,
	containerIp: null,
	status: 'configured',
	accessCode: null,
	serialNumber: null,
	model: null,
	printState: null,
	streamMode: 'adaptive',
	rtspAuthEnabled: false,
	source: 'managed',
	mac: null,
	externalId: null,
	hubBridgeId: null,
	manufacturer: null,
	modelName: null,
	kind: 'unknown',
	createdAt: '2026-05-07T10:00:00Z',
	updatedAt: '2026-05-07T10:00:00Z'
};

const externalCam = {
	id: 23,
	vmid: 0,
	name: 'Carport (Protect)',
	ip: '0.0.0.0',
	username: '',
	password: '',
	cameraType: 'mobotix',
	streamPath: '',
	width: 0,
	height: 0,
	fps: 0,
	bitrate: 0,
	streamName: '',
	rtspUrl: null,
	containerIp: null,
	status: 'verified',
	accessCode: null,
	serialNumber: null,
	model: null,
	printState: null,
	streamMode: 'adaptive',
	rtspAuthEnabled: false,
	source: 'external',
	mac: 'aabbccddee01',
	externalId: 'protect-uuid-1',
	hubBridgeId: 1,
	manufacturer: 'Ubiquiti',
	modelName: 'G4 Bullet',
	kind: 'first-party',
	createdAt: '2026-05-07T10:00:00Z',
	updatedAt: '2026-05-07T10:00:00Z'
};

const catalogRows = [
	{
		cameraId: 23,
		quality: 'high',
		codec: 'h264',
		width: 1920,
		height: 1080,
		fps: 30,
		bitrate: 4000000
	},
	{
		cameraId: 23,
		quality: 'low',
		codec: 'h264',
		width: 640,
		height: 360,
		fps: 15,
		bitrate: 500000
	}
];

const outputsRows = [
	{ cameraId: 23, outputType: 'loxone-mjpeg', enabled: 1 } // SQLite stores boolean as INTEGER 0/1
];

// ────────────────────────────────────────────────────────────────────────────
// vi.mock setup — env, DB, services. Keep modules minimal so handler runs.
// ────────────────────────────────────────────────────────────────────────────
vi.mock('$env/dynamic/private', () => ({
	env: { DB_ENCRYPTION_KEY: 'a'.repeat(32) }
}));

// Drizzle chain: handler does
//   db.select().from(cameras).all()                        — cam list
//   db.select(...).from(protectStreamCatalog).where(...)... — catalog batched
//   db.select(...).from(cameraOutputs).where(...)...        — outputs batched
// We branch by the `from(table)` arg.
const dbState = {
	cameraRows: [managedCam, externalCam] as any[],
	catalog: catalogRows as any[],
	outputs: outputsRows as any[]
};

const makeChain = (rows: any[]) => {
	const chain: any = {
		from: () => chain,
		where: () => chain,
		all: () => rows
	};
	return chain;
};

vi.mock('$lib/server/db/client', () => ({
	db: {
		select: (_columns?: any) => {
			// Without column selector → full select on cameras.
			// With column selector → branched select (catalog or outputs).
			// We disambiguate by the `from(...)` call's argument identity later.
			let table: any = null;
			const chain: any = {
				from: (t: any) => {
					table = t;
					return chain;
				},
				where: () => chain,
				all: () => {
					if (table === fakeTables.cameras) return dbState.cameraRows;
					if (table === fakeTables.protectStreamCatalog) return dbState.catalog;
					if (table === fakeTables.cameraOutputs) return dbState.outputs;
					return [];
				}
			};
			return chain;
		}
	}
}));

const fakeTables = {
	cameras: { __t: 'cameras' },
	cameraOutputs: { __t: 'cameraOutputs' },
	protectStreamCatalog: { __t: 'protectStreamCatalog' }
};

vi.mock('$lib/server/db/schema', () => ({
	cameras: fakeTables.cameras,
	cameraOutputs: fakeTables.cameraOutputs,
	protectStreamCatalog: fakeTables.protectStreamCatalog
}));

vi.mock('$lib/server/services/proxmox', () => ({
	listContainers: vi.fn().mockRejectedValue(new Error('proxmox unreachable in test'))
}));
vi.mock('$lib/server/services/settings', () => ({
	getSettings: vi.fn().mockResolvedValue({})
}));
vi.mock('$lib/server/services/crypto', () => ({
	decrypt: vi.fn().mockReturnValue('decrypted')
}));
vi.mock('$lib/server/services/protect', () => ({
	getProtectStatus: vi.fn().mockRejectedValue(new Error('protect unreachable in test'))
}));
vi.mock('$lib/server/services/events', () => ({
	getFlappingCameras: vi.fn().mockReturnValue([])
}));
vi.mock('$lib/server/services/bambu-mqtt', () => ({
	getBambuState: vi.fn().mockReturnValue({ connected: false, error: null })
}));
vi.mock('$lib/server/services/bambu-discovery', () => ({
	PRINTER_CAPABILITIES: {
		H2C: {
			chamberHeater: true,
			ams: 'full',
			xcamFeatures: [],
			cameraResolution: '1080p',
			cameraTransport: 'rtsps-322'
		}
	}
}));

// go2rtc liveness via RTSP OPTIONS, stream state via RTSP DESCRIBE.
const go2rtcMocks = vi.hoisted(() => ({ apiUp: vi.fn(), health: vi.fn() }));
vi.mock('$lib/server/services/go2rtc', async (importOriginal) => ({
	...(await importOriginal<typeof import('$lib/server/services/go2rtc')>()),
	isGo2rtcUp: go2rtcMocks.apiUp,
	checkStreamHealth: go2rtcMocks.health
}));

describe('GET /api/cameras/status — Phase 22 hub field expansion', () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it('200 — returns array including 6 hub scalar fields + streamCatalog + outputs', async () => {
		const { GET } = await import('./+server');
		const res = await GET({} as Parameters<typeof GET>[0]);
		expect(res.status).toBe(200);

		const body = (await res.json()) as any[];
		expect(Array.isArray(body)).toBe(true);
		expect(body.length).toBe(2);

		// Sorted alphabetically by name → Carport (Protect) first, then Hof
		const carport = body.find((c) => c.id === 23);
		const hof = body.find((c) => c.id === 1);
		expect(carport).toBeDefined();
		expect(hof).toBeDefined();

		// External cam: 6 scalar hub fields populated from cam row
		expect(carport.source).toBe('external');
		expect(carport.kind).toBe('first-party');
		expect(carport.manufacturer).toBe('Ubiquiti');
		expect(carport.modelName).toBe('G4 Bullet');
		expect(carport.externalId).toBe('protect-uuid-1');
		expect(carport.hubBridgeId).toBe(1);

		// External cam: streamCatalog populated from batched DB load (2 rows)
		expect(Array.isArray(carport.streamCatalog)).toBe(true);
		expect(carport.streamCatalog.length).toBe(2);
		const high = carport.streamCatalog.find((r: any) => r.quality === 'high');
		expect(high).toEqual({
			quality: 'high',
			codec: 'h264',
			width: 1920,
			height: 1080,
			fps: 30,
			bitrate: 4000000
		});

		// External cam: outputs populated (1 row)
		expect(Array.isArray(carport.outputs)).toBe(true);
		expect(carport.outputs.length).toBe(1);
		expect(carport.outputs[0]).toEqual({ outputType: 'loxone-mjpeg', enabled: true });

		// Managed cam: source defaults to 'managed', kind to 'unknown'
		expect(hof.source).toBe('managed');
		expect(hof.kind).toBe('unknown');
		expect(hof.manufacturer).toBeNull();
		expect(hof.modelName).toBeNull();
		expect(hof.externalId).toBeNull();
		expect(hof.hubBridgeId).toBeNull();
		// Managed cam: empty arrays (no leakage)
		expect(hof.streamCatalog).toEqual([]);
		expect(hof.outputs).toEqual([]);
	});

	it('regression — pre-existing fields still present on every row', async () => {
		const { GET } = await import('./+server');
		const res = await GET({} as Parameters<typeof GET>[0]);
		const body = (await res.json()) as any[];
		const hof = body.find((c) => c.id === 1);
		// Spot-check existing required fields are still emitted
		expect(hof.id).toBe(1);
		expect(hof.vmid).toBe(2001);
		expect(hof.name).toBe('Hof');
		expect(hof.cameraIp).toBe('192.0.2.91');
		expect(hof.cameraType).toBe('mobotix');
		expect(hof.status).toBe('configured');
		expect(hof.streamName).toBe('hof');
		expect(hof.snapshotUrl).toBe('/api/cameras/1/snapshot');
	});
});

describe('GET /api/cameras/status — go2rtc probes without /api/streams', () => {
	const SECRET = 'GEHEIM-ATTRAPPE-123';
	const bambuCam = {
		...managedCam,
		id: 7,
		vmid: 3001,
		name: 'Drucker',
		ip: '192.0.2.70',
		username: '',
		password: '',
		cameraType: 'bambu',
		streamName: 'bambu-7',
		containerIp: '192.0.2.71',
		rtspAuthEnabled: true,
		accessCode: 'enc:access-code',
		serialNumber: 'SERIAL1'
	};
	let savedRows: any[];

	beforeEach(async () => {
		vi.clearAllMocks();
		savedRows = dbState.cameraRows;
		dbState.cameraRows = [bambuCam];
		const proxmox = await import('$lib/server/services/proxmox');
		vi.mocked(proxmox.listContainers).mockResolvedValueOnce([{ vmid: 3001, status: 'running' }] as never);
		const crypto = await import('$lib/server/services/crypto');
		// Only the access code (= RTSP password of the Bambu container) decrypts to the
		// marker; the camera password itself is covered by the block below.
		vi.mocked(crypto.decrypt).mockImplementation((v: string) => (v === 'enc:access-code' ? SECRET : 'decrypted'));
		go2rtcMocks.apiUp.mockResolvedValue(true);
		go2rtcMocks.health.mockResolvedValue({ active: true, codec: 'H264', audioCodec: null, producers: 1, resolution: null });
		vi.stubGlobal('fetch', vi.fn().mockRejectedValue(Object.assign(new Error('refused'), { cause: { code: 'ECONNREFUSED' } })));
	});

	afterEach(() => {
		dbState.cameraRows = savedRows;
		vi.unstubAllGlobals();
	});

	it('derives go2rtcRunning from RTSP OPTIONS, streamInfo from DESCRIBE with the container RTSP credentials; counts unknown', async () => {
		const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m));
		const { GET } = await import('./+server');
		const res = await GET({} as Parameters<typeof GET>[0]);
		const text = await res.text();
		const [cam] = JSON.parse(text);

		expect(go2rtcMocks.apiUp).toHaveBeenCalledWith('192.0.2.71', 3000);
		expect(go2rtcMocks.health).toHaveBeenCalledWith(
			'192.0.2.71', 'bambu-7', expect.objectContaining({ password: SECRET }), 3000
		);
		expect(cam.go2rtcRunning).toBe(true);
		expect(cam.streamInfo).toEqual({
			active: true, codec: 'H264', audioCodec: null, producers: 1, resolution: null,
			unifiConnected: null, unifiStreams: null
		});
		expect(cam.connectedClients).toBeNull();
		expect(cam.setupOutdated).toBe(false);
		expect(cam).not.toHaveProperty('go2rtcWebUrl');
		// No HTTP call other than the ONVIF port probe — in particular no /api/streams.
		for (const [url] of vi.mocked(fetch).mock.calls) expect(String(url)).not.toContain('/api/streams');
		expect(text).not.toContain(SECRET);
		for (const spy of spies) expect(JSON.stringify(spy.mock.calls)).not.toContain(SECRET);
	});

	it('a container without the login counts as an old setup before any check, also while go2rtc is down', async () => {
		dbState.cameraRows = [{ ...bambuCam, rtspAuthEnabled: false }];
		go2rtcMocks.apiUp.mockResolvedValue(false);
		const { GET } = await import('./+server');
		const [cam] = await (await GET({} as Parameters<typeof GET>[0])).json();
		expect(cam.setupOutdated).toBe(true);
	});

	it('go2rtc down -> no DESCRIBE, streamInfo null', async () => {
		go2rtcMocks.apiUp.mockResolvedValue(false);
		const { GET } = await import('./+server');
		const [cam] = await (await GET({} as Parameters<typeof GET>[0])).json();
		expect(cam.go2rtcRunning).toBe(false);
		expect(cam.streamInfo).toBeNull();
		expect(go2rtcMocks.health).not.toHaveBeenCalled();
	});
});

describe('GET /api/cameras/status — no camera password in the response', () => {
	// Every encrypted column decrypts to the marker; the response must not carry it in any form.
	const SECRET = 'Kamera-Geheim:1@x/ä';
	const forms = [
		SECRET,
		encodeURIComponent(SECRET),
		encodeURI(SECRET),
		Buffer.from(SECRET).toString('base64'),
		Buffer.from(`admin:${SECRET}`).toString('base64')
	];

	beforeEach(async () => {
		vi.clearAllMocks();
		const crypto = await import('$lib/server/services/crypto');
		vi.mocked(crypto.decrypt).mockImplementation(() => SECRET);
		go2rtcMocks.apiUp.mockResolvedValue(false);
	});

	afterEach(async () => {
		const crypto = await import('$lib/server/services/crypto');
		vi.mocked(crypto.decrypt).mockReset().mockReturnValue('decrypted');
	});

	it('cameraWebUrl is the bare camera address; no plain, URL-encoded or Base64 password anywhere', async () => {
		const { GET } = await import('./+server');
		const text = await (await GET({} as Parameters<typeof GET>[0])).text();
		const rows = JSON.parse(text);
		const managed = rows.find((r: { id: number }) => r.id === 1);
		expect(managed.cameraWebUrl).toBe('http://192.0.2.91');
		for (const f of forms) expect(text).not.toContain(f);
		for (const f of forms) expect(text).not.toContain(JSON.stringify(f).slice(1, -1));
	});

	// go2rtc online (DESCRIBE path uses the secret), a
	// username other than admin, Base64url and double URL encoding; every
	// encrypted column (password, accessCode) decrypts to the marker.
	it('go2rtc online with RTSP auth, user ≠ admin: secret reaches DESCRIBE only, never response or log', async () => {
		const { leakedForms } = await import('$lib/server/services/__fixtures__/secret-forms');
		const saved = dbState.cameraRows;
		const user = 'kamera-nutzer';
		dbState.cameraRows = [
			{ ...managedCam, username: user, password: 'enc:pw', containerIp: '192.0.2.81', rtspAuthEnabled: true },
			{ ...managedCam, id: 8, vmid: 3002, name: 'Drucker', ip: '192.0.2.82', cameraType: 'bambu', username: 'bblp',
				password: 'enc:pw', accessCode: 'enc:code', serialNumber: 'SERIAL8', containerIp: '192.0.2.83',
				streamName: 'bambu-8', rtspAuthEnabled: true }
		];
		const proxmox = await import('$lib/server/services/proxmox');
		vi.mocked(proxmox.listContainers).mockResolvedValueOnce([
			{ vmid: 2001, status: 'running' }, { vmid: 3002, status: 'running' }
		] as never);
		go2rtcMocks.apiUp.mockResolvedValue(true);
		go2rtcMocks.health.mockResolvedValue({ active: true, codec: 'H264', audioCodec: null, producers: 1, resolution: null });
		vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('refused')));
		const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m));
		try {
			const { GET } = await import('./+server');
			const text = await (await GET({} as Parameters<typeof GET>[0])).text();
			// Positive: the DESCRIBE probe did get the secret (so the marker is live).
			expect(JSON.stringify(go2rtcMocks.health.mock.calls)).toContain(SECRET);
			expect(leakedForms(text, SECRET, [user, 'bblp', 'bambu', 'SERIAL8', 'admin'])).toEqual([]);
			for (const spy of spies) {
				expect(leakedForms(JSON.stringify(spy.mock.calls), SECRET, [user, 'bblp', 'bambu', 'SERIAL8'])).toEqual([]);
			}
		} finally {
			dbState.cameraRows = saved;
			vi.unstubAllGlobals();
			for (const spy of spies) spy.mockRestore();
		}
	});
});
