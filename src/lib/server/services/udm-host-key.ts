import type { Config, NodeSSH } from 'node-ssh';
import { connectPinnedHost } from './host-key-pin';
import { UDM_HOST_KEY_SETTING } from './settings';

/**
 * SSH to the UDM as root with a pinned host key (trust on first use,
 * see host-key-pin.ts). A changed key is accepted only after the stored one was
 * removed in the settings, which drops the stored password too.
 */
export class UdmHostKeyChanged extends Error {
	constructor() {
		super('Host-Schlüssel des UDM stimmt nicht mit dem gespeicherten überein');
		this.name = 'UdmHostKeyChanged';
	}
}

/** Connects `ssh`; on any error the session is closed and the error thrown. */
export function connectUdm(ssh: NodeSSH, config: Config & { host: string }): Promise<void> {
	return connectPinnedHost(ssh, config, { setting: UDM_HOST_KEY_SETTING, changed: () => new UdmHostKeyChanged() });
}
