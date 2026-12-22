import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const transport = vi.hoisted(() => ({ probe: vi.fn(), fetch: vi.fn() }));
vi.mock('$lib/server/camera-probe', () => ({ probeRtsp: transport.probe }));
afterEach(() => vi.unstubAllGlobals());

// Mock $env/dynamic/private
vi.mock('$env/dynamic/private', () => ({
	env: {
		DB_ENCRYPTION_KEY: 'a'.repeat(32)
	}
}));

// Hoisted mocks
const {
	mockConnectToProxmox,
	mockExecuteOnContainer,
	mockPushFileToContainer,
	mockWaitForContainerReady,
	mockGenerateGo2rtcConfig,
	mockGenerateSystemdUnit,
	mockGetInstallCommands,
	mockCheckStreamHealth,
	mockCreateContainer,
	mockStartContainer,
	mockGetTemplateVmid,
	mockGetSettings,
	mockEncrypt,
	mockDecrypt,
	mockDbInsert,
	mockDbSelect,
	mockDbUpdate,
	mockValues,
	mockOnConflictDoUpdate,
	mockRun,
	mockWhere,
	mockAll,
	mockSet,
	mockSshDispose
} = vi.hoisted(() => ({
	mockConnectToProxmox: vi.fn(),
	mockExecuteOnContainer: vi.fn(),
	mockPushFileToContainer: vi.fn(),
	mockWaitForContainerReady: vi.fn(),
	mockGenerateGo2rtcConfig: vi.fn(),
	mockGenerateSystemdUnit: vi.fn(),
	mockGetInstallCommands: vi.fn(),
	mockCheckStreamHealth: vi.fn(),
	mockCreateContainer: vi.fn(),
	mockStartContainer: vi.fn(),
	mockGetTemplateVmid: vi.fn(),
	mockGetSettings: vi.fn(),
	mockEncrypt: vi.fn(),
	mockDecrypt: vi.fn(),
	mockDbInsert: vi.fn(),
	mockDbSelect: vi.fn(),
	mockDbUpdate: vi.fn(),
	mockValues: vi.fn(),
	mockOnConflictDoUpdate: vi.fn(),
	mockRun: vi.fn(),
	mockWhere: vi.fn(),
	mockAll: vi.fn(),
	mockSet: vi.fn(),
	mockSshDispose: vi.fn()
}));

vi.mock('./ssh', () => ({
	connectToProxmox: mockConnectToProxmox,
	executeOnContainer: mockExecuteOnContainer,
	runStaticScript: mockExecuteOnContainer,
	pushFileToContainer: mockPushFileToContainer,
	waitForContainerReady: mockWaitForContainerReady
}));

vi.mock('./go2rtc', () => ({
	generateGo2rtcConfig: mockGenerateGo2rtcConfig,
	generateSystemdUnit: mockGenerateSystemdUnit,
	getInstallCommands: mockGetInstallCommands,
	checkStreamHealth: mockCheckStreamHealth,
	getOnvifSoapPatch: vi.fn().mockReturnValue('// SOAP patch'),
	getOnvifGatewayPatch: vi.fn().mockReturnValue('// gateway patch'),
	getOnvifAudioPatch: vi.fn().mockReturnValue('// audio patch script'),
	getOnvifInstallCommands: vi.fn().mockReturnValue(['echo install']),
	generateOnvifConfig: vi.fn().mockReturnValue('onvif: []'),
	generateOnvifSystemdUnit: vi.fn().mockReturnValue('[Service]'),
	generateGo2rtcConfigLoxone: vi.fn().mockReturnValue('streams: {}'),
	generateGo2rtcConfigBambu: vi.fn().mockReturnValue('streams: { bambu: [] }'),
	generateGo2rtcConfigBambuA1: vi.fn().mockReturnValue('streams: { bambu_a1: [] }'),
	generateNginxConfig: vi.fn().mockReturnValue('server {}'),
	getNginxInstallCommands: vi.fn().mockReturnValue(['echo nginx'])
}));

vi.mock('./proxmox', () => ({
	createContainer: mockCreateContainer,
	startContainer: mockStartContainer,
	getTemplateVmid: mockGetTemplateVmid,
	cloneFromTemplate: vi.fn(),
	createTemplateFromContainer: vi.fn()
}));

