import { NodeSSH } from 'node-ssh';
import { getSettings } from './settings';
import { settingsHost } from '$lib/server/camera-http';
import { remoteFile, containerId } from '$lib/server/remote-process';
import { connectProxmoxPinned } from './proxmox-host-key';

/**
 * Connects to the Proxmox host via SSH using stored settings.
 * Caller is responsible for calling ssh.dispose() when done.
 */
export async function connectToProxmox(): Promise<NodeSSH> {
	const settings = await getSettings('proxmox_');
	let host = settings.proxmox_host;
	const username = settings.proxmox_ssh_username || 'root';
	const password = settings.proxmox_ssh_password;
	const privateKeyPath = settings.proxmox_ssh_key_path || '/root/.ssh/id_ed25519';

	if (!host) {
		throw new Error('Proxmox host not configured. Set proxmox_host in Settings.');
	}

	// Strip port if present (API uses host:8006, SSH uses port 22)
	host = settingsHost(host);

	const ssh = new NodeSSH();
	try {
		if (password) {
			await connectProxmoxPinned(ssh, { host, username, password });
		} else {
			await connectProxmoxPinned(ssh, { host, username, privateKeyPath });
		}
		const python = await ssh.execCommand('command -v python3');
		if (python.code !== 0 || !python.stdout.trim()) {
			throw new Error('Python 3 (python3) is required on the Proxmox host for container actions. Install python3 and reconnect.');
		}
		return ssh;
	} catch (error) {
		ssh.dispose();
		throw error;
	}
}

/**
 * Regex matching transient D-Bus / systemd failures that fresh LXC containers
 * occasionally throw when a systemctl command lands mid-boot. The container's
 * systemd-dbus socket resets under load (e.g. right after npm install spikes
 * CPU), the request gets torn down, and our command exits non-zero. The error
 * text is stable across systemd versions, so a surface regex is good enough.
 */
const TRANSIENT_DBUS_ERROR =
	/D-Bus connection terminated|Failed to wait for response: Connection reset by peer|Failed to connect to bus|Transport endpoint is not connected/i;

/**
 * Executes a command inside an LXC container via pct exec on the Proxmox host.
 *
 * When the stderr matches a transient D-Bus/systemd race, retry up to 2 times
 * with a 2s backoff before giving up. Keeps non-transient failures loud.
 */
export async function executeOnContainer(
	ssh: NodeSSH,
	vmid: number,
	command: string[]
): Promise<{ stdout: string; stderr: string; code: number }> {
	return runContainerProcess(ssh, vmid, command);
}

/**
 * Runs only fixed script texts, never interpolated values or concatenated data.
 * Variable arguments belong in executeOnContainer's argv array.
 */
export async function runStaticScript(
	ssh: NodeSSH,
	vmid: number,
	script: string
): Promise<{ stdout: string; stderr: string; code: number }> {
	return runContainerProcess(ssh, vmid, ['bash', '-s'], script);
}

function failureText(result: { code?: number | null; signal?: string | null }): string {
	if (typeof result.code === 'number') return `Command failed with exit code ${result.code}`;
	return result.signal ? `Command terminated by signal ${result.signal}` : 'Command ended with no exit code';
}

async function runContainerProcess(
	ssh: NodeSSH,
	vmid: number,
	command: string[],
	stdin = ''
): Promise<{ stdout: string; stderr: string; code: number }> {
	const id = containerId(vmid);
	const maxAttempts = 3;
	let lastError = '';

	for (let attempt = 1; attempt <= maxAttempts; attempt++) {
		const result = await remoteFile(ssh,
			['pct', 'exec', id, '--', ...command],
			stdin
		);
		// Only an explicit exit code 0 is success; a process killed by a signal
		// (e.g. OOM) has no code at all.
		if (result.code === 0) {
			return { stdout: result.stdout, stderr: result.stderr, code: 0 };
		}

		lastError = result.stderr || failureText(result);

		if (attempt < maxAttempts && TRANSIENT_DBUS_ERROR.test(lastError)) {
			await new Promise((r) => setTimeout(r, 2000));
			continue;
		}
		throw new Error(lastError);
	}

	throw new Error(lastError);
}

/**
 * Pushes file content to a path inside an LXC container via pct push.
 */
export async function pushFileToContainer(
	ssh: NodeSSH,
	vmid: number,
	content: string,
	remotePath: string
): Promise<void> {
	const id = containerId(vmid);
	if (!remotePath.startsWith('/') || remotePath.includes('\0')) throw new Error('Invalid remote path');
	// mkstemp uses mode 0600; content never appears in a shell script or argv.
	const result = await remoteFile(ssh, ['python3', '-I', '-c', `
import json,os,signal,subprocess,sys,tempfile
p=json.loads(sys.stdin.buffer.read().decode("utf-8"))
def abort(signum,frame):
    raise SystemExit(128+signum)
for sig in (signal.SIGHUP,signal.SIGINT,signal.SIGTERM):
    signal.signal(sig,abort)
path=None
fd=None
child=None
try:
    signals=(signal.SIGHUP,signal.SIGINT,signal.SIGTERM)
    signal.pthread_sigmask(signal.SIG_BLOCK,signals)
    try:
        fd,path=tempfile.mkstemp(prefix="ipcam-")
    finally:
        signal.pthread_sigmask(signal.SIG_UNBLOCK,signals)
    with os.fdopen(fd,"w",encoding="utf-8") as f:
        fd=None
        f.write(p["content"])
    child=subprocess.Popen(["pct","push",p["vmid"],path,p["path"],"--perms","0600"])
    if child.wait() != 0:
        raise RuntimeError("pct push failed")
finally:
    for sig in (signal.SIGHUP,signal.SIGINT,signal.SIGTERM):
        signal.signal(sig,signal.SIG_IGN)
    if fd is not None:
        os.close(fd)
    if path is not None:
        os.unlink(path)
    if child is not None and child.poll() is None:
        child.terminate()
        try:
            child.wait(timeout=2)
        except subprocess.TimeoutExpired:
            child.kill()
            child.wait()
`], JSON.stringify({ vmid: id, path: remotePath, content }));
	if (result.code !== 0) throw new Error(result.stderr || 'File transfer failed');
}

/**
 * Waits for a container to become ready by polling pct exec.
 */
export async function waitForContainerReady(
	ssh: NodeSSH,
	vmid: number,
	timeoutMs: number = 30000
): Promise<boolean> {
	const start = Date.now();
	const interval = 2000;

	while (Date.now() - start < timeoutMs) {
		// Every call is bounded by what is left of the overall deadline, so a
		// hanging pct exec is aborted there instead of blocking the loop.
		const remaining = Math.max(1, timeoutMs - (Date.now() - start));
		const attempt = new AbortController();
		const timer = setTimeout(() => attempt.abort(new Error('Container not ready within timeout')), remaining);
		try {
			const result = await remoteFile(ssh, ['pct', 'exec', containerId(vmid), '--', 'echo', 'ready'], '', {
				signal: attempt.signal
			});
			if (result.code === 0 && result.stdout && result.stdout.includes('ready')) {
				return true;
			}
		} catch {
			// Container not ready yet (or this attempt hit the deadline), continue polling
		} finally {
			clearTimeout(timer);
		}

		if (Date.now() - start + interval >= timeoutMs) break;
		await new Promise((resolve) => setTimeout(resolve, interval));
	}

	throw new Error('Container not ready within timeout');
}
