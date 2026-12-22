import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { db } from '$lib/server/db/client';
import { credentials } from '$lib/server/db/schema';
import { eq } from 'drizzle-orm';
import { decrypt } from '$lib/server/services/crypto';

/**
 * Return a single saved login WITHOUT its secret.
 *
 * Mobotix rows expose `{ username, hasSecret }`; Bambu rows expose
 * `{ serialNumber, hasSecret }`. The onboarding wizard keeps only the id and
 * sends `credentialId` to the routes that need the secret; they resolve it on
 * the server (`$lib/server/services/credential-ref`).
 */
export const GET: RequestHandler = async ({ params }) => {
	const id = parseInt(params.id);
	if (!Number.isFinite(id)) return json({ error: 'Ungültige ID' }, { status: 400 });

	const row = db.select().from(credentials).where(eq(credentials.id, id)).get();
	if (!row) return json({ error: 'Credential nicht gefunden' }, { status: 404 });

	const type = (row.type || 'mobotix') as 'mobotix' | 'bambu';
	// hasSecret = present AND decryptable (callers fall
	// back to a manual prompt otherwise). The value itself is discarded.
	const usable = (enc: string | null | undefined) => {
		if (!enc) return false;
		try { return decrypt(enc).length > 0; } catch { return false; }
	};
	if (type === 'bambu') {
		return json({
			id: row.id,
			name: row.name,
			type: 'bambu',
			serialNumber: row.serialNumber ?? '',
			hasSecret: usable(row.accessCode)
		});
	}
	return json({
		id: row.id,
		name: row.name,
		type: 'mobotix',
		username: row.username,
		hasSecret: usable(row.password)
	});
};
