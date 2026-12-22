import { describe, it, expect, vi, beforeEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const mockDelay = vi.hoisted(() => vi.fn());
vi.mock('node:timers/promises', () => ({ setTimeout: mockDelay }));

// Mock $env/dynamic/private
vi.mock('$env/dynamic/private', () => ({
	env: {
		DB_ENCRYPTION_KEY: 'a'.repeat(32)
	}
}));

// Mock the settings module
const mockGetSettings = vi.fn();
vi.mock('./settings', () => ({
	getSettings: (...args: unknown[]) => mockGetSettings(...args)
}));

// Mock the SSH layer (VAAPI passthrough is configured over SSH, not the API)
const mockSshExec = vi.fn();
const mockSshDispose = vi.fn();
vi.mock('./ssh', () => ({
	connectToProxmox: async () => ({ execCommand: mockSshExec, dispose: mockSshDispose })
}));

// Mock proxmox-api
const mockNodesGet = vi.fn();
const mockLxcGet = vi.fn();
const mockLxcPost = vi.fn();
const mockConfigPut = vi.fn();
const mockLxcDelete = vi.fn();
const mockStartPost = vi.fn();
const mockStopPost = vi.fn();
const mockRebootPost = vi.fn();
const mockStatusCurrentGet = vi.fn();
const mockProxmoxApi = vi.fn();

vi.mock('proxmox-api', () => ({
	default: (...args: unknown[]) => mockProxmoxApi(...args)
}));

// Mock db client with in-memory SQLite
const mockDbInsert = vi.fn();
const mockDbSelect = vi.fn();
const mockDbDelete = vi.fn();
const mockDbUpdate = vi.fn();

// We'll mock the db module to track calls
const mockValues = vi.fn();
const mockOnConflictDoUpdate = vi.fn();
const mockRun = vi.fn();
const mockWhere = vi.fn();
const mockAll = vi.fn();
const mockSet = vi.fn();

vi.mock('$lib/server/db/client', () => {
	const mockChain = {
		values: (...args: unknown[]) => {
			mockValues(...args);
			return {
				onConflictDoUpdate: (...args2: unknown[]) => {
					mockOnConflictDoUpdate(...args2);
					return { run: mockRun };
				},
				run: mockRun
			};
		}
	};

	const mockSelectChain = {
		from: () => ({
			where: (...args: unknown[]) => {
				mockWhere(...args);
				return { all: mockAll };
			},
			all: mockAll
		})
	};

	const mockUpdateChain = {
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

	const mockDeleteChain = {
		where: (...args: unknown[]) => {
			mockWhere(...args);
			return { run: mockRun };
		}
	};

	return {
		db: {
			insert: (...args: unknown[]) => {
				mockDbInsert(...args);
				return mockChain;
			},
			select: (...args: unknown[]) => {
				mockDbSelect(...args);
				return mockSelectChain;
			},
			delete: (...args: unknown[]) => {
				mockDbDelete(...args);
				return mockDeleteChain;
			},
			update: (...args: unknown[]) => {
				mockDbUpdate(...args);
				return mockUpdateChain;
			}
		}
	};
});

vi.mock('$lib/server/db/schema', () => ({
	containers: { vmid: 'vmid', hostname: 'hostname', status: 'status' },
	settings: {}
}));

import {
	createContainer,
	configureVaapi,
	startContainer,
	stopContainer,
	restartContainer,
	deleteContainer,
	listContainers,
	getContainerStatus,
	getProxmoxClient,
	validateProxmoxConnection,
	createTemplateFromContainer,
	cloneFromTemplate,
	resetNodeCache
} from './proxmox';

function setupMockProxmox() {
	const mockProxy = {
		nodes: {
			$get: mockNodesGet.mockResolvedValue([{ node: 'pve' }]),
			$: (name: string) => ({
				lxc: {
					$get: mockLxcGet,
					$post: mockLxcPost,
					$: (vmid: number) => ({
						config: {
							$put: mockConfigPut
						},
						status: {
							start: { $post: mockStartPost },
							stop: { $post: mockStopPost },
							reboot: { $post: mockRebootPost },
							current: { $get: mockStatusCurrentGet }
						},
						$delete: mockLxcDelete
					})
				}
			})
		}
	};

	mockProxmoxApi.mockReturnValue(mockProxy);

	mockGetSettings.mockResolvedValue({
		proxmox_host: '192.0.2.16',
		proxmox_token_id: 'root@pam!mytoken',
		proxmox_token_secret: 'some-uuid',
		proxmox_bridge: 'vmbr0'
	});

	return mockProxy;
}

describe('proxmox service', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		resetNodeCache();
		mockDelay.mockReset().mockResolvedValue(undefined);
		mockSshExec.mockResolvedValue({ stdout: '', stderr: '', code: 0 });
	});

	describe('getProxmoxClient', () => {
		it('brackets IPv6 hosts for both proxmox-api entry points', async () => {
			setupMockProxmox();
			mockGetSettings.mockResolvedValue({
				proxmox_host: '[2001:db8::1]:8006', proxmox_token_id: '`id`', proxmox_token_secret: 'a"$(touch /tmp/x)"'
			});
			mockLxcGet.mockResolvedValue([]);
			await getProxmoxClient();
			expect((await validateProxmoxConnection()).valid).toBe(true);
			expect(mockProxmoxApi).toHaveBeenCalledTimes(2);
			for (const [options] of mockProxmoxApi.mock.calls) expect(options.host).toBe('[2001:db8::1]');
		});

		it('returns a configured proxmox-api instance', async () => {
			setupMockProxmox();
			const client = await getProxmoxClient();
			expect(client).toBeDefined();
			expect(mockProxmoxApi).toHaveBeenCalledWith({
				host: '192.0.2.16',
				port: 8006,
				tokenID: 'root@pam!mytoken',
				tokenSecret: 'some-uuid'
			});
		});
	});

	describe('clone from template (a command ended by a signal has no exit code)', () => {
		const params = { templateVmid: 200, vmid: 2011, hostname: 'cam-11', memory: 1024, cores: 2 };
		const step = (argv: string[]) => (argv[1] === 'clone' ? 'clone' : argv[3]);

		it.each(['clone', '-memory', '-cores', '-onboot'])('%s without an exit code: an error, no container is recorded', async (killed) => {
			setupMockProxmox();
			mockSshExec.mockImplementation(async (_command, options) => {
				const hit = step(JSON.parse(options.stdin).argv) === killed;
				return { code: hit ? null : 0, signal: hit ? 'SIGKILL' : null, stdout: '', stderr: '' };
			});
			await expect(cloneFromTemplate(params)).rejects.toThrow(/failed/);
			expect(mockDbInsert).not.toHaveBeenCalled();
		});

		it('every command with exit code 0: the container is recorded', async () => {
			setupMockProxmox();
			const steps: string[] = [];
			mockSshExec.mockImplementation(async (_command, options) => {
				if (options?.stdin) steps.push(step(JSON.parse(options.stdin).argv));
				return { code: 0, stdout: '', stderr: '' };
			});
			expect(await cloneFromTemplate(params)).toEqual({ status: 'cloned', vmid: 2011 });
			expect(steps.slice(0, 4)).toEqual(['clone', '-memory', '-cores', '-onboot']);
			expect(mockDbInsert).toHaveBeenCalled();
		});
	});

	describe('template creation', () => {
		const configPaths = [
			'/etc/go2rtc/go2rtc.yaml', '/etc/go2rtc/a1.env',
			'/root/onvif-server/config.yaml', '/etc/nginx/nginx.conf'
		];
		const commands: string[][] = [];
		const commandNames = () => commands.map((argv) => argv[0] === 'sh' ? argv[3] : argv[1]);

		beforeEach(() => {
			const client = setupMockProxmox();
			Object.assign(client, { cluster: { nextid: { $get: vi.fn().mockResolvedValue(201) } } });
			commands.length = 0;
			mockSshExec.mockImplementation(async (_command, options) => {
				commands.push(JSON.parse(options.stdin).argv as string[]);
				return { code: 0, stdout: '', stderr: '' };
			});
		});

		function failCommand(name: string, failure: string) {
			mockSshExec.mockImplementation(async (_command, options) => {
				const argv = JSON.parse(options.stdin).argv as string[];
				commands.push(argv);
				if ((argv[0] === 'sh' ? argv[3] : argv[1]) === name) {
					if (failure === 'reject') throw new Error(`${name} failed`);
					return { code: 1, stderr: `${name} failed`, stdout: '' };
				}
				return { code: 0, stdout: '', stderr: '' };
			});
		}

		// Execute the actual remote shell text, replacing only its path arguments.
		// All temporary files stay in the workspace, including on assertion failure.
		function withRootfs(check: (rootfs: string, outside: string) => void) {
			const temp = mkdtempSync(join(process.cwd(), '.proxmox-template-test-'));
			try {
				const rootfs = join(temp, 'rootfs with spaces');
				const outside = join(temp, 'outside');
				mkdirSync(outside);
				for (const path of configPaths) mkdirSync(dirname(rootfs + path), { recursive: true });
				check(rootfs, outside);
			} finally {
				rmSync(temp, { recursive: true, force: true });
			}
		}

		function runShell(name: string, rootfs: string) {
			const argv = commands.find((argv) => argv[0] === 'sh' && argv[3] === name);
			expect(argv).toBeDefined();
			expect(argv!.slice(4)).toEqual(configPaths.map((path) => `/var/lib/lxc/201/rootfs${path}`));
			const result = spawnSync(argv![0], [
				...argv!.slice(1, 4), ...configPaths.map((path) => rootfs + path)
			], { encoding: 'utf8' });
			if (result.error) throw result.error;
			expect(result.signal).toBeNull();
			return result;
		}

		it('never executes commands or removes configuration in the source', async () => {
			expect(await createTemplateFromContainer(200)).toBe(201);
			expect(commands.some((argv) => argv[0] === 'pct' && argv[1] === 'exec')).toBe(false);
			expect(commands.filter((argv) => argv.includes('200'))).toEqual([
				['pct', 'stop', '200'],
				['pct', 'clone', '200', '201', '--hostname', 'ipcm-base', '--full'],
				['pct', 'start', '200']
			]);
			for (const argv of commands.filter((argv) => argv[0] === 'sh')) {
				expect(argv.slice(4)).toEqual(configPaths.map((path) => `/var/lib/lxc/201/rootfs${path}`));
				expect(argv[2]).not.toContain('/var/lib/lxc/');
			}
		});

		it('waits after stop and restarts the source before mounting, cleaning and verifying the clone', async () => {
			let release!: () => void;
			let entered!: () => void;
			const delayEntered = new Promise<void>((resolve) => { entered = resolve; });
			mockDelay.mockImplementation(() => new Promise<void>((resolve) => { release = resolve; entered(); }));
			const pending = createTemplateFromContainer(200);
			await delayEntered;
			try {
				expect(mockDelay).toHaveBeenCalledWith(2000);
				expect(commands).toEqual([['pct', 'stop', '200']]);
			} finally {
				release();
				await pending;
			}
			expect(await pending).toBe(201);
			expect(commandNames()).toEqual([
				'stop', 'clone', 'start', 'mount', 'template-cleanup', 'template-check', 'unmount', 'template'
			]);
			expect(commands[3]).toEqual(['pct', 'mount', '201']);
			expect(commands[4].slice(4)).toEqual(configPaths.map((path) => `/var/lib/lxc/201/rootfs${path}`));
			expect(commands[5].slice(4)).toEqual(commands[4].slice(4));
			expect(commands[6]).toEqual(['pct', 'unmount', '201']);
			expect(commands[7]).toEqual(['pct', 'template', '201']);
			expect(mockSshDispose).toHaveBeenCalledOnce();
		});

		it.each(['exit', 'reject'])('rejects a failed stop and attempts to restart the source (%s)', async (failure) => {
			failCommand('stop', failure);
			await expect(createTemplateFromContainer(200)).rejects.toThrow(/stop failed/);
			expect(commandNames()).toEqual(['stop', 'start']);
			expect(mockDelay).not.toHaveBeenCalled();
			expect(mockSshDispose).toHaveBeenCalledOnce();
		});

		it.each(['exit', 'reject'])('restarts the source after a clone failure without mounting or converting (%s)', async (failure) => {
			failCommand('clone', failure);
			if (failure === 'exit') {
				expect(await createTemplateFromContainer(200)).toBeNull();
			} else {
				await expect(createTemplateFromContainer(200)).rejects.toThrow(/clone failed/);
			}
			expect(commandNames()).toEqual(['stop', 'clone', 'start']);
			expect(commands[2]).toEqual(['pct', 'start', '200']);
			expect(mockSshDispose).toHaveBeenCalledOnce();
		});

		for (const stage of ['template-cleanup', 'template-check']) {
			it.each(['exit', 'reject'])(`unmounts after ${stage} failure with the source already restarted (%s)`, async (failure) => {
				failCommand(stage, failure);
				await expect(createTemplateFromContainer(200)).rejects.toThrow(
					stage === 'template-cleanup' ? /cleanup failed/ : /verification failed|template-check failed/
				);
				expect(commandNames()).toEqual([
					'stop', 'clone', 'start', 'mount', 'template-cleanup',
					...(stage === 'template-check' ? ['template-check'] : []), 'unmount', 'destroy'
				]);
				expect(commands[2]).toEqual(['pct', 'start', '200']);
				expect(commands.at(-2)).toEqual(['pct', 'unmount', '201']);
				expect(commands.at(-1)).toEqual(['pct', 'destroy', '201']);
				expect(mockSshDispose).toHaveBeenCalledOnce();
			});
		}

		it.each(['start', 'mount', 'unmount'])('rejects a failed %s without converting the clone', async (stage) => {
			failCommand(stage, 'exit');
			await expect(createTemplateFromContainer(200)).rejects.toThrow(new RegExp(`${stage} failed`));
			const expected = ['stop', 'clone', 'start', 'mount', 'template-cleanup', 'template-check', 'unmount'];
			expect(commandNames()).toEqual([
				...expected.slice(0, expected.indexOf(stage) + 1),
				...(stage === 'unmount' ? [] : ['destroy'])
			]);
			expect(mockSshDispose).toHaveBeenCalledOnce();
		});

		it('rejects failed template conversion', async () => {
			failCommand('template', 'exit');
			await expect(createTemplateFromContainer(200)).rejects.toThrow(/conversion failed/);
			expect(commandNames()).toEqual([
				'stop', 'clone', 'start', 'mount', 'template-cleanup', 'template-check', 'unmount', 'template', 'destroy'
			]);
			expect(mockSshDispose).toHaveBeenCalledOnce();
		});

		for (const stage of ['start', 'mount', 'template-cleanup', 'template-check', 'template', 'unmount']) {
			it.each(['exit', 'reject'])(`cleans up only the clone after ${stage} failure (%s)`, async (failure) => {
				failCommand(stage, failure);
				const error = await createTemplateFromContainer(200).catch((error: unknown) => error);
				expect(error).toBeInstanceOf(Error);
				const destroyed = commands.filter((argv) => argv[1] === 'destroy');
				expect(destroyed).toEqual(stage === 'unmount' ? [] : [['pct', 'destroy', '201']]);
				if (stage === 'unmount') expect((error as Error).message).toContain('201');
				if (['template-cleanup', 'template-check', 'template'].includes(stage)) {
					expect(commandNames().indexOf('destroy')).toBeGreaterThan(commandNames().indexOf('unmount'));
				}
				expect(commands.filter((argv) => argv.includes('200'))).toEqual([
					['pct', 'stop', '200'],
					['pct', 'clone', '200', '201', '--hostname', 'ipcm-base', '--full'],
					['pct', 'start', '200']
				]);
			});
		}

		it.each(['exit', 'reject'])('names the clone and preserves the original error when destroy fails (%s)', async (failure) => {
			const original = new Error('original cleanup error');
			mockSshExec.mockImplementation(async (_command, options) => {
				const argv = JSON.parse(options.stdin).argv as string[];
				commands.push(argv);
				if (argv[3] === 'template-cleanup') throw original;
				if (argv[1] === 'destroy') {
					if (failure === 'reject') throw new Error('destroy disconnected');
					return { code: 1, stderr: 'destroy failed', stdout: '' };
				}
				return { code: 0, stdout: '', stderr: '' };
			});
			const error = await createTemplateFromContainer(200).catch((error: unknown) => error) as Error;
			expect(error.cause).toBe(original);
			expect(error.message).toContain('201');
			expect(error.message).toContain('original cleanup error');
			expect(commandNames().slice(-2)).toEqual(['unmount', 'destroy']);
			expect(commands.filter((argv) => argv[1] === 'destroy')).toEqual([['pct', 'destroy', '201']]);
		});

		it.each(['exit', 'reject'])('preserves cleanup failure and names the clone if unmount also fails (%s)', async (failure) => {
			const original = new Error('original cleanup error');
			mockSshExec.mockImplementation(async (_command, options) => {
				const argv = JSON.parse(options.stdin).argv as string[];
				commands.push(argv);
				if (argv[3] === 'template-cleanup') throw original;
				if (argv[1] === 'unmount') {
					if (failure === 'reject') throw new Error('unmount disconnected');
					return { code: 1, stderr: 'unmount failed', stdout: '' };
				}
				return { code: 0, stdout: '', stderr: '' };
			});
			const error = await createTemplateFromContainer(200).catch((error: unknown) => error) as Error;
			expect(error.cause).toBe(original);
			expect(error.message).toContain('201');
			expect(error.message).toContain('original cleanup error');
			expect(error.message).toMatch(/unmount/);
			expect(commands.some((argv) => argv[1] === 'destroy')).toBe(false);
		});

		it('rejects a clone ID equal to the source before stopping or destroying anything', async () => {
			const client = setupMockProxmox();
			Object.assign(client, { cluster: { nextid: { $get: vi.fn().mockResolvedValue(200) } } });
			await expect(createTemplateFromContainer(200)).rejects.toThrow(/source/);
			expect(commands).toEqual([]);
		});

		it.each(['parent', 'ancestor'])('rejects a symlinked %s before deleting any files', async (kind) => {
			await createTemplateFromContainer(200);
			withRootfs((rootfs, outside) => {
				// Establish that realpath works here; an environment error must not
				// be mistaken for successful detection of the symlink below.
				expect(runShell('template-cleanup', rootfs).status).toBe(0);
				const safeFile = rootfs + configPaths[0];
				writeFileSync(safeFile, 'keep until all parents are validated');
				const outsideParent = kind === 'parent' ? outside : join(outside, 'onvif-server');
				mkdirSync(outsideParent, { recursive: true });
				const outsideFile = join(outsideParent, 'config.yaml');
				writeFileSync(outsideFile, 'outside configuration');
				const link = rootfs + (kind === 'parent' ? '/root/onvif-server' : '/root');
				rmSync(link, { recursive: true });
				symlinkSync(outside, link);

				expect(runShell('template-cleanup', rootfs).status).toBe(1);
				expect(readFileSync(outsideFile, 'utf8')).toBe('outside configuration');
				expect(readFileSync(safeFile, 'utf8')).toBe('keep until all parents are validated');
				expect(lstatSync(link).isSymbolicLink()).toBe(true);
			});
		});

		it('removes regular files and file symlinks, including dangling links, without changing their targets', async () => {
			await createTemplateFromContainer(200);
			withRootfs((rootfs, outside) => {
				const target = join(outside, 'target');
				writeFileSync(target, 'outside configuration');
				writeFileSync(rootfs + configPaths[0], 'camera configuration');
				symlinkSync(target, rootfs + configPaths[1]);
				symlinkSync(join(outside, 'missing'), rootfs + configPaths[2]);
				symlinkSync(outside, rootfs + configPaths[3]);

				expect(runShell('template-cleanup', rootfs).status).toBe(0);
				for (const path of configPaths) {
					expect(() => lstatSync(rootfs + path)).toThrow(/ENOENT/);
				}
				expect(readFileSync(target, 'utf8')).toBe('outside configuration');
				expect(lstatSync(outside).isDirectory()).toBe(true);
				expect(runShell('template-check', rootfs).status).toBe(0);
				expect(runShell('template-cleanup', rootfs).status).toBe(0);
			});
		});

		it.each(['file', 'symlink', 'dangling'])('verification rejects a remaining %s in the clone', async (kind) => {
			await createTemplateFromContainer(200);
			withRootfs((rootfs, outside) => {
				const path = rootfs + '/etc/go2rtc/a1.env';
				if (kind === 'file') {
					writeFileSync(path, 'camera configuration');
				} else {
					const target = join(outside, 'target');
					if (kind === 'symlink') writeFileSync(target, 'outside configuration');
					symlinkSync(target, path);
				}
				expect(runShell('template-check', rootfs).status).toBe(1);
			});
		});
	});

	describe('create', () => {
		it('creates a new container via Proxmox API and inserts DB record', async () => {
			setupMockProxmox();
			mockLxcGet.mockResolvedValue([]);
			mockLxcPost.mockResolvedValue('UPID:pve:123');
			mockConfigPut.mockResolvedValue(undefined);

			const result = await createContainer({
				vmid: 200,
				hostname: 'cam-front',
				ostemplate: 'local:vztmpl/debian-12-standard_12.7-1_amd64.tar.zst'
			});

			expect(result.status).toBe('created');
			expect(result.vmid).toBe(200);
			expect(mockLxcPost).toHaveBeenCalledWith(
				expect.objectContaining({ onboot: 1, start: false })
			);
			expect(mockDbInsert).toHaveBeenCalled();
			expect(mockOnConflictDoUpdate).toHaveBeenCalled();
			expect(mockSshDispose).toHaveBeenCalled();
		});
	});

	describe('vaapi', () => {
		it('configures VAAPI passthrough via cgroup2 allow + /dev/dri bind mount over SSH', async () => {
			setupMockProxmox();

			await configureVaapi('pve', 200);

			const payloads = mockSshExec.mock.calls.map((call) => JSON.parse(call[1].stdin));
			const write = payloads.find((payload) => payload.argv[0] === 'tee');
			expect(write.argv).toEqual(['tee', '-a', '/etc/pve/lxc/200.conf']);
			expect(write.stdin).toContain('lxc.cgroup2.devices.allow: c 226:* rwm');
			expect(write.stdin).toContain('lxc.mount.entry: /dev/dri dev/dri none bind,optional,create=dir');
			expect(payloads.map((payload) => payload.argv)).toContainEqual(['sed', '-i', '/^unprivileged:/d', '/etc/pve/lxc/200.conf']);
			expect(mockSshDispose).toHaveBeenCalled();
		});

		it('skips when /dev/dri passthrough is already configured', async () => {
			setupMockProxmox();
			mockSshExec.mockResolvedValue({
				stdout: 'lxc.mount.entry: /dev/dri dev/dri none bind,optional,create=dir',
				stderr: '',
				code: 0
			});

			await configureVaapi('pve', 200);

			expect(mockSshExec).toHaveBeenCalledTimes(1);
		});

		// a step that did not end with 0 must not pass as configured, and nothing runs after it
		it.each([
			['grep: file missing', 'grep', 0, { code: 2 }, ['grep']],
			['grep: killed', 'grep', 0, { code: null, signal: 'SIGKILL' }, ['grep']],
			['dev0 line not removed', 'sed', 0, { code: 4 }, ['grep', 'sed']],
			['unprivileged line not removed', 'sed', 1, { code: null, signal: 'SIGTERM' }, ['grep', 'sed', 'sed']],
			['config not written', 'tee', 0, { code: 1 }, ['grep', 'sed', 'sed', 'tee']]
		])('%s: throws and stops there', async (_name, program, nth, failure, ran) => {
			setupMockProxmox();
			const seen: string[] = [];
			mockSshExec.mockImplementation(async (_command, options) => {
				const prog = JSON.parse(options.stdin).argv[0];
				const before = seen.filter((s) => s === prog).length;
				seen.push(prog);
				if (prog === program && before === nth) return { stdout: '', stderr: 'kaputt', ...failure };
				return { stdout: '', stderr: '', code: prog === 'grep' ? 1 : 0 };
			});

			await expect(configureVaapi('pve', 200)).rejects.toThrow(/VAAPI/);

			expect(seen).toEqual(ran);
			expect(mockSshDispose).toHaveBeenCalled();
		});
	});

	describe('lifecycle', () => {
		it('starts a container', async () => {
			setupMockProxmox();
			mockStartPost.mockResolvedValue('UPID:pve:start');

			await startContainer(200);

			expect(mockStartPost).toHaveBeenCalled();
			expect(mockDbUpdate).toHaveBeenCalled();
		});

		it('stops a container', async () => {
			setupMockProxmox();
			mockStopPost.mockResolvedValue('UPID:pve:stop');

			await stopContainer(200);

			expect(mockStopPost).toHaveBeenCalled();
			expect(mockDbUpdate).toHaveBeenCalled();
		});

		it('restarts a container', async () => {
			setupMockProxmox();
			mockRebootPost.mockResolvedValue('UPID:pve:reboot');

			await restartContainer(200);

			expect(mockRebootPost).toHaveBeenCalled();
			expect(mockDbUpdate).toHaveBeenCalled();
		});
	});

	describe('delete', () => {
		it('stops and deletes a container, removes DB record', async () => {
			setupMockProxmox();
			// running before stop, stopped on the first poll (avoids the 15 s wait loop)
			mockStatusCurrentGet
				.mockResolvedValueOnce({ status: 'running' })
				.mockResolvedValue({ status: 'stopped' });
			mockStopPost.mockResolvedValue('UPID:pve:stop');
			mockLxcDelete.mockResolvedValue('UPID:pve:delete');

			await deleteContainer(200);

			expect(mockStopPost).toHaveBeenCalled();
			expect(mockLxcDelete).toHaveBeenCalled();
			expect(mockDbDelete).toHaveBeenCalled();
		});
	});

	describe('idempotent', () => {
		it('updates config instead of creating when VMID already exists', async () => {
			setupMockProxmox();
			mockLxcGet.mockResolvedValue([{ vmid: 200, name: 'cam-front' }]);
			mockConfigPut.mockResolvedValue(undefined);

			const result = await createContainer({
				vmid: 200,
				hostname: 'cam-front',
				ostemplate: 'local:vztmpl/debian-12-standard_12.7-1_amd64.tar.zst',
				memory: 1024
			});

			expect(result.status).toBe('updated');
			expect(result.vmid).toBe(200);
			expect(mockConfigPut).toHaveBeenCalledWith(
				expect.objectContaining({ onboot: 1, memory: 1024 })
			);
			expect(mockLxcPost).not.toHaveBeenCalled();
		});
	});

	describe('listContainers', () => {
		it('returns ContainerInfo array merged from API and DB', async () => {
			setupMockProxmox();
			mockLxcGet.mockResolvedValue([
				{ vmid: 200, name: 'cam-front', status: 'running', cpu: 0.05, maxmem: 536870912, mem: 134217728 }
			]);
			mockAll.mockReturnValue([
				{ vmid: 200, hostname: 'cam-front', cameraName: 'Front Door', cameraIp: '192.0.2.22', cameraType: 'mobotix', status: 'running' }
			]);

			const containers = await listContainers();

			expect(containers).toBeInstanceOf(Array);
			expect(containers.length).toBe(1);
			expect(containers[0].vmid).toBe(200);
			expect(containers[0].cameraName).toBe('Front Door');
			expect(containers[0].status).toBe('running');
		});
	});

	describe('getContainerStatus', () => {
		it('returns single container status', async () => {
			setupMockProxmox();
			mockStatusCurrentGet.mockResolvedValue({
				vmid: 200,
				name: 'cam-front',
				status: 'running',
				cpu: 0.05,
				maxmem: 536870912,
				mem: 134217728
			});
			mockAll.mockReturnValue([
				{ vmid: 200, hostname: 'cam-front', cameraName: 'Front Door', cameraIp: '192.0.2.22', cameraType: 'mobotix', status: 'running' }
			]);

			const status = await getContainerStatus(200);

			expect(status.vmid).toBe(200);
			expect(status.status).toBe('running');
		});
	});
});
