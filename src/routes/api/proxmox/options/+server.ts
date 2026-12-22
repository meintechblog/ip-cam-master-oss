import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { getSettings } from '$lib/server/services/settings';
import { Agent, fetch } from 'undici';
import { hostUrl, settingsHost } from '$lib/server/camera-http';
import { redactSecrets } from '$lib/server/redact';

async function proxmoxJson(host: string, path: string, authorization: string): Promise<any> {
	const dispatcher = new Agent({ connect: { rejectUnauthorized: false } });
	try {
		const response = await fetch(hostUrl(host, path, 'https:', 8006), {
			headers: { Authorization: authorization }, redirect: 'manual',
			signal: AbortSignal.timeout(3000), dispatcher
		});
		return await response.json();
	} finally {
		await dispatcher.close();
	}
}

export const GET: RequestHandler = async () => {
	let settings: Record<string, string> | undefined;
	try {
		settings = await getSettings('proxmox_');
		const configuredHost = settings.proxmox_host;
		const tokenId = settings.proxmox_token_id;
		const tokenSecret = settings.proxmox_token_secret;

		if (!configuredHost || !tokenId || !tokenSecret) {
			return json({ bridges: [], storages: [], error: 'Proxmox nicht konfiguriert' });
		}

		const host = settingsHost(configuredHost);
		const authHeader = `PVEAPIToken=${tokenId}=${tokenSecret}`;

		// Get node name first
		const nodes = (await proxmoxJson(host, '/api2/json/nodes', authHeader)).data || [];
		const nodeName = nodes[0]?.node;
		if (!nodeName) return json({ bridges: [], storages: [], error: 'Kein Node gefunden' });

		// Get bridges and storage in parallel
		const nodePath = encodeURIComponent(nodeName);
		const [bridgeResult, storageResult] = await Promise.allSettled([
			proxmoxJson(host, `/api2/json/nodes/${nodePath}/network`, authHeader),
			proxmoxJson(host, `/api2/json/nodes/${nodePath}/storage`, authHeader)
		]);

		const bridges: { name: string; comment: string }[] = [];
		if (bridgeResult.status === 'fulfilled') {
			const data = bridgeResult.value.data || [];
			for (const d of data) {
				if (d.type === 'bridge') {
					bridges.push({ name: d.iface, comment: (d.comments || '').trim() });
				}
			}
		}

		const storages: { name: string; type: string; totalGB: number; availGB: number }[] = [];
		if (storageResult.status === 'fulfilled') {
			const data = storageResult.value.data || [];
			for (const s of data) {
				if (s.content?.includes('rootdir')) {
					storages.push({
						name: s.storage,
						type: s.type,
						totalGB: Math.round((s.total || 0) / 1024 / 1024 / 1024),
						availGB: Math.round((s.avail || 0) / 1024 / 1024 / 1024)
					});
				}
			}
		}

		return json({ bridges, storages });
	} catch (err) {
		// never the token secret in the answer.
		// settings unreadable → fixed text, as proxmoxErrorText does.
		if (!settings) return json({ bridges: [], storages: [], error: 'Proxmox-Fehler – Details im Server-Log' });
		const message = err instanceof Error ? err.message : 'Fehler';
		return json({ bridges: [], storages: [], error: redactSecrets(message, [settings.proxmox_token_secret], [settings.proxmox_token_id ?? '']) });
	}
};