vi.mock('./settings', () => ({
	getSettings: mockGetSettings,
	getSetting: vi.fn()
}));

vi.mock('./crypto', () => ({
	encrypt: mockEncrypt,
	decrypt: mockDecrypt
}));

vi.mock('$lib/server/db/schema', () => ({
	settings: {},
	containers: {},
	cameras: { vmid: 'vmid', id: 'id', status: 'status', containerIp: 'containerIp', rtspUrl: 'rtspUrl' }
}));

vi.mock('$lib/server/db/client', () => {
	const selectChain = {
		from: () => ({
			where: (...args: unknown[]) => {
				mockWhere(...args);
				return { all: mockAll, get: () => mockAll()?.[0] };
			},
			all: mockAll
		})
	};

	const updateChain = {
		set: (...args: unknown[]) => {
			mockSet(...args);
			return {
				where: (...args2: unknown[]) => {
					mockWhere(...args2);
					return { run: mockRun };
				}
			};
		}
	};

	return {
		db: {
			insert: (...args: unknown[]) => {
				mockDbInsert(...args);
				return {
					values: (...args2: unknown[]) => {
						mockValues(...args2);
						return {
							onConflictDoUpdate: (...args3: unknown[]) => {
								mockOnConflictDoUpdate(...args3);
								return { run: mockRun };
							},
							returning: () => [{ id: 1 }],
							run: mockRun
						};
					}
				};
			},
			select: (...args: unknown[]) => {
				mockDbSelect(...args);
				return selectChain;
			},
			update: (...args: unknown[]) => {
				mockDbUpdate(...args);
				return updateChain;
			}
		}
	};
});

import {
	testMobotixConnection,
	createCameraContainer,
	configureGo2rtc,
	configureOnvif,
	refreshContainerSetup,
	verifyStream,
	saveCameraRecord,
	getNextVmid
} from './onboarding';

const mockSsh = {
	execCommand: mockExecuteOnContainer,
	dispose: mockSshDispose
};

