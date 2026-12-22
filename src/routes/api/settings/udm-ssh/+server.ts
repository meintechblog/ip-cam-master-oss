import { NodeSSH } from 'node-ssh';
import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { getSetting, getSettings, settingsErrorText, udmKeyPath, UDM_KEY_DIR } from '$lib/server/services/settings';
import { connectUdm, UdmHostKeyChanged } from '$lib/server/services/udm-host-key';
import { execFile } from 'node:child_process';
import { existsSync, readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { settingsHost } from '$lib/server/camera-http';
import { isSameOrigin } from '$lib/server/same-origin';

// same origin only, no-store, fixed error texts
// (an ssh error must never carry the stored root password or key material);
// the cause goes to the server log, redacted.
const NO_STORE = { 'Cache-Control': 'no-store', Pragma: 'no-cache' };
// shown with a button that removes the pinned key.
const HOST_KEY_CHANGED = 'Der UDM meldet sich mit einem anderen Host-Schlüssel als bisher';
const forbidden = () => json({ success: false, error: 'Nicht erlaubt' }, { status: 403, headers: NO_STORE });

async function generateKey(keyPath: string): Promise<void> {
	await new Promise<void>((resolve, reject) => {
		const child = execFile('ssh-keygen', ['-t', 'ed25519', '-f', keyPath, '-N', '', '-q'], { timeout: 10000 }, (err) => {
			if (err) reject(new Error('SSH key generation failed'));
			else resolve();
		});
		child.stdin?.on('error', () => {});
		child.stdin?.end('y\n');
	});
}

/**
 * the private key exists, only its .pub is gone. Rebuild the public
 * half from the private key (never generate over a key that may already be
 * installed on the UDM); the file is written back for the next call.
 */
async function rebuildPublicKey(keyPath: string): Promise<string> {
	const out = await new Promise<string>((resolve, reject) => {
		execFile('ssh-keygen', ['-y', '-f', keyPath], { timeout: 10000 }, (err, stdout) => {
			if (err || !String(stdout ?? '').trim()) reject(new Error('SSH public key rebuild failed'));
			else resolve(String(stdout));
		});
	});
	const pub = out.trim();
	writeFileSync(`${keyPath}.pub`, `${pub}\n`, { mode: 0o644 });
	return pub;
}

/** POST — generate SSH key pair and deploy to UDM via password-based SSH */
export const POST: RequestHandler = async ({ request, url }) => {
	if (!isSameOrigin(request, url)) return forbidden();
	try {
		// only a key path inside the data directory (never mkdir or
		// ssh-keygen over an arbitrary file).
		let keyPath: string;
		try {
			keyPath = await udmKeyPath();
		} catch {
			return json({ success: false, error: `Schlüsselpfad nur direkt unter ${UDM_KEY_DIR}` }, { status: 400, headers: NO_STORE });
		}

		// Ensure parent directory exists
		mkdirSync(dirname(keyPath), { recursive: true });

		// Reuse an existing pair: it may already be installed on the UDM, and a
		// failed login below must not cost the working key.
		let publicKey: string;
		if (existsSync(keyPath) && !existsSync(`${keyPath}.pub`)) {
			publicKey = await rebuildPublicKey(keyPath);
		} else {
			if (!existsSync(keyPath)) await generateKey(keyPath);
			publicKey = readFileSync(`${keyPath}.pub`, 'utf-8').trim();
		}

		// Try to deploy the key to the UDM using the saved root password
		const host = await getSetting('unifi_host');
		const password = await getSetting('udm_ssh_password');

		if (host && password) {
			const sshHost = settingsHost(host);
			const ssh = new NodeSSH();
			try {
				// UDM/UDM Pro requires keyboard-interactive auth (not plain password)
				await connectUdm(ssh, {
					host: sshHost,
					username: 'root',
					password,
					tryKeyboard: true,
					onKeyboardInteractive(_name: string, _instructions: string, _instructionsLang: string, _prompts: any[], finish: (responses: string[]) => void) {
						finish([password]);
					},
					readyTimeout: 10000
				});
				await ssh.execCommand(`mkdir -p ~/.ssh && chmod 700 ~/.ssh`);
				// Append public key if not already present
				const deployed = await ssh.execCommand(
					'IFS= read -r key; grep -qFx -- "$key" ~/.ssh/authorized_keys 2>/dev/null || printf "%s\\n" "$key" >> ~/.ssh/authorized_keys; chmod 600 ~/.ssh/authorized_keys',
					{ stdin: `${publicKey}\n` }
				);
				if (deployed.code !== 0) throw new Error('SSH key deployment failed');
				return json({ success: true, publicKey, deployed: true }, { headers: NO_STORE });
			} catch (err) {
				const hostKeyChanged = err instanceof UdmHostKeyChanged;
				if (!hostKeyChanged) settingsErrorText(err, 'UDM-SSH-Schlüssel hinterlegen');
				// Key was generated but couldn't be deployed — return key for manual install
				return json(
					{ success: true, publicKey, deployed: false, hostKeyChanged, deployError: hostKeyChanged ? HOST_KEY_CHANGED : 'Anmeldung am UDM per SSH fehlgeschlagen' },
					{ headers: NO_STORE }
				);
			} finally {
				ssh.dispose();
			}
		}

		return json(
			{ success: true, publicKey, deployed: false, deployError: 'UDM-Zugangsdaten nicht konfiguriert — Key muss manuell installiert werden.' },
			{ headers: NO_STORE }
		);
	} catch (err) {
		settingsErrorText(err, 'UDM-SSH-Schlüssel erzeugen');
		return json({ success: false, error: 'SSH-Key konnte nicht erzeugt werden' }, { status: 500, headers: NO_STORE });
	}
};

/** PUT — test SSH connection to UDM */
export const PUT: RequestHandler = async ({ request, url }) => {
	if (!isSameOrigin(request, url)) return forbidden();
	try {
		const settings = await getSettings('unifi_');
		const host = settings.unifi_host;
		if (!host) {
			return json({ success: false, error: 'UniFi Host nicht konfiguriert.' }, { status: 400, headers: NO_STORE });
		}

		const sshHost = settingsHost(host);
		// only a key path inside the data directory (never mkdir or
		// ssh-keygen over an arbitrary file).
		let keyPath: string;
		try {
			keyPath = await udmKeyPath();
		} catch {
			return json({ success: false, error: `Schlüsselpfad nur direkt unter ${UDM_KEY_DIR}` }, { status: 400, headers: NO_STORE });
		}

		if (!existsSync(keyPath)) {
			return json(
				{ success: false, error: 'SSH-Key nicht gefunden. Bitte zuerst generieren.' },
				{ status: 400, headers: NO_STORE }
			);
		}

		const ssh = new NodeSSH();
		try {
			await connectUdm(ssh, {
				host: sshHost,
				username: 'root',
				privateKeyPath: keyPath,
				readyTimeout: 10000
			});

			// Quick connectivity check
			const result = await ssh.execCommand('echo ok');
			if (result.stdout.trim() === 'ok') return json({ success: true }, { headers: NO_STORE });
			return json({ success: false, error: 'Unerwartete Antwort vom UDM.' }, { status: 500, headers: NO_STORE });
		} finally {
			ssh.dispose();
		}
	} catch (err) {
		const hostKeyChanged = err instanceof UdmHostKeyChanged;
		if (!hostKeyChanged) settingsErrorText(err, 'UDM-SSH-Test');
		return json(
			{ success: false, hostKeyChanged, error: hostKeyChanged ? HOST_KEY_CHANGED : 'SSH-Verbindung zum UDM fehlgeschlagen' },
			{ status: 500, headers: NO_STORE }
		);
	}
};
