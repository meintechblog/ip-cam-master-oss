import type { Config, NodeSSH } from 'node-ssh';
import { connectPinnedHost } from './host-key-pin';
import { PROXMOX_HOST_KEY_SETTING } from './settings';

/**
 * SSH to the Proxmox host with a pinned host key (trust on
 * first use, see host-key-pin.ts). A changed key is accepted only after the
 * stored one was removed in the settings, which drops the stored SSH password too.
 */
export class ProxmoxHostKeyChanged extends Error {
	constructor() {
		super('Host-Schlüssel des Proxmox-Hosts stimmt nicht mit dem gespeicherten überein');
		this.name = 'ProxmoxHostKeyChanged';
	}
}

export function connectProxmoxPinned(ssh: NodeSSH, config: Config & { host: string }): Promise<void> {
	return connectPinnedHost(ssh, config, { setting: PROXMOX_HOST_KEY_SETTING, changed: () => new ProxmoxHostKeyChanged() });
}
