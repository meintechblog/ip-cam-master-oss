import type { NodeSSH } from 'node-ssh';

// The connection checks for Python 3. The SSH command is constant; variable data travels
// over stdin and subprocess receives an argv array with shell disabled.
const RUNNER = `python3 -I -c 'import json,signal,subprocess,sys
p=json.loads(sys.stdin.buffer.read().decode("utf-8"))
child=None
def abort(signum,frame):
    for sig in (signal.SIGHUP,signal.SIGINT,signal.SIGTERM):
        signal.signal(sig,signal.SIG_IGN)
    if child is not None and child.poll() is None:
        child.send_signal(signum)
        try:
            child.wait(timeout=3)
        except subprocess.TimeoutExpired:
            child.kill()
            child.wait()
    raise SystemExit(128+signum)
for sig in (signal.SIGHUP,signal.SIGINT,signal.SIGTERM):
    signal.signal(sig,abort)
child=subprocess.Popen(p["argv"],stdin=subprocess.PIPE,stdout=sys.stdout.buffer,stderr=sys.stderr.buffer,shell=False)
child.communicate(p["stdin"].encode("utf-8"))
sys.exit(child.returncode)'`;

/** The part of the channel used to stop a remote process. */
interface StoppableChannel {
	signal(name: string): unknown;
	close(): unknown;
}

/**
 * Runs argv on the host. `signal` bounds the call: on abort the remote runner is
 * sent TERM (it forwards it to the child), the channel is closed and the promise
 * rejects with the signal's reason, so a hanging process cannot outlive a deadline.
 * The result's `code` is null when the process was killed by a signal; callers
 * must treat only an explicit 0 as success.
 */
export async function remoteFile(ssh: NodeSSH, argv: string[], stdin = '', options: { signal?: AbortSignal } = {}) {
	if (!argv.length || argv.some((arg) => typeof arg !== 'string' || arg.includes('\0'))) {
		throw new Error('Invalid process arguments');
	}
	const { signal } = options;
	signal?.throwIfAborted();
	let channel: StoppableChannel | undefined;
	const stop = () => {
		try {
			channel?.signal('TERM');
			channel?.close();
		} catch {
			/* channel already gone */
		}
	};
	const run = ssh.execCommand(RUNNER, {
		stdin: JSON.stringify({ argv, stdin }),
		...(signal && {
			onChannel: (c: StoppableChannel) => {
				channel = c;
				if (signal.aborted) stop();
			}
		})
	});
	if (!signal) return run;
	return new Promise<Awaited<typeof run>>((resolve, reject) => {
		const onAbort = () => {
			stop();
			reject(signal.reason ?? new Error('Aborted'));
		};
		signal.addEventListener('abort', onAbort, { once: true });
		run.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
	});
}

export function containerId(vmid: number): string {
	if (!Number.isSafeInteger(vmid) || vmid < 1) throw new Error('Invalid container ID');
	return String(vmid);
}
