/**
 * POST /api/update/ack-rollback
 *
 * Clears the rollback banner fields in state.json after the user
 * dismisses it from the Settings UI. Localhost-only (UPD-AUTO-12).
 *
 * Idempotent: clearing already-clear fields is a no-op.
 */

import { json } from '@sveltejs/kit';
import { writeUpdateState } from '$lib/server/services/update-state-store';
import type { RequestHandler } from './$types';
import { clientAddressOf, isLoopbackRequest } from '$lib/server/host-guard';

// Host header AND socket address must be loopback.

export const POST: RequestHandler = async (event) => {
	const { request } = event;
	if (!isLoopbackRequest(request, clientAddressOf(event))) {
		return json({ error: 'localhost_only' }, { status: 403 });
	}

	writeUpdateState({
		rollbackHappened: false,
		rollbackReason: null,
		rollbackStage: null,
		// Once the user acks, the previous run's terminal state isn't relevant
		// anymore — bring updateStatus back to idle so the next install starts
		// from a clean state.
		updateStatus: 'idle'
	});

	return json({ status: 'acked' });
};
