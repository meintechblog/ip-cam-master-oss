import { db } from '$lib/server/db/client';
import { settings } from '$lib/server/db/schema';
import { encrypt, decrypt } from './crypto';
import { eq, like } from 'drizzle-orm';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { resolve as resolvePath, sep as pathSep } from 'node:path';
import { redactSecrets } from '$lib/server/redact';

const SENSITIVE_KEYS = ['proxmox_token_secret', 'unifi_password', 'udm_ssh_password', 'proxmox_ssh_password', 'credential_password'];

// In-memory cache for getSettings() — avoids DB query on every call (30s TTL)
let settingsCache: { data: Record<string, string>; prefix: string; expiresAt: number } | null = null;

function invalidateSettingsCache(): void {
	settingsCache = null;
}

function isSensitive(key: string): boolean {
	return SENSITIVE_KEYS.includes(key);
}

export async function getSetting(key: string): Promise<string | null> {
	const rows = db.select().from(settings).where(eq(settings.key, key)).all();
	if (rows.length === 0) return null;
	const row = rows[0];
	if (row.encrypted) {
		try {
			return decrypt(row.value);
		} catch {
			return null;
		}
	}
	return row.value;
}

export async function getSettings(prefix: string): Promise<Record<string, string>> {
	if (settingsCache && settingsCache.prefix === prefix && Date.now() < settingsCache.expiresAt) {
		return settingsCache.data;
	}

	const rows = db
		.select()
		.from(settings)
		.where(like(settings.key, `${prefix}%`))
		.all();

	const result: Record<string, string> = {};
	for (const row of rows) {
		if (row.encrypted) {
			try {
				result[row.key] = decrypt(row.value);
			} catch {
				result[row.key] = '';
			}
		} else {
			result[row.key] = row.value;
		}
	}
	settingsCache = { data: result, prefix, expiresAt: Date.now() + 30_000 };
	return result;
}

type SettingsWriter = Pick<typeof db, 'insert'>;

/** One settings row, encrypted when sensitive; synchronous so it can run in a transaction. */
function writeSettingRow(w: SettingsWriter, key: string, value: string): void {
	const sensitive = isSensitive(key);
	const storedValue = sensitive ? encrypt(value) : value;
	const updatedAt = new Date().toISOString();
	w.insert(settings)
		.values({ key, value: storedValue, encrypted: sensitive, updatedAt })
		.onConflictDoUpdate({ target: settings.key, set: { value: storedValue, encrypted: sensitive, updatedAt } })
		.run();
}

/**
 * v1.3 Phase 19 — drop the cached unifi-protect lib client on creds change
 * so the next fetchBootstrap() does not reuse a stale session token (RESEARCH Pitfall 5).
 * Dynamic import is intentional: legacy paths do not reference protect-bridge,
 * and a top-level static import would unnecessarily eager-load it on every settings read.
 */
async function afterWrite(keys: string[]): Promise<void> {
	invalidateSettingsCache();
	if (keys.some((k) => k.startsWith('unifi_'))) {
		const { resetProtectClient } = await import('./protect-bridge');
		resetProtectClient();
	}
}

export async function saveSetting(key: string, value: string): Promise<void> {
	invalidateSettingsCache();
	writeSettingRow(db, key, value);
	await afterWrite([key]);
}

/**
 * settings for a browser — every SENSITIVE_KEYS value is left out;
 * `secretsSet[key]` says whether a usable (decryptable, non-empty) value is stored.
 */
export async function getSettingsForClient(
	prefix: string
): Promise<{ values: Record<string, string>; secretsSet: Record<string, boolean> }> {
	const rows = db.select().from(settings).where(like(settings.key, `${prefix}%`)).all();
	const values: Record<string, string> = {};
	const secretsSet: Record<string, boolean> = {};
	for (const key of SENSITIVE_KEYS.filter((k) => k.startsWith(prefix))) secretsSet[key] = false;
	for (const row of rows) {
		if (isSensitive(row.key) || row.encrypted) {
			let usable = false;
			try {
				usable = (row.encrypted ? decrypt(row.value) : row.value).length > 0;
			} catch {
				usable = false;
			}
			secretsSet[row.key] = usable;
		} else {
			values[row.key] = row.value;
		}
	}
	return { values, secretsSet };
}

/** True when a usable value is stored for this (sensitive) key. */
export async function isSecretSet(key: string): Promise<boolean> {
	const v = await getSetting(key);
	return !!v;
}

/** Keys a browser may write through PUT /api/settings; never auth_*. */
export const CLIENT_WRITABLE_KEYS = [
	'proxmox_host',
	'proxmox_token_id',
	'proxmox_token_secret',
	'proxmox_storage',
	'proxmox_bridge',
	'unifi_host',
	'unifi_username',
	'unifi_password',
	'udm_ssh_password',
	'udm_ssh_key_path',
	'update.autoUpdate',
	'update.autoUpdateHour'
] as const;

/**
 * a stored secret belongs to the host it was
 * entered for. Changing the host without a new secret removes the old one, so
 * no client (also not in YOLO mode, also not with a stolen session) can point
 * a stored secret at another host.
 */
