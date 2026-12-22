import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { restartContainer, proxmoxErrorText } from '$lib/server/services/proxmox';

export const POST: RequestHandler = async ({ params }) => {
	try {
		const vmid = parseInt(params.vmid);
		if (isNaN(vmid)) {
			return json({ error: 'Invalid VMID' }, { status: 400 });
		}
		await restartContainer(vmid);
		return json({ success: true, vmid, action: 'restarted' });
	} catch (err: unknown) {
		const message = await proxmoxErrorText(err);
		return json({ error: message }, { status: 500 });
	}
};
