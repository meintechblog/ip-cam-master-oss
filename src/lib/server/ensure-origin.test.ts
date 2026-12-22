import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import type { networkInterfaces } from 'node:os';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ensureOrigin, ensureOriginOrRestart, firstIpv4, readEnvFile } from './ensure-origin';
import { checkHost } from './host-guard';

type Net = ReturnType<typeof networkInterfaces>;
const v4 = (address: string, internal = false) => ({
	address,
	internal,
	family: 'IPv4' as const,
	netmask: '255.255.255.0',
	mac: '00:00:00:00:00:00',
	cidr: null
});
const v6 = (address: string) => ({
	address,
	internal: false,
	family: 'IPv6' as const,
	netmask: 'ffff::',
	mac: '00:00:00:00:00:00',
	cidr: null,
	scopeid: 0
});
const NET: Net = { lo: [v4('127.0.0.1', true)], ens18: [v6('fe80::1'), v4('192.0.2.10')] };
const NO_IPV4: Net = { lo: [v4('127.0.0.1', true)], ens18: [v6('fe80::1'), v4('169.254.3.4')] };
const SERVICE: NodeJS.ProcessEnv = { NODE_ENV: 'production', INVOCATION_ID: 'abc' };
const KEY = 'DB_ENCRYPTION_KEY=0011';

let dir: string;
let file: string;
beforeEach(() => {
	dir = mkdtempSync(path.join(tmpdir(), 'origin-'));
	file = path.join(dir, '.env');
});
afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
	vi.restoreAllMocks();
});

