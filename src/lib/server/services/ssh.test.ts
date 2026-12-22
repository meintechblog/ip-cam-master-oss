import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';

const pythonAvailable = (spawnSync('python3', ['-I', '--version']).error as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT';

// Mock $env/dynamic/private
vi.mock('$env/dynamic/private', () => ({
	env: {
		DB_ENCRYPTION_KEY: 'a'.repeat(32)
	}
}));

// Mock node-ssh
const { mockConnect, mockExecCommand, mockDispose, mockPythonCheck } = vi.hoisted(() => ({
	mockConnect: vi.fn(),
	mockPythonCheck: vi.fn(),
	mockExecCommand: vi.fn(),
	mockDispose: vi.fn()
}));

vi.mock('node-ssh', () => ({
	NodeSSH: class {
		connect = mockConnect;
		execCommand(command: string, ...args: unknown[]) {
			return command === 'command -v python3' ? mockPythonCheck(command) : mockExecCommand(command, ...args);
		}
		dispose = mockDispose;
	}
}));

// Mock settings
const mockGetSettings = vi.fn();
const pins = new Map<string, string>();
vi.mock('./settings', () => ({
	PROXMOX_HOST_KEY_SETTING: 'proxmox_ssh_host_key',
	UDM_HOST_KEY_SETTING: 'udm_ssh_host_key',
	getSettings: (...args: unknown[]) => mockGetSettings(...args),
	getSetting: async (k: string) => pins.get(k) ?? null,
	saveSetting: async (k: string, v: string) => void pins.set(k, v)
}));

// Mock db
vi.mock('$lib/server/db/client', () => ({
	db: {}
}));
vi.mock('$lib/server/db/schema', () => ({
	settings: {},
	containers: {},
	cameras: {}
}));

import { connectToProxmox, executeOnContainer, runStaticScript, pushFileToContainer, waitForContainerReady } from './ssh';

let hostKeyOnWire = 'key-a';

describe('ssh service', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mockGetSettings.mockResolvedValue({
			proxmox_host: '192.0.2.16',
			proxmox_ssh_username: 'root',
			proxmox_ssh_password: 'testpass'
		});
		pins.clear();
		// Like ssh2: the host key is offered to hostVerifier during connect.
		mockConnect.mockImplementation(async (config: { hostVerifier?: (key: Buffer) => boolean }) => {
			if (config.hostVerifier && !config.hostVerifier(Buffer.from(hostKeyOnWire))) throw new Error('Handshake failed');
		});
		hostKeyOnWire = 'key-a';
		mockPythonCheck.mockReset().mockResolvedValue({ code: 0, stdout: '/usr/bin/python3', stderr: '' });
	});

	describe('connectToProxmox', () => {
		it('checks Python once per connection before container actions', async () => {
			mockExecCommand.mockResolvedValue({ code: 0, stdout: '', stderr: '' });
			const ssh = await connectToProxmox();
			await executeOnContainer(ssh, 200, ['true']);
			await executeOnContainer(ssh, 200, ['true']);
			expect(mockPythonCheck).toHaveBeenCalledExactlyOnceWith('command -v python3');
		});

		it('fails clearly and disposes the connection when Python is missing', async () => {
			mockPythonCheck.mockResolvedValue({ code: 1, stdout: '', stderr: '' });
			await expect(connectToProxmox()).rejects.toThrow('Python 3 (python3) is required on the Proxmox host');
			expect(mockExecCommand).not.toHaveBeenCalled();
			expect(mockDispose).toHaveBeenCalledOnce();
		});

		it('disposes the connection if the prerequisite check is interrupted', async () => {
			mockPythonCheck.mockRejectedValue(new Error('SSH disconnected'));
			await expect(connectToProxmox()).rejects.toThrow('SSH disconnected');
			expect(mockDispose).toHaveBeenCalledOnce();
		});

		it('connects via SSH with correct host/username/password from settings', async () => {
			const ssh = await connectToProxmox();

			expect(mockConnect).toHaveBeenCalledWith({
				host: '192.0.2.16',
				username: 'root',
				password: 'testpass',
				hostVerifier: expect.any(Function)
			});
			expect(ssh).toBeDefined();
		});

		// neither login variant may trust an unknown host key.
		it.each([
			['password', { proxmox_ssh_password: 'testpass' }],
			['key', { proxmox_ssh_key_path: '/root/.ssh/id_test' }]
		])('pins the host key on first use and refuses another one (%s login)', async (_kind, creds) => {
			mockGetSettings.mockResolvedValue({ proxmox_host: '192.0.2.16', ...creds });
			await connectToProxmox();
			expect(pins.get('proxmox_ssh_host_key')).toMatch(/^192\.0\.2\.16 SHA256:/);
			hostKeyOnWire = 'key-b';
			mockConnect.mockClear();
			mockDispose.mockClear();
			const err = await connectToProxmox().catch((e) => e);
			expect(err.name).toBe('ProxmoxHostKeyChanged');
			expect(err.message).toBe('Host-Schlüssel des Proxmox-Hosts stimmt nicht mit dem gespeicherten überein');
			expect(mockDispose).toHaveBeenCalled();
			expect(mockPythonCheck).toHaveBeenCalledTimes(1); // only the first, good connection got that far
		});

		it('defaults username to root when not set', async () => {
			mockGetSettings.mockResolvedValue({
				proxmox_host: '192.0.2.16',
				proxmox_ssh_password: 'testpass'
			});

			await connectToProxmox();

			expect(mockConnect).toHaveBeenCalledWith(
				expect.objectContaining({ username: 'root' })
			);
		});
	});

	describe('executeOnContainer', () => {
		it('sends correct pct exec command for given vmid', async () => {
			mockExecCommand.mockResolvedValue({
				stdout: 'hello',
				stderr: '',
				code: 0
			});

			const ssh = await connectToProxmox();
			const result = await executeOnContainer(ssh, 200, ['echo', 'hello']);

			expect(mockExecCommand).toHaveBeenCalledWith(
				expect.any(String),
			expect.objectContaining({ stdin: JSON.stringify({ argv: ['pct', 'exec', '200', '--', 'echo', 'hello'], stdin: '' }) })
			);
			expect(result.stdout).toBe('hello');
			expect(result.code).toBe(0);
		});

		// only an explicit exit code 0 is success.
		it.each([
			['no exit code', { code: null, signal: null }, /no exit code/],
			['killed by a signal', { code: null, signal: 'KILL' }, /signal KILL/],
			['code undefined', {}, /no exit code/]
		])('treats %s as failure', async (_n, extra, message) => {
			mockExecCommand.mockResolvedValue({ stdout: 'partial', stderr: '', ...extra });
			const ssh = await connectToProxmox();
			await expect(executeOnContainer(ssh, 200, ['true'])).rejects.toThrow(message);
			await expect(runStaticScript(ssh, 200, 'true')).rejects.toThrow(message);
		});

		it('throws on non-zero exit code', async () => {
			mockExecCommand.mockResolvedValue({
				stdout: '',
				stderr: 'command not found',
				code: 127
			});

			const ssh = await connectToProxmox();

			await expect(
				executeOnContainer(ssh, 200, ['invalidcmd'])
			).rejects.toThrow('command not found');
		});
	});

	describe.each(['argv', 'static script'] as const)('%s retry behavior', (kind) => {
		const run = async () => {
			const ssh = await connectToProxmox();
			return kind === 'argv'
				? executeOnContainer(ssh, 200, ['true'])
				: runStaticScript(ssh, 200, 'true && true');
		};
		afterEach(() => vi.useRealTimers());

		it('keeps script text in stdin and argv separate', async () => {
			mockExecCommand.mockResolvedValue({ code: 0, stdout: 'ok', stderr: '' });
			expect(await run()).toEqual({ code: 0, stdout: 'ok', stderr: '' });
			expect(JSON.parse(mockExecCommand.mock.calls[0][1].stdin)).toEqual({
				argv: ['pct', 'exec', '200', '--', ...(kind === 'argv' ? ['true'] : ['bash', '-s'])],
				stdin: kind === 'argv' ? '' : 'true && true'
			});
		});

		it('retries transient D-Bus failures twice with 2s backoff', async () => {
			vi.useFakeTimers();
			mockExecCommand
				.mockResolvedValueOnce({ code: 1, stderr: 'Failed to connect to bus' })
				.mockResolvedValueOnce({ code: 1, stderr: 'D-Bus connection terminated' })
				.mockResolvedValueOnce({ code: 0, stdout: 'ok', stderr: '' });
			const pending = run();
			await vi.advanceTimersByTimeAsync(0);
			expect(mockExecCommand).toHaveBeenCalledTimes(1);
			await vi.advanceTimersByTimeAsync(1999);
			expect(mockExecCommand).toHaveBeenCalledTimes(1);
			await vi.advanceTimersByTimeAsync(1);
			expect(mockExecCommand).toHaveBeenCalledTimes(2);
			await vi.advanceTimersByTimeAsync(2000);
			expect(await pending).toEqual({ code: 0, stdout: 'ok', stderr: '' });
			expect(mockExecCommand).toHaveBeenCalledTimes(3);
		});

		it.each(['Failed to connect to bus', 'permanent error'])('preserves the final error: %s', async (stderr) => {
			vi.useFakeTimers();
			mockExecCommand.mockResolvedValue({ code: 1, stderr });
			const assertion = expect(run()).rejects.toThrow(stderr);
			await vi.advanceTimersByTimeAsync(4000);
			await assertion;
			expect(mockExecCommand).toHaveBeenCalledTimes(stderr === 'permanent error' ? 1 : 3);
		});
	});

	describe('pushFileToContainer', () => {
		it.skipIf(!pythonAvailable).each(['locale', 'ascii', 'SIGHUP', 'SIGINT', 'SIGTERM'])(
			'uses UTF-8 and cleans up signals during mkstemp: %s', async (mode) => {
				mockExecCommand.mockResolvedValue({ code: 0, stdout: '', stderr: '' });
				await pushFileToContainer(await connectToProxmox(), 200, 'äöü €\n', '/unused');
				const payload = JSON.parse(mockExecCommand.mock.calls[0][1].stdin);
				const driver = `
import io,json,os,pathlib,subprocess,sys,tempfile
p=json.loads(sys.stdin.buffer.read().decode("utf-8"))
with tempfile.TemporaryDirectory(dir=os.getcwd()) as root:
    root=pathlib.Path(root)
    pct=root/"pct"
    pct.write_text("#!"+sys.executable+"\\n"+"""
import os,pathlib,shutil,stat,sys
assert sys.argv[1:3]==["push","200"]
assert sys.argv[5:]==["--perms","0600"]
assert stat.S_IMODE(os.stat(sys.argv[3]).st_mode)==0o600
shutil.copyfile(sys.argv[3],sys.argv[4])
""",encoding="utf-8")
    pct.chmod(0o700)
    data=json.loads(p["stdin"])
    data["path"]=str(root/"destination")
    prefix=""
    if p["mode"]=="ascii":
        prefix='import io,sys\\nsys.stdin=io.TextIOWrapper(sys.stdin.buffer,encoding="ascii")\\n'
    if p["mode"].startswith("SIG"):
        # Deliver a real signal after creation, before mkstemp returns its path.
        prefix='import os,signal,tempfile\\noriginal=tempfile.mkstemp\\ndef interrupted(*args,**kwargs):\\n    result=original(*args,**kwargs)\\n    os.kill(os.getpid(),getattr(signal,'+repr(p["mode"])+'))\\n    return result\\ntempfile.mkstemp=interrupted\\n'
    env=dict(os.environ,LANG="C",LC_ALL="C",PYTHONIOENCODING="",PATH=str(root)+os.pathsep+os.environ.get("PATH",""),TMPDIR=str(root))
    result=subprocess.run([sys.executable,"-I","-X","utf8=0","-c",prefix+p["script"]],input=json.dumps(data,ensure_ascii=False).encode("utf-8"),capture_output=True,env=env,timeout=5)
    destination=root/"destination"
    print(json.dumps({"code":result.returncode,"stderr":result.stderr.decode("utf-8"),"bytes":list(destination.read_bytes()) if destination.exists() else None,"leftovers":[f.name for f in root.glob("ipcam-*")]}))
`;
				const result = spawnSync('python3', ['-I', '-c', driver], {
					input: JSON.stringify({ script: payload.argv[3], stdin: payload.stdin, mode }),
					env: { ...process.env, LANG: 'C', LC_ALL: 'C', PYTHONIOENCODING: '' },
					encoding: 'utf8', timeout: 8000
				});
				expect(result.error).toBeUndefined();
				expect(result.status, result.stderr).toBe(0);
				const output = JSON.parse(result.stdout);
				expect(output.leftovers).toEqual([]);
				if (mode.startsWith('SIG')) {
					const signalCodes: Record<string, number> = { SIGHUP: 129, SIGINT: 130, SIGTERM: 143 };
					expect(output.code).toBe(signalCodes[mode]);
					expect(output.bytes).toBeNull();
				} else {
					expect(output.code, output.stderr).toBe(0);
					expect(output.bytes).toEqual([...Buffer.from('äöü €\n', 'utf8')]);
				}
			}
		);

		it.skipIf(!pythonAvailable).each(['success', 'failure', 'SIGHUP', 'SIGINT', 'SIGTERM'])('cleans private random temporary files on %s using the real Python scripts', async (mode) => {
			mockExecCommand.mockResolvedValue({ code: 0, stdout: '', stderr: '' });
			const ssh = await connectToProxmox();
			const content = 'a"$(touch /tmp/x)"`id`';
			await pushFileToContainer(ssh, 200, content, '/etc/go2rtc/go2rtc.yaml');
			const [command, options] = mockExecCommand.mock.calls[0];
			const runner = /^python3 -I -c '([^']+)'$/.exec(command)![1];
			const driver = `
import json,os,pathlib,subprocess,sys,tempfile
p=json.load(sys.stdin)
with tempfile.TemporaryDirectory(dir=os.getcwd()) as root:
    root=pathlib.Path(root)
    pct=root/"pct"
    pct.write_text("#!"+sys.executable+"\\n"+"""
import json,os,pathlib,signal,stat,sys,time
source=pathlib.Path(sys.argv[3])
pathlib.Path(os.environ["REPORT"]).write_text(json.dumps({"name":source.name,"content":source.read_text(),"mode":stat.S_IMODE(source.stat().st_mode)}))
mode=os.environ["MODE"]
if mode.startswith("SIG"):
    os.kill(os.getppid(),getattr(signal,mode))
    time.sleep(3)
sys.exit(1 if mode=="failure" else 0)
""")
    pct.chmod(0o700)
    env=dict(os.environ,PATH=str(root)+os.pathsep+os.environ.get("PATH",""),TMPDIR=str(root),REPORT=str(root/"report"),MODE=p["mode"])
    result=subprocess.run([sys.executable,"-I","-c",p["runner"]],input=p["payload"],text=True,capture_output=True,env=env,timeout=5)
    print(json.dumps({"code":result.returncode,"report":json.loads((root/"report").read_text()),"leftovers":[f.name for f in root.glob("ipcam-*")]}))
`;
			const result = spawnSync('python3', ['-I', '-c', driver], {
				input: JSON.stringify({ runner, payload: options.stdin, mode }), encoding: 'utf8', timeout: 8000
			});
			expect(result.status, result.stderr).toBe(0);
			const output = JSON.parse(result.stdout);
			expect(output.code === 0).toBe(mode === 'success');
			expect(output.report).toMatchObject({ content, mode: 0o600 });
			expect(output.report.name).toMatch(/^ipcam-.+/);
			expect(output.leftovers).toEqual([]);
		});

		it('writes temp file, pushes via pct push, and cleans up', async () => {
			mockExecCommand.mockResolvedValue({ stdout: '', stderr: '', code: 0 });

			const ssh = await connectToProxmox();
			await pushFileToContainer(ssh, 200, 'file content', '/etc/go2rtc/go2rtc.yaml');

			const [command, options] = mockExecCommand.mock.calls[0];
			expect(command).not.toContain('file content');
			const payload = JSON.parse(options.stdin);
			expect(payload.argv[0]).toBe('python3');
			expect(payload.argv[3]).toContain('mkstemp');
			expect(payload.argv[3]).toContain('os.unlink');
			expect(payload.argv[3]).toContain('signal.SIGHUP,signal.SIGINT,signal.SIGTERM');
			expect(payload.argv[3]).toContain('child.terminate()');
			expect(JSON.parse(payload.stdin)).toEqual({ vmid: '200', path: '/etc/go2rtc/go2rtc.yaml', content: 'file content' });
		});
	});

	it('keeps shell-looking file contents and paths out of SSH command text', async () => {
		mockExecCommand.mockResolvedValue({ stdout: '', stderr: '', code: 0 });
		const ssh = await connectToProxmox();
		const content = 'a"$(touch /tmp/x)"`id`\nIPCAMEOF\n';
		await pushFileToContainer(ssh, 200, content, '/example.invalid/`id`');
		const [command, options] = mockExecCommand.mock.calls[0];
		expect(command).not.toContain(content);
		expect(JSON.parse(JSON.parse(options.stdin).stdin).content).toBe(content);
	});

	describe('waitForContainerReady', () => {
		it('resolves when container responds with ready', async () => {
			mockExecCommand.mockResolvedValue({
				stdout: 'ready',
				stderr: '',
				code: 0
			});

			const ssh = await connectToProxmox();
			const result = await waitForContainerReady(ssh, 200);

			expect(result).toBe(true);
		});

		it('throws after timeout when container never becomes ready', async () => {
			mockExecCommand.mockRejectedValue(new Error('container not running'));

			const ssh = await connectToProxmox();

			await expect(
				waitForContainerReady(ssh, 200, 3000)
			).rejects.toThrow('Container not ready within timeout');
		}, 10000);

		// a hanging pct exec must not outlive the overall deadline.
		it('enforces the overall timeout when pct exec hangs and aborts the remote process', async () => {
			vi.useFakeTimers();
			const channel = { signal: vi.fn(), close: vi.fn() };
			mockExecCommand.mockImplementation((_c: string, o: { onChannel?: (c: unknown) => void }) => {
				o.onChannel?.(channel);
				return new Promise(() => {});
			});
			const ssh = await connectToProxmox();
			const assertion = expect(waitForContainerReady(ssh, 200, 5000)).rejects.toThrow('Container not ready within timeout');
			await vi.advanceTimersByTimeAsync(5001);
			await assertion;
			expect(channel.signal).toHaveBeenCalledWith('TERM');
			expect(channel.close).toHaveBeenCalled();
			vi.useRealTimers();
		});

		it('does not report ready when the command ended without exit code 0', async () => {
			vi.useFakeTimers();
			mockExecCommand.mockResolvedValue({ stdout: 'ready', stderr: '', code: null, signal: 'KILL' });
			const ssh = await connectToProxmox();
			const assertion = expect(waitForContainerReady(ssh, 200, 3000)).rejects.toThrow('Container not ready within timeout');
			await vi.advanceTimersByTimeAsync(4000);
			await assertion;
			vi.useRealTimers();
		});
	});
});
