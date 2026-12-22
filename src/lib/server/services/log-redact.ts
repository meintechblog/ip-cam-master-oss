/**
 * log lines for the browser (journal, Protect log).
 * In YOLO mode these routes answer without a login, so a line leaves the box
 * only without stored secrets, stream links and logins in links. A stored
 * secret that cannot be decrypted may still stand in an old line, so then no
 * line is shown at all; on the box itself `journalctl -u
 * ip-cam-master` still works.
 */
import { db } from '$lib/server/db/client';
import { cameras, credentials, settings } from '$lib/server/db/schema';
import { eq } from 'drizzle-orm';
import { secretRedactor } from '$lib/server/redact';
import { decrypt } from '$lib/server/services/crypto';
import { storedSecrets } from '$lib/server/services/settings';

/** Shown instead of a text when the stored secrets cannot be read. */
export const LOG_TEXT_DROPPED = '(Geheimnisse nicht lesbar, Meldung verworfen)';

/**
 * Decrypting is slow (a key derivation per value) and the live view calls this
 * for every line, so the redaction is kept until a stored row it depends on
 * changes; the rows themselves are read every time.
 */
let built: { rows: string; redact: (text: string) => string } | null = null;

/** Redaction with the secrets stored now; throws when the database or a secret cannot be read. */
export function logRedactor(): (text: string) => string {
	const logins = [cameras, credentials].flatMap((t) =>
		db.select({ username: t.username, password: t.password, accessCode: t.accessCode }).from(t).all()
	);
	const rows = JSON.stringify([logins, db.select().from(settings).all()]);
	if (built?.rows === rows) return built.redact;
	const setting = (key: string) => db.select().from(settings).where(eq(settings.key, key)).get()?.value;
	const users = new Set(['root', 'admin', 'bambu', 'bblp']);
	for (const u of [...logins.map((l) => l.username), setting('unifi_username'), setting('proxmox_token_id')]) if (u) users.add(u);
	const secrets = logins.flatMap((l) => [l.password, l.accessCode]).map((v) => (v ? decrypt(v) : ''));
	const redact = secretRedactor([...storedSecrets(true), ...secrets], [...users], true);
	built = { rows, redact };
	return redact;
}

/** One text, never unredacted: the fixed text when the secrets cannot be read. */
export function redactLogText(text: string): string {
	try {
		return logRedactor()(text);
	} catch {
		return LOG_TEXT_DROPPED;
	}
}
