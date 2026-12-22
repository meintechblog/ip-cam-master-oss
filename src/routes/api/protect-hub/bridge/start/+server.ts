// v1.3 Phase 20 — POST /api/protect-hub/bridge/start.
import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { startBridge } from '$lib/server/orchestration/protect-hub/bridge-lifecycle';
import { settingsErrorText } from '$lib/server/services/settings';

export const POST: RequestHandler = async () => {
	try {
		const result = await startBridge();
		if (!result.ok) {
			return json({ ok: false, error: result.error }, { status: 500 });
		}
		return json({ ok: true });
	} catch (err) {
		const message = settingsErrorText(err, 'Bridge-Start');
		return json({ ok: false, error: message }, { status: 500 });
	}
};