describe('onboarding service', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		transport.probe.mockReset();
		transport.fetch.mockReset().mockImplementation(async () => new Response(''));
		vi.stubGlobal('fetch', transport.fetch);

		mockConnectToProxmox.mockResolvedValue(mockSsh);
		mockGetSettings.mockResolvedValue({
			proxmox_host: '192.0.2.16',
			proxmox_vmid_start: '200'
		});
		mockDecrypt.mockImplementation((v: string) => v);
		mockEncrypt.mockImplementation((v: string) => `enc:${v}`);
	});

	describe('testMobotixConnection', () => {
		it.each(['RTSP authentication failed', 'RTSP connection timed out'])('returns the existing error format for %s', async (error) => {
			transport.probe.mockRejectedValue(new Error(error));
			expect(await testMobotixConnection('192.0.2.22', '`id`', 'a"$(touch /tmp/x)"'))
				.toEqual({ success: false, error });
			expect(transport.probe).toHaveBeenCalledTimes(error.includes('authentication') ? 1 : 2);
		});

		it('does not substitute configured HTTP fps for absent SDP framerate', async () => {
			transport.probe.mockResolvedValue({ fps: null });
			transport.fetch.mockImplementation(async () => new Response('customsize=640x480\nframerate100=1500'));
			const result = await testMobotixConnection('192.0.2.22', '`id`', 'a"$(touch /tmp/x)"');
			expect(result).toMatchObject({ success: true, resolution: '640x480' });
			expect(result.fps).toBeUndefined();
		});

		it('uses Basic fetch and authenticated RTSP with hostile credentials', async () => {
			transport.probe.mockResolvedValue({ resolution: '1280x720', fps: 20 });
			const username = '`id`';
			const password = 'a"$(touch /tmp/x)"';
			const result = await testMobotixConnection('192.0.2.22', username, password);
			expect(result).toMatchObject({ success: true, resolution: '1280x720', fps: 20 });
			expect(transport.fetch.mock.calls[0][1].headers.Authorization).toBe(`Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`);
			expect(transport.probe).toHaveBeenCalledWith('192.0.2.22', '/stream0/mobotix.mjpeg', username, password);
			expect(mockConnectToProxmox).not.toHaveBeenCalled();
		});

		it('tries the alternate RTSP path when the primary fails', async () => {
			transport.probe.mockRejectedValueOnce(new Error('RTSP stream not available')).mockResolvedValueOnce({ resolution: '640x480', fps: 15 });
			const result = await testMobotixConnection('192.0.2.22', '`id`', 'a"$(touch /tmp/x)"');
			expect(result).toMatchObject({ success: true, streamPath: '/mobotix.mjpeg' });
			expect(transport.probe).toHaveBeenNthCalledWith(2, '192.0.2.22', '/mobotix.mjpeg', '`id`', 'a"$(touch /tmp/x)"');
		});

		it('reads optional resolution only after authenticated RTSP succeeds', async () => {
			transport.probe.mockResolvedValue({ fps: 15 });
			transport.fetch.mockImplementation(async () => new Response('customsize=640x480\nframerate100=1500'));
			const result = await testMobotixConnection('192.0.2.22', '`id`', 'a"$(touch /tmp/x)"');
			expect(result).toMatchObject({ success: true, resolution: '640x480', fps: 15 });
			expect(transport.fetch).toHaveBeenCalledTimes(2);
		});

		it.each(['1.2.3.4;id', '$(id)'])('rejects invalid host %s', async (ip) => {
			expect((await testMobotixConnection(ip, '`id`', 'a"$(touch /tmp/x)"')).success).toBe(false);
			expect(transport.fetch).not.toHaveBeenCalled();
			expect(transport.probe).not.toHaveBeenCalled();
		});
	});

	it('fetches the ONVIF model with a Basic header and keeps network model text out of shell scripts', async () => {
		mockAll.mockReturnValue([{ id: 1, vmid: 200, name: 'Camera', ip: '192.0.2.1', username: '`id`', password: 'a"$(touch /tmp/x)"', cameraType: 'mobotix' }]);
		mockExecuteOnContainer.mockResolvedValue({ stdout: '', stderr: '', code: 0 });
		transport.fetch.mockImplementation(async () => new Response('<td>MOBOTIX $(id)</td>'));
		await configureOnvif(1, true);
		expect(transport.fetch.mock.calls[0][1].headers.Authorization).toBe(`Basic ${Buffer.from('`id`:a"$(touch /tmp/x)"').toString('base64')}`);
		const commands = mockExecuteOnContainer.mock.calls.map((call) => call[2]);
		expect(commands.some((command) => Array.isArray(command) && command[0] === 'sed')).toBe(true);
		expect(commands.filter((command) => typeof command === 'string').join('\n')).not.toContain('$(id)');
	});

	it('configureOnvif pushes the gateway before the patch that loads it, both before the restart', async () => {
		mockAll.mockReturnValue([{ id: 1, vmid: 200, name: 'Hof', ip: '192.0.2.1', username: 'u', password: 'p', cameraType: 'loxone' }]);
		mockExecuteOnContainer.mockResolvedValue({ stdout: '', stderr: '', code: 0 });
		await configureOnvif(1, true);
		const gateway = mockPushFileToContainer.mock.calls.findIndex((call) => call[3] === '/root/onvif-server/src/gateway.cjs');
		expect(mockPushFileToContainer.mock.calls[gateway][2]).toContain('createSnapshotServer');
		const order = (find: (call: unknown[]) => boolean) => mockExecuteOnContainer.mock.invocationCallOrder[mockExecuteOnContainer.mock.calls.findIndex(find)];
		const patched = order((call) => JSON.stringify(call[2]) === JSON.stringify(['node', '/tmp/patch-onvif-gateway.js']));
		expect(mockPushFileToContainer.mock.invocationCallOrder[gateway]).toBeLessThan(patched);
		expect(patched).toBeLessThan(order((call) => String(call[2]).includes('restart onvif-server')));
	});

	describe('refreshContainerSetup', () => {
		const camera = { id: 1, vmid: 200, name: 'Hof', ip: '192.0.2.1', username: 'u', password: 'p', cameraType: 'mobotix', streamName: 'cam-200', rtspAuthEnabled: true };
		beforeEach(() => mockDecrypt.mockImplementation((value: string) => value));
		const UUID = '3fa85f64-5717-4562-b3fc-2c963f66afa6';
		const answer = (configYaml: string) =>
			mockExecuteOnContainer.mockImplementation(async (_ssh: unknown, _vmid: unknown, command: unknown) => ({
				stdout: JSON.stringify(command) === JSON.stringify(['cat', '/root/onvif-server/config.yaml']) ? configYaml : '',
				stderr: '', code: 0
			}));

		it('keeps UUID, names and status; restarts go2rtc only when it runs; installs nothing', async () => {
			mockAll.mockReturnValue([camera]);
			answer(`onvif:\n  - mac: bc:24:11:00:00:01\n    uuid: ${UUID}\n`);
			await refreshContainerSetup(1);
			const { generateOnvifConfig } = await import('./go2rtc');
			expect(vi.mocked(generateOnvifConfig).mock.lastCall?.[0]).toMatchObject({ uuid: UUID, streamName: 'cam-200' });
			const commands = mockExecuteOnContainer.mock.calls.map((call) => JSON.stringify(call[2]));
			expect(commands.some((c) => c.includes('"sed"'))).toBe(false);
			expect(commands.some((c) => c.includes('kernel/random/uuid'))).toBe(false);
			expect(commands.some((c) => c.includes('echo install'))).toBe(false);
			expect(commands.some((c) => c.includes('try-restart go2rtc'))).toBe(true);
			expect(mockPushFileToContainer.mock.calls.map((call) => call[3])).toEqual(
				expect.arrayContaining(['/etc/go2rtc/go2rtc.yaml', '/root/onvif-server/config.yaml', '/root/onvif-server/src/gateway.cjs'])
			);
			expect(transport.fetch).not.toHaveBeenCalled(); // no model lookup at the camera
			expect(mockSet).not.toHaveBeenCalled();
		});

		it('adds the login to a container set up without one and records it afterwards', async () => {
			mockAll.mockReturnValue([{ ...camera, rtspAuthEnabled: false }]);
			answer(`onvif:\n  - mac: bc:24:11:00:00:01\n    uuid: ${UUID}\n`);
			await refreshContainerSetup(1);
			expect(mockGenerateGo2rtcConfig).toHaveBeenLastCalledWith(
				expect.objectContaining({ rtspAuth: { username: 'u', password: 'p' } })
			);
			expect(mockSet).toHaveBeenCalledOnce();
			expect(mockSet).toHaveBeenCalledWith(expect.objectContaining({ rtspAuthEnabled: true }));
			const restart = mockExecuteOnContainer.mock.calls.findIndex((c) => String(c[2]).includes('try-restart go2rtc'));
			expect(mockExecuteOnContainer.mock.invocationCallOrder[restart]).toBeLessThan(mockSet.mock.invocationCallOrder[0]);
		});

		it('leaves the old state recorded when the restart fails', async () => {
			mockAll.mockReturnValue([{ ...camera, rtspAuthEnabled: false }]);
			mockExecuteOnContainer.mockImplementation(async (_ssh: unknown, _vmid: unknown, command: unknown) => {
				if (String(command).includes('try-restart go2rtc')) throw new Error('restart failed');
				return { stdout: `onvif:\n  - mac: bc:24:11:00:00:01\n    uuid: ${UUID}\n`, stderr: '', code: 0 };
			});
			await expect(refreshContainerSetup(1)).rejects.toThrow('restart failed');
			expect(mockSet).not.toHaveBeenCalled();
		});

		it.each([{ username: '' }, { password: '' }, { cameraType: 'bambu', accessCode: null }])(
			'stops before changing anything when no complete login is stored (%j)',
			async (missing) => {
				mockAll.mockReturnValue([{ ...camera, rtspAuthEnabled: false, ...missing }]);
				answer(`onvif:\n  - mac: bc:24:11:00:00:01\n    uuid: ${UUID}\n`);
				await expect(refreshContainerSetup(1)).rejects.toThrow('gespeichert');
				await expect(configureGo2rtc(1)).rejects.toThrow('gespeichert');
				expect(mockConnectToProxmox).not.toHaveBeenCalled();
				expect(mockPushFileToContainer).not.toHaveBeenCalled();
			}
		);

		it('stops before changing anything when the container has no ONVIF identity', async () => {
			mockAll.mockReturnValue([camera]);
			answer('');
			await expect(refreshContainerSetup(1)).rejects.toThrow('ONVIF-Kennung');
			expect(mockPushFileToContainer).not.toHaveBeenCalled();
		});
	});

	describe('createCameraContainer', () => {
		const mockCamera = {
			id: 1,
			vmid: 200,
			name: 'Einfahrt',
			ip: '192.0.2.22',
			cameraType: 'mobotix',
			streamName: 'cam-200'
		};

		beforeEach(() => {
			mockAll.mockReturnValue([mockCamera]);
			mockCreateContainer.mockResolvedValue({ status: 'created', vmid: 200 });
			mockStartContainer.mockResolvedValue(undefined);
			// No template yet -> fresh-install path (createContainer)
			mockGetTemplateVmid.mockResolvedValue(null);
			mockWaitForContainerReady.mockResolvedValue(true);
			mockExecuteOnContainer.mockResolvedValue({
				stdout: '192.168.1.5 ',
				stderr: '',
				code: 0
			});
		});

		it('calls createContainer + startContainer + waitForContainerReady', async () => {
			const result = await createCameraContainer(1);

			expect(mockCreateContainer).toHaveBeenCalled();
			expect(mockStartContainer).toHaveBeenCalledWith(200);
			expect(mockWaitForContainerReady).toHaveBeenCalled();
			expect(result.vmid).toBe(200);
		});

		it('discovers container IP via hostname -I', async () => {
			const result = await createCameraContainer(1);

			const hostnameCall = mockExecuteOnContainer.mock.calls.find(
				(c: unknown[]) => typeof c[1] === 'number' || (typeof c[1] === 'string' && c[1].includes('hostname'))
			);
			expect(hostnameCall).toBeDefined();
			expect(result.containerIp).toBe('192.168.1.5');
		});

		it('updates camera status to container_created', async () => {
			await createCameraContainer(1);

			expect(mockSet).toHaveBeenCalledWith(
				expect.objectContaining({ status: 'container_created' })
			);
		});
	});

	describe('configureGo2rtc', () => {
		const mockCamera = {
			id: 1,
			vmid: 200,
			name: 'Einfahrt',
			ip: '192.0.2.22',
			username: 'admin',
			password: 'secret',
			streamName: 'cam-200',
			width: 1280,
			height: 720,
			fps: 20,
			bitrate: 2000,
			streamPath: '/stream0/mobotix.mjpeg',
			containerIp: '10.0.0.5',
			rtspAuthEnabled: true
		};

		beforeEach(() => {
			mockAll.mockReturnValue([mockCamera]);
			mockDecrypt.mockImplementation((value: string) => value);
			mockGetInstallCommands.mockReturnValue(['apt install ffmpeg', 'wget go2rtc', 'mkdir -p /etc/go2rtc']);
			mockGenerateGo2rtcConfig.mockReturnValue('streams:\n  cam: ...');
			mockGenerateSystemdUnit.mockReturnValue('[Service]\nExecStart=...');
			mockExecuteOnContainer.mockResolvedValue({ stdout: '', stderr: '', code: 0 });
			mockPushFileToContainer.mockResolvedValue(undefined);
		});

		it('runs install commands, pushes config + unit, restarts service', async () => {
			await configureGo2rtc(1);

			// Should connect SSH
			expect(mockConnectToProxmox).toHaveBeenCalled();
			// Should run install commands
			expect(mockExecuteOnContainer).toHaveBeenCalled();
			// Should push config files
			expect(mockPushFileToContainer).toHaveBeenCalled();
			// Should generate config
			expect(mockGenerateGo2rtcConfig).toHaveBeenCalled();
			expect(mockGenerateSystemdUnit).toHaveBeenCalled();
		});

		it('updates camera status to configured', async () => {
			await configureGo2rtc(1);

			expect(mockSet).toHaveBeenCalledWith(
				expect.objectContaining({ status: 'go2rtc_configured' })
			);
		});

		it('refreshOnly: rewrites config, restarts go2rtc only if running, keeps the status', async () => {
			await configureGo2rtc(1, true, true);

			const scripts = mockExecuteOnContainer.mock.calls.map((call) => call[2]);
			expect(scripts).toContain('systemctl daemon-reload && systemctl try-restart go2rtc');
			expect(scripts).not.toContain('systemctl daemon-reload && systemctl enable go2rtc && systemctl restart go2rtc');
			expect(mockPushFileToContainer.mock.calls.some((call) => call[3] === '/etc/go2rtc/go2rtc.yaml')).toBe(true);
			expect(mockSet).not.toHaveBeenCalled();
			expect(mockSshDispose).toHaveBeenCalledOnce();
		});

		it.each([
			['1234567\nOTHER=1', '192.0.2.22'],
			['12345678\n', '192.0.2.22'],
			['12345678', '192.0.2.22\nOTHER=1'],
			['12345678', 'example.invalid'],
			['12345678', '999.0.2.22']
		])('validates A1 environment values at the write site even with a mocked generator', async (accessCode, ip) => {
			mockAll.mockReturnValue([{ ...mockCamera, cameraType: 'bambu', model: 'A1', accessCode, ip }]);
			await expect(configureGo2rtc(1, true)).rejects.toThrow();
			expect(mockPushFileToContainer.mock.calls.some((call) => call[3] === '/etc/go2rtc/a1.env')).toBe(false);
			expect(mockSshDispose).toHaveBeenCalledOnce();
		});

		it('writes valid values to the private environment file', async () => {
			mockAll.mockReturnValue([{ ...mockCamera, cameraType: 'bambu', model: 'A1', accessCode: '12345678' }]);
			await configureGo2rtc(1, true);
			expect(mockPushFileToContainer).toHaveBeenCalledWith(mockSsh, 200,
				'A1_ACCESS_CODE=12345678\nA1_PRINTER_IP=192.0.2.22\n', '/etc/go2rtc/a1.env');
		});
	});

	describe('verifyStream', () => {
		const mockCamera = {
			id: 1,
			vmid: 200,
			containerIp: '10.0.0.5',
			streamName: 'cam-200'
		};

		it('calls checkStreamHealth and updates rtspUrl on success', async () => {
			mockAll.mockReturnValue([mockCamera]);
			mockCheckStreamHealth.mockResolvedValue({
				active: true,
				codec: 'h264',
				producers: 1,
				resolution: '1280x720'
			});

			const result = await verifyStream(1);

			// rtsp_auth_enabled false -> no credentials passed.
			expect(mockCheckStreamHealth).toHaveBeenCalledWith('10.0.0.5', 'cam-200', undefined);
			expect(result.success).toBe(true);
			expect(result.rtspUrl).toContain('rtsp://10.0.0.5:8554/cam-200');
		});

		it('passes the container RTSP credentials to the DESCRIBE probe', async () => {
			mockAll.mockReturnValue([{
				...mockCamera, cameraType: 'mobotix', rtspAuthEnabled: true,
				username: 'admin', password: 'enc:GEHEIM-ATTRAPPE-123'
			}]);
			mockDecrypt.mockImplementation((value: string) => value.replace(/^enc:/, ''));
			mockCheckStreamHealth.mockResolvedValue({
				active: true, codec: 'H264', audioCodec: null, producers: 1, resolution: null
			});

			const result = await verifyStream(1);

			expect(mockCheckStreamHealth).toHaveBeenCalledWith('10.0.0.5', 'cam-200',
				{ username: 'admin', password: 'GEHEIM-ATTRAPPE-123' });
			expect(JSON.stringify(result)).not.toContain('GEHEIM-ATTRAPPE-123');
		});

		it('returns success=false when stream not active', async () => {
			mockAll.mockReturnValue([mockCamera]);
			mockCheckStreamHealth.mockResolvedValue({
				active: false,
				codec: null,
				producers: 0,
				resolution: null
			});

			// verifyStream retries 6x with a 5 s pause; use fake timers instead of waiting 30 s
			vi.useFakeTimers();
			try {
				const pending = verifyStream(1);
				await vi.advanceTimersByTimeAsync(30_000);
				const result = await pending;
				expect(result.success).toBe(false);
				expect(mockCheckStreamHealth).toHaveBeenCalledTimes(6);
			} finally {
				vi.useRealTimers();
			}
		});
	});

	describe('getNextVmid', () => {
		it('returns vmid_start when no cameras exist', async () => {
			mockAll.mockReturnValue([]);
			const vmid = await getNextVmid();
			expect(vmid).toBeGreaterThanOrEqual(200);
		});
	});
});