/** What systemd's EnvironmentFile= makes of the file. */
function parsed(): Record<string, string> {
	const lines = readFileSync(file, 'utf8')
		.split('\n')
		.filter((l) => l && !l.startsWith('#'));
	return Object.fromEntries(lines.map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
}

describe('ensureOrigin', () => {
	it('adds ORIGIN to the .env of an older install, the app then answers in the network', () => {
		writeFileSync(file, `# Auto-generated\n${KEY}\n`, { mode: 0o644 });
		expect(checkHost('192.0.2.10', '192.0.2.99', parsed())).toEqual({ ok: false, reason: 'no_origin' });
		expect(ensureOrigin(file, SERVICE, NET)).toBe('added');
		expect(readFileSync(file, 'utf8')).toBe(`# Auto-generated\n${KEY}\nORIGIN=http://192.0.2.10\n`);
		expect(statSync(file).mode & 0o777).toBe(0o600);
		expect(checkHost('192.0.2.10', '192.0.2.99', parsed())).toEqual({ ok: true });
	});

	it('keeps the database key intact when the last line has no line end', () => {
		writeFileSync(file, KEY);
		expect(ensureOrigin(file, SERVICE, NET)).toBe('added');
		expect(readFileSync(file, 'utf8')).toBe(`${KEY}\nORIGIN=http://192.0.2.10\n`);
	});

	it('changes nothing on the second start', () => {
		writeFileSync(file, `${KEY}\n`);
		ensureOrigin(file, SERVICE, NET);
		const once = readFileSync(file, 'utf8');
		expect(ensureOrigin(file, { ...SERVICE, ...parsed() }, NET)).toBe('present');
		// the value did not reach the process: no second line, no endless restarts
		expect(ensureOrigin(file, SERVICE, NET)).toBe('in_file');
		expect(readFileSync(file, 'utf8')).toBe(once);
	});

	it.each<[string, NodeJS.ProcessEnv, string, Net, string]>([
		['an ORIGIN already in the environment', { ...SERVICE, ORIGIN: 'http://ipcam.lan' }, `${KEY}\n`, NET, 'present'],
		['a wrong ORIGIN someone set', { ...SERVICE, ORIGIN: 'ipcam.lan' }, `${KEY}\nORIGIN=ipcam.lan\n`, NET, 'present'],
		['an empty ORIGIN line', { ...SERVICE, ORIGIN: '' }, `${KEY}\nORIGIN=\n`, NET, 'in_file'],
		['a start by hand', { NODE_ENV: 'production' }, `${KEY}\n`, NET, 'not_a_service'],
		['a development start', { INVOCATION_ID: 'abc' }, `${KEY}\n`, NET, 'not_a_service'],
		['a box without IPv4', SERVICE, `${KEY}\n`, NO_IPV4, 'no_ipv4']
	])('leaves the file alone with %s', (_name, env, text, net, result) => {
		writeFileSync(file, text);
		expect(ensureOrigin(file, env, net)).toBe(result);
		expect(readFileSync(file, 'utf8')).toBe(text);
	});

	// systemd would read the appended line as part of the last
	// value; the key would change and ORIGIN stay unset.
	it.each([
		['a backslash at the line end', `${KEY}\\\n`],
		['a backslash at the end without line end', `${KEY}\\`],
		['an open double quote', `${KEY}\nNAME="a b\n`],
		['an open single quote', `${KEY}\nNAME='a b\n`],
		['a comment ending with a backslash', `${KEY}\n# note \\\n`]
	])('appends nothing after %s', (_name, text) => {
		writeFileSync(file, text);
		expect(ensureOrigin(file, SERVICE, NET)).toBe('open_end');
		expect(readFileSync(file, 'utf8')).toBe(text);
	});

	it.each([
		['an escaped backslash at the end', `${KEY}\\\\\n`],
		['a quoted value over two lines', `NAME="a\nb"\n${KEY}\n`],
		['a continued line', `NAME=a\\\nb\n${KEY}\n`],
		['an ORIGIN line inside a quoted value', `${KEY}\nNAME="a\nORIGIN=x"\n`],
		['an ORIGIN in a comment', `${KEY}\n# ORIGIN=http://old\n`]
	])('still adds ORIGIN after %s', (_name, text) => {
		writeFileSync(file, text);
		expect(ensureOrigin(file, SERVICE, NET)).toBe('added');
		expect(readFileSync(file, 'utf8')).toBe(`${text}ORIGIN=http://192.0.2.10\n`);
	});

	it('finds ORIGIN the way systemd reads the file', () => {
		expect(readEnvFile(`${KEY}\n ORIGIN = http://a\n`).keys).toEqual(['DB_ENCRYPTION_KEY', 'ORIGIN']);
		// inside a quoted value or a comment it is no key
		expect(readEnvFile(`NAME="a\nORIGIN=x"\n# ORIGIN=y\n`)).toEqual({ keys: ['NAME'], closed: true });
		expect(readEnvFile(`${KEY}\\\nORIGIN=x\n`).keys).toEqual(['DB_ENCRYPTION_KEY']);
	});

	it('reports a missing file', () => {
		expect(ensureOrigin(file, SERVICE, NET)).toBe('no_env_file');
	});

	it.skipIf(process.getuid?.() === 0)('reports a read-only file', () => {
		writeFileSync(file, `${KEY}\n`);
		chmodSync(file, 0o400);
		expect(ensureOrigin(file, SERVICE, NET)).toBe('write_failed');
	});

	it('takes the first IPv4 that is neither loopback nor link-local', () => {
		expect(firstIpv4(NET)).toBe('192.0.2.10');
		expect(firstIpv4({})).toBeNull();
	});
});

describe('ensureOriginOrRestart', () => {
	it('ends the process with an error code only when the file was changed', () => {
		vi.spyOn(console, 'warn').mockImplementation(() => {});
		vi.spyOn(console, 'error').mockImplementation(() => {});
		for (const result of ['present', 'not_a_service', 'no_env_file', 'in_file', 'open_end', 'no_ipv4', 'write_failed'] as const) {
			const exit = vi.fn();
			ensureOriginOrRestart(file, () => result, exit);
			expect(exit, result).not.toHaveBeenCalled();
		}
		const exit = vi.fn();
		ensureOriginOrRestart(file, () => 'added', exit);
		// Restart=on-failure: code 0 would leave the app stopped
		expect(exit.mock.calls).toEqual([[1]]);
	});

	it('says why it could not help, and is silent when nothing is wrong', () => {
		const error = vi.spyOn(console, 'error').mockImplementation(() => {});
		ensureOriginOrRestart(file, () => 'present', vi.fn());
		ensureOriginOrRestart(file, () => 'not_a_service', vi.fn());
		expect(error).not.toHaveBeenCalled();
		ensureOriginOrRestart(file, () => 'no_ipv4', vi.fn());
		expect(error.mock.calls[0][0]).toContain('keine IPv4-Adresse');
	});
});

// The start order is tested on the real hooks.server.ts in src/build-safety.test.ts.
describe('unit', () => {
	it('reads .env from its working directory and restarts after an error code', () => {
		const unit = readFileSync(path.join(process.cwd(), 'ip-cam-master.service'), 'utf8');
		expect(unit).toContain('WorkingDirectory=/opt/ip-cam-master\n');
		expect(unit).toContain('EnvironmentFile=/opt/ip-cam-master/.env\n');
		expect(unit).toMatch(/^Restart=(on-failure|always)$/m);
	});
});
