import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { expect, it } from 'vitest';

const script = readFileSync(new URL('../../../../install.sh', import.meta.url), 'utf8');

/**
 * /api/settings needs a login, so the installer hands the Proxmox
 * settings to the app as a one-shot file over ssh stdin (never argv, never
 * HTTP); the app imports and deletes it on start (importInstallSettings).
 */
// quote characters must still give valid JSON (jq, not a heredoc).
const SECRET = `test-"sec\\ret'$x-r3`;

it('passes installer settings over ssh stdin into the one-shot file, without token arguments', () => {
	const start = script.indexOf('  # Hand the Proxmox settings to the app');
	const end = script.indexOf('  # Wait for the app to be ready', start);
	expect(start).toBeGreaterThanOrEqual(0);
	expect(end).toBeGreaterThan(start);

	// Execute only that section, with ssh/hostname/step replaced by local capture functions.
	const result = spawnSync('bash', ['-c', `
set -e
step() { :; }
hostname() { echo '192.0.2.11 fd00::1'; }
ssh() {
  printf '%s\\0' "$@" >&3
  cat >&4
}
${script.slice(start, end)}
`], {
		env: {
			...process.env, VM_IP: '192.0.2.10', INSTALLER_KEY: '/root/.ssh/k',
			TOKEN_ID: 'test@pve!installer', TOKEN_SECRET: SECRET
		},
		stdio: ['ignore', 'pipe', 'pipe', 'pipe', 'pipe']
	});

	expect(result.error).toBeUndefined();
	expect(result.status).toBe(0);
	const args = result.output[3]!.toString().split('\0').filter(Boolean);
	expect(args.join(' ')).not.toContain(SECRET);
	expect(args.join(' ')).not.toContain('test@pve!installer');
	expect(args).toContain('root@192.0.2.10');
	const remote = args[args.length - 1];
	expect(remote).toBe(
		'umask 077 && mkdir -p /opt/ip-cam-master/data && cat > /opt/ip-cam-master/data/install-settings.json && systemctl start ip-cam-master'
	);
	expect(JSON.parse(result.output[4]!.toString())).toEqual({
		proxmox_host: '192.0.2.11',
		proxmox_token_id: 'test@pve!installer',
		proxmox_token_secret: SECRET,
		proxmox_ssh_username: 'root',
		proxmox_ssh_key_path: '/root/.ssh/ip-cam-master'
	});
});

it('without an IPv4 every address lookup reaches its readable message despite pipefail', () => {
	const lookups = script.split('\n').filter((line) => line.includes('$(hostname -I | tr'));
	// install: host and VM; the update no longer looks one up (ensure-origin.ts does)
	expect(lookups).toHaveLength(2);
	for (const line of lookups) {
		const name = line.trim().split('=')[0];
		const result = spawnSync('bash', ['-c', `
set -euo pipefail
hostname() { echo 'fd00::1 fe80::2'; }
${line}
printf 'leer:%s' "\${${name}}"
`], { encoding: 'utf8' });
		expect(result.status, line).toBe(0);
		expect(result.stdout).toBe('leer:');
	}

	const start = script.indexOf('  HOST_IP=$(hostname -I | tr');
	const check = script.slice(start, script.indexOf('\n', script.indexOf('[ -n "$HOST_IP" ]')));
	const result = spawnSync('bash', ['-c', `
set -euo pipefail
hostname() { echo 'fd00::1'; }
error_exit() { echo "FEHLER: $1" >&2; exit 7; }
${check}
`], { encoding: 'utf8' });
	expect(result.status).toBe(7);
	expect(result.stderr).toContain('FEHLER: Keine IPv4-Adresse des Proxmox-Hosts gefunden.');
});

it('no installer path talks to /api/settings any more; readiness via the public /login page', () => {
	expect(script).not.toMatch(/curl[^\n]*\/api\/settings/);
	expect(script).toMatch(/curl -sf "http:\/\/\$\{VM_IP\}\/login"/);
});

// On update the app adds a missing ORIGIN itself (ensure-origin.ts);
// that and the update part are tested in ensure-origin.test.ts
// and install-update.test.ts.
it('writes ORIGIN for the same-origin checks on install', () => {
	expect(script).toMatch(/^ORIGIN=http:\/\/\$APP_IP$/m);
});
