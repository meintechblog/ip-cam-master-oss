/**
 * Older installs have no ORIGIN in .env. install.sh adds it on an update, but
 * the in-app updater (button and auto-update) runs the update.sh of the version
 * it replaces, which does not know it: the new version would then start without
 * ORIGIN and refuse every request from the network (host-guard, fail closed).
 * So the app adds it itself on its first start, with the same rule
 * as install.sh: http://<first IPv4 of the box>.
 *
 * adapter-node reads ORIGIN while it loads, before any code of the app runs.
 * The process therefore ends once with an error code and systemd
 * (Restart=on-failure) starts it again with the new value.
 */

import { appendFileSync, chmodSync, readFileSync } from 'node:fs';
import { networkInterfaces } from 'node:os';

export type EnsureOriginResult =
	| 'present'
	| 'not_a_service'
	| 'no_env_file'
	| 'in_file'
	| 'open_end'
	| 'no_ipv4'
	| 'write_failed'
	| 'added';

type Interfaces = ReturnType<typeof networkInterfaces>;

/** First IPv4 that is neither loopback nor link-local. */
export function firstIpv4(interfaces: Interfaces): string | null {
	for (const list of Object.values(interfaces)) {
		for (const a of list ?? []) {
			if (a.family === 'IPv4' && !a.internal && !a.address.startsWith('169.254.')) return a.address;
		}
	}
	return null;
}

type EnvState = 'line' | 'key' | 'pre' | 'value' | 'esc' | 'sq' | 'dq' | 'dqesc' | 'comment' | 'cesc';

/**
 * Reads an EnvironmentFile= the way systemd does (env-file.c): a backslash at
 * the end of a line continues it, quoted values may span lines, and so may a
 * comment ending with a backslash. Returns the keys and whether the text ends
 * between two assignments, so that one more line stays a line of its own.
 */
export function readEnvFile(text: string): { keys: string[]; closed: boolean } {
	const keys: string[] = [];
	let state: EnvState = 'line';
	let key = '';
	for (const c of text) {
		switch (state) {
			case 'line':
				if (c === '#' || c === ';') state = 'comment';
				else if (!/\s/.test(c)) {
					key = c;
					state = 'key';
				}
				break;
			case 'key':
				if (c === '\n') state = 'line';
				else if (c === '=') {
					keys.push(key.trim());
					state = 'pre';
				} else key += c;
				break;
			case 'pre':
				if (c === '\n') state = 'line';
				else if (c === "'") state = 'sq';
				else if (c === '"') state = 'dq';
				else if (c === '\\') state = 'esc';
				else if (!/\s/.test(c)) state = 'value';
				break;
			case 'value':
				if (c === '\n') state = 'line';
				else if (c === '\\') state = 'esc';
				break;
			case 'esc':
				state = 'value';
				break;
			case 'sq':
				if (c === "'") state = 'pre';
				break;
			case 'dq':
				if (c === '"') state = 'pre';
				else if (c === '\\') state = 'dqesc';
				break;
			case 'dqesc':
				state = 'dq';
				break;
			case 'comment':
				if (c === '\n') state = 'line';
				else if (c === '\\') state = 'cesc';
				break;
			case 'cesc':
				state = 'comment';
				break;
		}
	}
	return { keys, closed: state === 'line' };
}

/**
 * 'added' means the file was changed and the process has to start again. Every
 * other result changes nothing, so a restart can follow only once.
 */
export function ensureOrigin(
	envFile: string,
	env: NodeJS.ProcessEnv = process.env,
	interfaces: Interfaces = networkInterfaces()
): EnsureOriginResult {
	// A value that is set but wrong stays as it is: someone put it there.
	if (env.ORIGIN) return 'present';
	// systemd sets INVOCATION_ID; nobody else would start the process again.
	if (env.NODE_ENV !== 'production' || !env.INVOCATION_ID) return 'not_a_service';
	let text: string;
	try {
		text = readFileSync(envFile, 'utf8');
	} catch {
		return 'no_env_file';
	}
	// In the file but not in the environment (empty, or a unit without
	// EnvironmentFile): another line would not help and the restarts never end.
	// A last line without line end would otherwise merge with the new one.
	const end = text === '' || text.endsWith('\n') ? '' : '\n';
	const file = readEnvFile(text + end);
	// Only what systemd reads as an assignment counts, not a line inside a
	// quoted value.
	if (file.keys.includes('ORIGIN')) return 'in_file';
	// The last value is still open (backslash at the line end, quote without its
	// end): systemd would read ORIGIN=… as part of it, of the database key say.
	if (!file.closed) return 'open_end';
	const ip = firstIpv4(interfaces);
	if (!ip) return 'no_ipv4';
	try {
		// Only append: the file holds the database key.
		appendFileSync(envFile, `${end}ORIGIN=http://${ip}\n`);
	} catch {
		return 'write_failed';
	}
	try {
		chmodSync(envFile, 0o600);
	} catch {
		// the value is written; the mode is not worth staying locked out for
	}
	return 'added';
}

const MESSAGES: Partial<Record<EnsureOriginResult, string>> = {
	no_env_file: '.env nicht lesbar',
	in_file: 'ORIGIN steht leer in .env oder die Einheit liest .env nicht',
	open_end: 'die letzte Zeile in .env endet offen (Backslash oder Anführungszeichen ohne Ende), nichts angehängt',
	no_ipv4: 'keine IPv4-Adresse gefunden',
	write_failed: '.env nicht schreibbar'
};

/** Called first thing at start. Ends the process when ORIGIN was added. */
export function ensureOriginOrRestart(
	envFile: string,
	run: () => EnsureOriginResult = () => ensureOrigin(envFile),
	exit: (code: number) => void = process.exit
): void {
	const result = run();
	if (result === 'added') {
		console.warn(
			'[origin] ORIGIN in .env ergänzt (erste IPv4-Adresse der Box), Neustart durch systemd. Andere Adressen oder Namen: ALLOWED_HOSTS in .env'
		);
		exit(1);
	} else if (MESSAGES[result]) {
		console.error(
			`[origin] ORIGIN fehlt, Zugriffe aus dem Netz werden abgelehnt: ${MESSAGES[result]}. Bitte ORIGIN=http://<Adresse> in .env setzen`
		);
	}
}