export const HOST_BOUND_SECRETS: Readonly<Record<string, readonly string[]>> = {
	proxmox_host: ['proxmox_token_secret', 'proxmox_ssh_password'],
	unifi_host: ['unifi_password', 'udm_ssh_password']
};

/**
 * "<host> SHA256:…" of the UDM's SSH host key, written by
 * udm-host-key.ts only. A browser can remove it (clearSecrets), never set it.
 */
export const UDM_HOST_KEY_SETTING = 'udm_ssh_host_key';

/**
 * same for the Proxmox host's SSH key (proxmox-host-key.ts).
 * Removing it (clearSecrets) is how an admin accepts a new key; the stored SSH
 * password goes with it.
 */
export const PROXMOX_HOST_KEY_SETTING = 'proxmox_ssh_host_key';

/** Pins a browser may remove; the stored secret that must be entered again with each. */
export const HOST_KEY_PINS: Readonly<Record<string, string>> = {
	[UDM_HOST_KEY_SETTING]: 'udm_ssh_password',
	[PROXMOX_HOST_KEY_SETTING]: 'proxmox_ssh_password'
};

/**
 * the UDM key pair lives only in the app's data directory
 * (as the database: data/ below the working directory, in the service
 * /opt/ip-cam-master/data/).
 */
export const UDM_KEY_DIR = resolvePath('data') + pathSep;

/** Decrypted value of every sensitive setting, for redaction only; unreadable rows are skipped, or stop it with `strict`. */
export function storedSecrets(strict = false): string[] {
	const out: string[] = [];
	for (const key of SENSITIVE_KEYS) {
		const row = db.select().from(settings).where(eq(settings.key, key)).get();
		if (!row?.value) continue;
		try {
			const v = row.encrypted ? decrypt(row.value) : row.value;
			if (v) out.push(v);
		} catch (e) {
			if (strict) throw e;
		}
	}
	return out;
}

/**
 * error of a Protect/UniFi step. The browser gets a
 * fixed text only; the detail goes to the server log with every spelling of
 * every stored secret (UniFi, UDM-SSH, Proxmox, credential) removed, as
 * cameraErrorText does for camera secrets. `extra`: secrets of this request
 * that are not stored (a typed password, a session cookie).
 */
export function settingsErrorText(err: unknown, step: string, extra: string[] = []): string {
	const text = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
	let detail: string;
	try {
		const user = db.select().from(settings).where(eq(settings.key, 'unifi_username')).get()?.value;
		detail = redactSecrets(text, [...storedSecrets(), ...extra], [user, 'root', 'admin'].filter((u): u is string => !!u));
	} catch {
		detail = '(Geheimnisse nicht lesbar, Meldung verworfen)';
	}
	// one line: a quoted answer must not start a log line of its own
	console.error(`[${step}] failed: ${detail.replace(/[\x00-\x1f\x7f]+/g, ' ')}`);
	return `${step} fehlgeschlagen – Details im Server-Log`;
}
export const UDM_KEY_DEFAULT = `${UDM_KEY_DIR}udm_key`;

export function isValidUdmKeyPath(value: unknown): value is string {
	if (typeof value !== 'string' || !value.startsWith(UDM_KEY_DIR)) return false;
	const name = value.slice(UDM_KEY_DIR.length);
	// a name of its own (udm…), so no other file of the data directory
	// (database, backups, install file) can be the target of ssh-keygen.
	return /^udm[A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]+)*$/.test(name) && name.length <= 100 && !/\.(pub|db|json)$/i.test(name);
}

/** Stored key path, the default when none is stored; throws for one outside UDM_KEY_DIR. */
export async function udmKeyPath(): Promise<string> {
	const stored = (await getSetting('udm_ssh_key_path')) || UDM_KEY_DEFAULT;
	if (!isValidUdmKeyPath(stored)) throw new Error('UDM key path outside the data directory');
	return stored;
}

export type ClientSaveResult = { ok: true; keys: string[]; cleared: string[] } | { ok: false; error: string };

/**
 * PUT body from a browser: only CLIENT_WRITABLE_KEYS with string values; a
 * sensitive key with an empty value keeps the stored secret; `clearSecrets`
 * (array of sensitive keys) removes them explicitly. Nothing is saved when
 * any part is invalid.
 */
