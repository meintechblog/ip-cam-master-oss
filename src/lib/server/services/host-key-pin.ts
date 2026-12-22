import { createHash } from 'node:crypto';
import type { Config, NodeSSH } from 'node-ssh';
import { getSetting, saveSetting } from './settings';

/**
 * Trust on first use for an SSH host key (for the UDM, for
 * Proxmox). The first successful login stores the fingerprint together with the
 * host it belongs to; from then on another key under the same host is refused
 * before any password or key is offered. Another host starts anew.
 */
export interface HostKeyPin {
	/** Setting holding "<host> SHA256:…" (as `ssh-keygen -lf` prints it). */
	setting: string;
	/** Fixed-text error for a changed key. */
	changed: () => Error;
}

async function pinnedFor(pin: HostKeyPin, host: string): Promise<string | null> {
	const [pinnedHost, fingerprint = ''] = ((await getSetting(pin.setting)) ?? '').split(' ');
	return pinnedHost === host ? fingerprint : null;
}

/**
 * First logins per pin setting run one after another, from reading the pin to
 * storing it: a parallel first login would otherwise keep
 * the stale "nothing pinned" and send the password to whatever key it is shown
 * after the other one stored the real key. A failure releases the chain; logins
 * against an already stored pin never wait. The app runs as one process, so a
 * chain in memory covers every first login of the setting.
 */
const firstUse = new Map<string, Promise<void>>();

async function oneAtATime<T>(key: string, fn: () => Promise<T>): Promise<T> {
	const run = (firstUse.get(key) ?? Promise.resolve()).then(fn);
	const tail = run.then(
		() => undefined,
		() => undefined
	);
	firstUse.set(key, tail);
	try {
		return await run;
	} finally {
		if (firstUse.get(key) === tail) firstUse.delete(key);
	}
}

/** Connects `ssh`; on any error the session is closed and the error thrown. */
export async function connectPinnedHost(ssh: NodeSSH, config: Config & { host: string }, pin: HostKeyPin): Promise<void> {
	try {
		await connectPinned(ssh, config, pin);
	} catch (err) {
		ssh.dispose();
		throw err;
	}
}

async function connectPinned(ssh: NodeSSH, config: Config & { host: string }, pin: HostKeyPin): Promise<void> {
	const pinned = await pinnedFor(pin, config.host);
	if (pinned !== null) {
		await connectWith(ssh, config, pin, pinned);
		return;
	}
	const stored = await oneAtATime(pin.setting, async () => {
		// Read again after waiting: an earlier first login may have stored its key.
		const now = await pinnedFor(pin, config.host);
		if (now !== null) return now;
		const seen = await connectWith(ssh, config, pin, null);
		const after = await pinnedFor(pin, config.host);
		if (after !== null && after !== seen) throw pin.changed();
		if (after === null) await saveSetting(pin.setting, `${config.host} ${seen}`);
		return null;
	});
	// Stored meanwhile by an earlier first login: connect against it, no longer in the chain.
	if (stored !== null) await connectWith(ssh, config, pin, stored);
}

/** Connects accepting only `pinned` (any key when null); returns the key seen. */
async function connectWith(
	ssh: NodeSSH,
	config: Config & { host: string },
	pin: HostKeyPin,
	pinned: string | null
): Promise<string> {
	let seen = '';
	try {
		await ssh.connect({
			...config,
			hostVerifier: (key: Buffer) => {
				seen = `SHA256:${createHash('sha256').update(key).digest('base64').replace(/=+$/, '')}`;
				return pinned === null || seen === pinned;
			}
		});
	} catch (err) {
		if (pinned !== null && seen && seen !== pinned) throw pin.changed();
		throw err;
	}
	if (pinned === null && !seen) throw pin.changed();
	return seen;
}