export async function saveSettingsFromClient(body: unknown): Promise<ClientSaveResult> {
	if (!body || typeof body !== 'object' || Array.isArray(body)) return { ok: false, error: 'Ungültige Daten' };
	const { clearSecrets, ...data } = body as Record<string, unknown>;
	const allowed = new Set<string>(CLIENT_WRITABLE_KEYS);
	const toSave: Array<[string, string]> = [];
	for (const [key, value] of Object.entries(data)) {
		if (!allowed.has(key)) return { ok: false, error: `Unbekannte Einstellung: ${key.slice(0, 60)}` };
		if (typeof value !== 'string') return { ok: false, error: `Ungültiger Wert für ${key}` };
		if (isSensitive(key) && value === '') continue; // empty = unchanged
		if (key === 'udm_ssh_key_path' && !isValidUdmKeyPath(value)) {
			return { ok: false, error: `Schlüsselpfad nur direkt unter ${UDM_KEY_DIR}, Dateiname beginnt mit udm` };
		}
		toSave.push([key, value]);
	}
	const toClear: string[] = [];
	if (clearSecrets !== undefined) {
		if (!Array.isArray(clearSecrets)) return { ok: false, error: 'clearSecrets muss eine Liste sein' };
		for (const key of clearSecrets) {
			if (typeof key !== 'string' || (!Object.hasOwn(HOST_KEY_PINS, key) && (!allowed.has(key) || !isSensitive(key)))) {
				return { ok: false, error: 'clearSecrets: nur gespeicherte Geheimnisse' };
			}
			if (typeof data[key] === 'string' && data[key] !== '') return { ok: false, error: `${key}: neuer Wert und Löschen zugleich` };
			toClear.push(key);
		}
	}
	// a new host without a new secret drops the old secret.
	const cleared: string[] = [];
	for (const [hostKey, secrets] of Object.entries(HOST_BOUND_SECRETS)) {
		const next = toSave.find(([k]) => k === hostKey)?.[1];
		if (next === undefined || next.trim() === ((await getSetting(hostKey)) ?? '').trim()) continue;
		for (const secret of secrets) {
			if (toSave.some(([k]) => k === secret) || toClear.includes(secret)) continue;
			if (!(await isSecretSet(secret))) continue;
			toClear.push(secret);
			cleared.push(secret);
		}
	}
	// without the pinned host key the next login trusts whoever answers, so
	// what was stored for the old key goes with it.
	for (const [pin, bound] of Object.entries(HOST_KEY_PINS)) {
		if (!toClear.includes(pin)) continue;
		if (!toSave.some(([k]) => k === bound) && !toClear.includes(bound) && (await isSecretSet(bound))) {
			toClear.push(bound);
			cleared.push(bound);
		}
	}
	// All or nothing: one transaction for every row.
	db.transaction((tx) => {
		for (const [key, value] of toSave) writeSettingRow(tx, key, value);
		for (const key of toClear) writeSettingRow(tx, key, '');
	});
	const keys = [...toSave.map(([k]) => k), ...toClear];
	await afterWrite(keys);
	return { ok: true, keys, cleared };
}

/** Keys the installer may hand over in the one-shot file (install.sh). */
export const INSTALL_SETTINGS_KEYS = [
	'proxmox_host',
	'proxmox_token_id',
	'proxmox_token_secret',
	'proxmox_ssh_username',
	'proxmox_ssh_key_path'
] as const;

export const INSTALL_SETTINGS_FILE = 'data/install-settings.json';

/**
 * install.sh writes the Proxmox settings (token secret included)
 * as a root-only one-shot file over ssh. On start the app imports it in one transaction (sensitive
 * keys encrypted) and deletes the file in every case, also when it is invalid.
 * Log lines carry key names only.
 */
export async function importInstallSettings(file: string = INSTALL_SETTINGS_FILE): Promise<'none' | 'imported' | 'invalid'> {
	if (!existsSync(file)) return 'none';
	try {
		let data: unknown = null;
		try {
			data = JSON.parse(readFileSync(file, 'utf8'));
		} catch {
			data = null;
		}
		const allowed = new Set<string>(INSTALL_SETTINGS_KEYS);
		const entries = data && typeof data === 'object' && !Array.isArray(data) ? Object.entries(data as Record<string, unknown>) : null;
		if (!entries || entries.length === 0 || entries.some(([k, v]) => !allowed.has(k) || typeof v !== 'string')) {
			console.error('[settings] install settings file invalid, discarded');
			return 'invalid';
		}
		// a new host without its secrets drops the stored ones, as in saveSettingsFromClient.
		const cleared: string[] = [];
		for (const [hostKey, secrets] of Object.entries(HOST_BOUND_SECRETS)) {
			const next = entries.find(([k]) => k === hostKey)?.[1] as string | undefined;
			if (next === undefined || next.trim() === ((await getSetting(hostKey)) ?? '').trim()) continue;
			for (const secret of secrets) if (!entries.some(([k]) => k === secret) && (await isSecretSet(secret))) cleared.push(secret);
		}
		db.transaction((tx) => {
			for (const [k, v] of entries) writeSettingRow(tx, k, v as string);
			for (const k of cleared) writeSettingRow(tx, k, '');
		});
		await afterWrite([...entries.map(([k]) => k), ...cleared]);
		console.log(`[settings] install settings imported: ${entries.map(([k]) => k).join(', ')}`);
		if (cleared.length) console.log(`[settings] new host, stored secrets removed: ${cleared.join(', ')}`);
		return 'imported';
	} finally {
		rmSync(file, { force: true });
	}
}

export async function saveSettings(data: Record<string, string>): Promise<void> {
	invalidateSettingsCache();
	for (const [key, value] of Object.entries(data)) {
		await saveSetting(key, value);
	}
}
