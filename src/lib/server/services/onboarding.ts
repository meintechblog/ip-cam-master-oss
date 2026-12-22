import { remoteFile } from '$lib/server/remote-process';
import { basicText, isValidHost } from '$lib/server/camera-http';
import { probeRtsp } from '$lib/server/camera-probe';
import { isIP } from 'node:net';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { connectToProxmox, executeOnContainer, runStaticScript, pushFileToContainer, waitForContainerReady } from './ssh';
import { generateGo2rtcConfig, generateGo2rtcConfigLoxone, generateGo2rtcConfigBambu, generateGo2rtcConfigBambuA1, generateSystemdUnit, getInstallCommands, checkStreamHealth, getOnvifInstallCommands, generateOnvifConfig, generateOnvifSystemdUnit, generateNginxConfig, getNginxInstallCommands, getOnvifAudioPatch, getOnvifSoapPatch, getOnvifGatewayPatch, type RtspAuth } from './go2rtc';
import { createContainer, startContainer, getTemplateVmid, cloneFromTemplate, createTemplateFromContainer } from './proxmox';
import { encrypt, decrypt } from './crypto';
import { cameraSecrets, redactSecrets } from './credential-ref';
import { db } from '$lib/server/db/client';
import { cameras } from '$lib/server/db/schema';
import { eq, sql } from 'drizzle-orm';
import type { Camera, StreamInfo } from '$lib/types';
import { CAMERA_STATUS } from '$lib/types';

/**
 * Canonical username the user types in UniFi Protect's adoption dialog
 * for a Bambu-backed go2rtc container. Not the upstream Bambu cloud
 * identity (that's `bblp` in bambu-credentials.ts) — just a short,
 * memorable RTSP user that the go2rtc server enforces.
 */
export const BAMBU_ADOPTION_USERNAME = 'bambu';

type RtspLoginSource = {
	cameraType: string;
	rtspAuthEnabled?: boolean;
	username: string;
	password: string;
	accessCode?: string | null;
	serialNumber?: string | null;
};

/**
 * RTSP login every container's go2rtc is set up with (mandatory: it
 * is needed to publish into the stream, not only to watch).
 * - Mobotix/Loxone: camera.username + decrypt(camera.password)
 * - Bambu: constant "bambu" + decrypt(camera.access_code)
 *   (the access code is the actual secret; a short, shared username keeps
 *   the Protect adoption dialog fast to type)
 *
 * Throws when the camera has no login, so a setup stops instead of going without.
 */
export function requireRtspAuth(camera: RtspLoginSource): RtspAuth {
	const bambu = camera.cameraType === 'bambu';
	const username = bambu ? BAMBU_ADOPTION_USERNAME : camera.username;
	const secret = bambu ? camera.accessCode : camera.password;
	const password = secret ? decrypt(secret) : '';
	if (!username || !password) {
		throw new Error(
			bambu
				? 'Zu dieser Kamera ist kein Access Code gespeichert'
				: 'Zu dieser Kamera sind Benutzername und Passwort nicht vollständig gespeichert'
		);
	}
	return { username, password };
}

/**
 * Login for reading a container's stream. `rtsp_auth_enabled` states what the container
 * runs with; false gives undefined.
 */
export function buildRtspAuth(camera: RtspLoginSource): RtspAuth | undefined {
	return camera.rtspAuthEnabled ? requireRtspAuth(camera) : undefined;
}

/**
 * Tests a Mobotix camera from the application host without process arguments containing credentials.
 */
export async function testMobotixConnection(
	ip: string,
	username: string,
	password: string
): Promise<{ success: boolean; resolution?: string; fps?: number; streamPath?: string; cameraModel?: string; error?: string }> {
	if (!isValidHost(ip)) return { success: false, error: 'Invalid IP or hostname' };
	let cameraModel: string | undefined;
	try {
		const html = await basicText(ip, '/admin/version', username, password);
		const tdTexts = (html.match(/<td[^>]*>(.*?)<\/td>/gs) || [])
			.map((td) => td.replace(/<[^>]+>/g, '').trim()).filter(Boolean);
		if (tdTexts[0]?.includes('MOBOTIX')) cameraModel = tdTexts[0];
	} catch { /* optional model information */ }

	const primaryPath = '/stream0/mobotix.mjpeg';
	let error = 'Camera not reachable on RTSP port 554';
	for (const path of [primaryPath, '/mobotix.mjpeg']) {
		try {
			const probe = await probeRtsp(ip, path, username, password);
			let resolution = probe.resolution;
			if (!resolution) {
				try {
					const configText = await basicText(ip, '/control/control?read&section=general&framerate100&customsize', username, password);
					resolution = configText.match(/customsize=(\d+x\d+)/)?.[1];
				} catch { /* Resolution is optional after successful authentication. */ }
			}
			return { success: true, resolution, fps: probe.fps ?? undefined, streamPath: path, cameraModel };
		} catch (cause) {
			error = cause instanceof Error ? cause.message : 'RTSP stream check failed';
			if (error === 'RTSP authentication failed') return { success: false, error };
		}
	}
	return { success: false, error };
}

/**
 * Saves a camera record to the database.
 *
 * `model` (Phase 18 / BAMBU-A1-02) is optional. For Bambu cameras this is
 * the SSDP-captured DevModel (e.g. 'A1', 'H2C', 'O1C2') which drives the
 * per-model capability matrix downstream (`PRINTER_CAPABILITIES`). Nullable:
 * legacy rows and non-Bambu cameras pass null and the UI falls back to H2C
 * capabilities for any pre-Phase-18 Bambu rows.
 */
export async function saveCameraRecord(params: {
	name: string;
	ip: string;
	username: string;
	password: string;
	cameraType?: string;
	streamPath?: string;
	width?: number;
	height?: number;
	fps?: number;
	bitrate?: number;
	vmid: number;
	streamName?: string;
	model?: string | null;
}): Promise<number> {
	const encryptedPassword = encrypt(params.password);
	const streamName = params.streamName || `cam-${params.vmid}`;

	db.insert(cameras)
		.values({
			vmid: params.vmid,
			name: params.name,
			ip: params.ip,
			username: params.username,
			password: encryptedPassword,
			cameraType: params.cameraType || 'mobotix',
			streamPath: params.streamPath || '/stream0/mobotix.mjpeg',
			width: params.width || 1280,
			height: params.height || 720,
			fps: params.fps || 20,
			bitrate: params.bitrate || 2000,
			streamName,
			status: CAMERA_STATUS.PENDING,
			// New Mobotix/Loxone onboardings lock RTSP with the user-provided
			// camera credentials. Protect will prompt for them during adoption.
			rtspAuthEnabled: true,
			// Phase 18 / BAMBU-A1-02: persist SSDP-captured model for Bambu rows
			// so downstream capability checks (UI + preflight) have real data.
			model: params.model ?? null
		})
		.run();

	// Get the inserted camera by vmid
	const inserted = db.select({ id: cameras.id }).from(cameras).where(eq(cameras.vmid, params.vmid)).get();
	return inserted?.id ?? 0;
}

/**
 * Creates an LXC container for a camera, starts it, discovers its IP.
 */
export async function createCameraContainer(
	cameraId: number
): Promise<{ vmid: number; containerIp: string; fromTemplate: boolean }> {
	const camera = getCameraById(cameraId);

	// Hostname from camera name: lowercase, no spaces/special chars
	const hostname = `cam-${camera.name.toLowerCase().replace(/[^a-z0-9]/g, '')}`;

	// Phase 18 / BAMBU-A1-08: Bambu A1 runs an ffmpeg MJPEG→H264 transcode
	// inside the LXC (peaks ~180 MB RAM). Default 192 MB template → swap
	// thrash + go2rtc clean-exit. All other cameras stay on the tight
	// default since their pipelines are just RTSP relay (~40 MB).
	const containerMemoryMb =
		camera.cameraType === 'bambu' && camera.model === 'A1' ? 1024 : undefined;

	// Try to clone from template (fast path: ~10s instead of 3-5min)
	let fromTemplate = false;
	const templateVmid = await getTemplateVmid();
	if (templateVmid) {
		await cloneFromTemplate({
			templateVmid,
			vmid: camera.vmid,
			hostname,
			cameraName: camera.name,
			cameraIp: camera.ip,
			cameraType: camera.cameraType,
			memory: containerMemoryMb
		});
		fromTemplate = true;
	} else {
		// No template yet — fresh install (first camera)
		// Ensure Debian 13 LXC template is available on the Proxmox host
		const ostemplate = 'local:vztmpl/debian-13-standard_13.1-2_amd64.tar.zst';
		const templateFile = '/var/lib/vz/template/cache/debian-13-standard_13.1-2_amd64.tar.zst';
		const sshCheck = await connectToProxmox();
		try {
			const { code } = await remoteFile(sshCheck, ['test', '-f', templateFile]);
			if (code !== 0) {
				await remoteFile(sshCheck, ['pveam', 'download', 'local', 'debian-13-standard_13.1-2_amd64.tar.zst']);
			}
		} finally {
			sshCheck.dispose();
		}

		await createContainer({
			vmid: camera.vmid,
			hostname,
			ostemplate,
			cameraName: camera.name,
			cameraIp: camera.ip,
			cameraType: camera.cameraType,
			memory: containerMemoryMb
		});
	}

	await startContainer(camera.vmid);

	const ssh = await connectToProxmox();
	try {
		await waitForContainerReady(ssh, camera.vmid);

		// Wait for DHCP IP assignment (may take a few seconds after container is ready)
		let containerIp = '';
		for (let i = 0; i < 15; i++) {
			const ipResult = await executeOnContainer(ssh, camera.vmid, ['hostname', '-I']);
			containerIp = ipResult.stdout.trim().split(/\s+/)[0];
			if (containerIp && containerIp.startsWith('192.168.')) break;
			await new Promise(r => setTimeout(r, 2000));
		}
		if (!containerIp || !containerIp.startsWith('192.168.')) {
			throw new Error(`Container ${camera.vmid} hat keine IP erhalten (DHCP timeout)`);
		}

		// Update camera record
		db.update(cameras)
			.set({
				containerIp,
				status: CAMERA_STATUS.CONTAINER_CREATED,
				updatedAt: new Date().toISOString()
			})
			.where(eq(cameras.id, cameraId))
			.run();

		return { vmid: camera.vmid, containerIp, fromTemplate };
	} finally {
		ssh.dispose();
	}
}

/**
 * Installs nginx auth-proxy in the container (Loxone Intercom only).
 */
export async function configureNginx(cameraId: number): Promise<void> {
	const camera = getCameraById(cameraId);
	const ssh = await connectToProxmox();

	try {
		const nginxCmds = getNginxInstallCommands();
		for (const cmd of nginxCmds) {
			await runStaticScript(ssh, camera.vmid, cmd);
		}

		const decryptedPassword = decrypt(camera.password);
		const nginxConfig = generateNginxConfig(camera.ip, camera.username, decryptedPassword);
		await pushFileToContainer(ssh, camera.vmid, nginxConfig, '/etc/nginx/nginx.conf');
		await executeOnContainer(ssh, camera.vmid, ['systemctl', 'restart', 'nginx']);
	} finally {
		ssh.dispose();
	}
}

/**
 * Installs go2rtc in the container, deploys config and systemd unit, starts the service.
 */
/**
 * `refreshOnly`: rewrite go2rtc.yaml + unit for an existing container (e.g. a
 * new Bambu access code) and restart go2rtc only if it is running, so an
 * adaptive-idle printer stays dormant; the camera status is left unchanged.
 */
export async function configureGo2rtc(cameraId: number, skipInstall = false, refreshOnly = false): Promise<void> {
	const camera = getCameraById(cameraId);
	const rtspAuth = requireRtspAuth(camera);
	const ssh = await connectToProxmox();

	try {
		// Bambu A1 needs Node installed during this step so the exec:node ingestion
		// script can start (Phase 18 RESEARCH §Pitfall 5). Other paths keep the
		// pre-Phase-18 baseline (Node lands later via getOnvifInstallCommands).
		const isBambuA1 = camera.cameraType === 'bambu' && camera.model === 'A1';

		// Skip package installation if cloned from template (already has ffmpeg + go2rtc)
		if (!skipInstall) {
			const installCmds = getInstallCommands(isBambuA1);
			for (const cmd of installCmds) {
				await runStaticScript(ssh, camera.vmid, cmd);
			}
		}

		let yamlContent: string;

		if (camera.cameraType === 'bambu') {
			// Bambu: access code is the shared secret; stored in access_code,
			// not password. H2C/O1C2/H2D/X1C/P1S use rtspx://...:322 (TLS passthrough);
			// A1 has no RTSPS and uses JPEG-over-TLS:6000 via a Node ingestion
			// script deployed to /opt/ipcm/ (Phase 18 D-01 / D-02).
			const accessCode = camera.accessCode ? decrypt(camera.accessCode) : '';
			if (!accessCode) throw new Error('Bambu camera missing access_code');

			if (camera.model === 'A1') {
				// A1: deploy ingestion script to /opt/ipcm/ before writing go2rtc.yaml,
				// then emit the exec: yaml that spawns it (Phase 18 RESEARCH §Gap 3).
				// Resolve from process.cwd() (the systemd WorkingDirectory is the
				// app root — same directory that holds package.json and lxc-assets/).
				// Source-relative resolution breaks after SvelteKit build because
				// the compiled file lives in build/server/chunks/ (3 levels deep),
				// not src/lib/server/services/ (4 levels deep).
				const mjsContent = readFileSync(
					resolve(process.cwd(), 'lxc-assets/bambu-a1-camera.mjs'),
					'utf8'
				);
				const transcodeSh = readFileSync(
					resolve(process.cwd(), 'lxc-assets/a1-transcode.sh'),
					'utf8'
				);
				await executeOnContainer(ssh, camera.vmid, ['mkdir', '-p', '/opt/ipcm']);
				await pushFileToContainer(
					ssh,
					camera.vmid,
					mjsContent,
					'/opt/ipcm/bambu-a1-camera.mjs'
				);
				await pushFileToContainer(
					ssh,
					camera.vmid,
					transcodeSh,
					'/opt/ipcm/a1-transcode.sh'
				);
				// The private uploaded wrapper also needs its executable bit.
				await executeOnContainer(
					ssh,
					camera.vmid,
					['chmod', '+x', '/opt/ipcm/a1-transcode.sh']
				);

				yamlContent = generateGo2rtcConfigBambuA1({
					streamName: camera.streamName,
					printerIp: camera.ip,
					accessCode,
					rtspAuth
				});
				if (accessCode.length !== 8 || !/^[0-9]{8}$/.test(accessCode)) throw new Error('A1 access code must be exactly 8 digits');
				if (!isValidHost(camera.ip) || isIP(camera.ip) !== 4) throw new Error('A1 printer IP must be IPv4 dotted-quad');
				await pushFileToContainer(ssh, camera.vmid,
					`A1_ACCESS_CODE=${accessCode}\nA1_PRINTER_IP=${camera.ip}\n`, '/etc/go2rtc/a1.env');
			} else {
				// H2C / O1C2 / H2D / X1C / P1S / null (pre-Phase-18 rows assume H2C):
				// existing RTSPS:322 path with rtspx:// (skips TLS verify on self-signed).
				yamlContent = generateGo2rtcConfigBambu({
					streamName: camera.streamName,
					printerIp: camera.ip,
					accessCode,
					rtspAuth
				});
			}
		} else if (camera.cameraType === 'loxone') {
			// Loxone: go2rtc reads from local nginx proxy
			yamlContent = generateGo2rtcConfigLoxone({
				streamName: camera.streamName,
				width: camera.width,
				height: camera.height,
				fps: camera.fps,
				bitrate: camera.bitrate,
				rtspAuth
			});
		} else {
			// Mobotix: go2rtc reads directly from camera RTSP
			const decryptedPassword = decrypt(camera.password);
			yamlContent = generateGo2rtcConfig({
				streamName: camera.streamName,
				cameraIp: camera.ip,
				username: camera.username,
				password: decryptedPassword,
				width: camera.width,
				height: camera.height,
				fps: camera.fps,
				bitrate: camera.bitrate,
				streamPath: camera.streamPath,
				rtspAuth
			});
		}

		await pushFileToContainer(ssh, camera.vmid, yamlContent, '/etc/go2rtc/go2rtc.yaml');

		// Uploaded configuration files are private; retain explicit permissions on Bambu configs.
		if (camera.cameraType === 'bambu') {
			await executeOnContainer(ssh, camera.vmid, ['chmod', '600', '/etc/go2rtc/go2rtc.yaml']);
		}

		const unitContent = generateSystemdUnit();
		await pushFileToContainer(ssh, camera.vmid, unitContent, '/etc/systemd/system/go2rtc.service');

		if (refreshOnly) {
			await runStaticScript(ssh, camera.vmid, 'systemctl daemon-reload && systemctl try-restart go2rtc');
			if (!camera.rtspAuthEnabled) {
				db.update(cameras)
					.set({ rtspAuthEnabled: true, updatedAt: new Date().toISOString() })
					.where(eq(cameras.id, cameraId))
					.run();
			}
			return;
		}

		await runStaticScript(ssh, camera.vmid, 'systemctl daemon-reload && systemctl enable go2rtc && systemctl restart go2rtc');

		db.update(cameras)
			.set({ status: CAMERA_STATUS.GO2RTC_CONFIGURED, rtspAuthEnabled: true, updatedAt: new Date().toISOString() })
			.where(eq(cameras.id, cameraId))
			.run();
	} finally {
		ssh.dispose();
	}
}

/**
 * Installs ONVIF server in the container, generates config, patches device naming, starts service.
 * `refreshOnly` (see refreshContainerSetup): keep the device UUID UniFi Protect adopted
 * and leave the camera status unchanged.
 */
export async function configureOnvif(cameraId: number, skipInstall = false, refreshOnly = false): Promise<void> {
	const camera = getCameraById(cameraId);
	const ssh = await connectToProxmox();

	try {
		// Skip package installation if cloned from template (already has Node.js + onvif-server)
		if (!skipInstall) {
			const onvifCmds = getOnvifInstallCommands();
			for (const cmd of onvifCmds) {
				await runStaticScript(ssh, camera.vmid, cmd);
			}
		}

		// Get container MAC address and generate UUID
		const macResult = await runStaticScript(ssh, camera.vmid, "ip link show eth0 | grep ether | awk '{print $2}'");
		const mac = macResult.stdout.trim() || 'bc:24:11:00:00:01';
		const adopted = refreshOnly
			? (await executeOnContainer(ssh, camera.vmid, ['cat', '/root/onvif-server/config.yaml'])).stdout
					.match(/^ {4}uuid: ([0-9a-fA-F-]{36})[ \t]*$/m)?.[1]
			: undefined;
		if (refreshOnly && !adopted) throw new Error('ONVIF-Kennung im Container nicht gefunden');
		const uuid =
			adopted ?? (await executeOnContainer(ssh, camera.vmid, ['cat', '/proc/sys/kernel/random/uuid'])).stdout.trim();

		// Patch onvif-server.js for UniFi Protect (Manufacturer, Model, ONVIF name)
		// IMPORTANT: ONVIF discovery name must NOT contain spaces (gets truncated by Protect)
		//
		// How Protect uses these fields:
		//   - ONVIF URI name (onvif://.../<NAME>) → initial discovery name shown in Protect
		//   - Manufacturer → "Hersteller" field in Protect device info
		//   - Model → "Modell" field in Protect device info
		//   - After adoption, Protect uses Manufacturer as display name prefix
		//
		// How Protect maps ONVIF fields (verified empirically):
		//   Protect "Name" (display) = Manufacturer + " " + Model
		//   Protect "Model" (device info) = ONVIF URI name (onvif://.../<VALUE>)
		//   Protect "type" / "marketName" = ONVIF URI name
		//
		// Goal: Name="Terrasse", Model="MobotixS15D" in Protect UI
		//   → Manufacturer="Terrasse", Model="" (empty), URI="MobotixS15D"
		const safeName = camera.name
			.replace(/[Ää]/g, 'ae').replace(/[Öö]/g, 'oe').replace(/[Üü]/g, 'ue').replace(/ß/g, 'ss')
			.replace(/[^a-zA-Z0-9]/g, '');
		const isLoxone = camera.cameraType === 'loxone';
		const isBambu = camera.cameraType === 'bambu';
		const manufacturer = safeName; // Becomes the display name in Protect
		const model = ''; // Empty — otherwise appended to display name

		// Detect real camera model (e.g. "MOBOTIX S15D-Sec" → "MobotixS15D")
		let onvifName = 'GenericCamera';
		if (isLoxone) {
			onvifName = `Loxone${safeName}`;
		} else if (isBambu) {
			// Bambu H2C reports DevModel=O1C2 in SSDP (field-notes ground truth)
			onvifName = 'BambuLabH2C';
		} else if (!refreshOnly) {
			try {
				const pw = decrypt(camera.password);
				const versionHtml = await basicText(camera.ip, '/admin/version', camera.username, pw);
				const tdMatches = versionHtml.match(/<td[^>]*>(.*?)<\/td>/gs) || [];
				const tdTexts = tdMatches.map((td: string) => td.replace(/<[^>]+>/g, '').trim()).filter(Boolean);
				if (tdTexts.length > 0 && tdTexts[0].includes('MOBOTIX')) {
					// "MOBOTIX S15D-Sec" → "MobotixS15D"
					const rawModel = tdTexts[0]; // e.g. "MOBOTIX S15D-Sec"
					const modelMatch = rawModel.match(/MOBOTIX\s+(\S+)/);
					if (modelMatch) {
						const shortModel = modelMatch[1].replace(/-.*$/, ''); // "S15D-Sec" → "S15D"
						onvifName = `Mobotix${shortModel}`; // "MobotixS15D" — no spaces!
					}
				}
			} catch { /* fallback to MobotixS15 */ }
		}
		// Use regex patterns so sed works on both fresh installs (Cardinal placeholders)
		// AND cloned templates (which already have the previous camera's values)
		// An adopted device keeps the names it has (refreshOnly).
		if (!refreshOnly) await executeOnContainer(ssh, camera.vmid,
			['sed', '-i', `s/[A-Za-z0-9]*HqCameraConfiguration/${safeName}HqCameraConfiguration/g; s/[A-Za-z0-9]*LqCameraConfiguration/${safeName}LqCameraConfiguration/g; s/Manufacturer: '[^']*'/Manufacturer: '${manufacturer}'/g; s/Model: '[^']*'/Model: '${model}'/g; s|onvif://www.onvif.org/name/[A-Za-z0-9]*|onvif://www.onvif.org/name/${onvifName.replace(/[^a-zA-Z0-9]/g, '')}|g`, '/root/onvif-server/src/onvif-server.js']
		);

		// Patch ONVIF server to advertise audio (G.711 mulaw) — only for Mobotix (has audio on RTSP)
		// Loxone Intercom and Bambu H2C have no audio stream, so we skip the audio patch
		if (!isLoxone && !isBambu) {
			await pushFileToContainer(ssh, camera.vmid, getOnvifAudioPatch(), '/tmp/patch-onvif-audio.js');
			await executeOnContainer(ssh, camera.vmid, ['node', '/tmp/patch-onvif-audio.js']);
		}

		// Replace node-soap's broken WSDL handling with a custom SOAP responder.
		// Without this patch, Protect's adoption SOAP calls get 500 responses
		// and credential validation fails. Safe for all camera types.
		await pushFileToContainer(ssh, camera.vmid, getOnvifSoapPatch(), '/tmp/patch-onvif-soap.js');
		await executeOnContainer(ssh, camera.vmid, ['node', '/tmp/patch-onvif-soap.js']);

		// ports 8556/8580 through the gateway instead of raw localhost proxies.
		const gateway = readFileSync(resolve(process.cwd(), 'lxc-assets/onvif-gateway.cjs'), 'utf8');
		await pushFileToContainer(ssh, camera.vmid, gateway, '/root/onvif-server/src/gateway.cjs');
		await pushFileToContainer(ssh, camera.vmid, getOnvifGatewayPatch(), '/tmp/patch-onvif-gateway.js');
		await executeOnContainer(ssh, camera.vmid, ['node', '/tmp/patch-onvif-gateway.js']);

		// Generate and push ONVIF config
		const onvifConfig = generateOnvifConfig({
			streamName: camera.streamName,
			cameraName: camera.name,
			mac,
			uuid,
			width: camera.width,
			height: camera.height,
			fps: camera.fps,
			bitrate: camera.bitrate
		});
		await pushFileToContainer(ssh, camera.vmid, onvifConfig, '/root/onvif-server/config.yaml');

		// Push MAC auto-update script (runs before ONVIF server starts)
		const updateMacScript = `#!/bin/bash
MAC=$(ip link show eth0 | grep ether | awk '{print $2}')
sed -i "s/mac: .*/mac: $MAC/" /root/onvif-server/config.yaml
`;
		await pushFileToContainer(ssh, camera.vmid, updateMacScript, '/root/onvif-server/update-mac.sh');
		await executeOnContainer(ssh, camera.vmid, ['chmod', '+x', '/root/onvif-server/update-mac.sh']);

		// Generate and push ONVIF systemd unit
		const onvifUnit = generateOnvifSystemdUnit();
		await pushFileToContainer(ssh, camera.vmid, onvifUnit, '/etc/systemd/system/onvif-server.service');

		// Enable and start ONVIF server
		await runStaticScript(ssh, camera.vmid, 'systemctl daemon-reload && systemctl enable onvif-server && systemctl restart onvif-server');
		if (refreshOnly) return;

		// Update status
		db.update(cameras)
			.set({ status: CAMERA_STATUS.CONFIGURED, updatedAt: new Date().toISOString() })
			.where(eq(cameras.id, cameraId))
			.run();

		// Create template from this container if none exists yet (first onboarding)
		// Only after fresh install (not cloned from template)
		if (!skipInstall) {
			const existingTemplate = await getTemplateVmid();
			if (!existingTemplate) {
				console.log(`[template] Creating base template from container ${camera.vmid}...`);
				// Fire-and-forget — don't block the onboarding response
				// name and redacted message only, never the raw error.
				createTemplateFromContainer(camera.vmid).catch((err: unknown) =>
					console.error(
						`[template] Failed to create template: ${err instanceof Error ? `${err.name}: ${redactSecrets(err.message, cameraSecrets(camera), [camera.username || 'admin', 'bambu', 'bblp'])}` : 'error'}`
					)
				);
			}
		}
	} finally {
		ssh.dispose();
	}
}

/**
 * Brings an existing container to the configuration of this version: same
 * stream, login and device UUID, so UniFi Protect keeps the camera. A container from
 * before the mandatory login gets one; Protect then needs the camera added again. go2rtc and the
 * ONVIF server restart, the picture is gone for some seconds. The ONVIF server goes
 * first: its snapshot and RTSP ports work with the old go2rtc configuration as well.
 */
export async function refreshContainerSetup(cameraId: number): Promise<void> {
	requireRtspAuth(getCameraById(cameraId)); // no login stored: stop before the first change
	await configureOnvif(cameraId, true, true);
	await configureGo2rtc(cameraId, true, true);
}

/**
 * Verifies the go2rtc stream is healthy via RTSP DESCRIBE.
 */
export async function verifyStream(
	cameraId: number
): Promise<{ success: boolean; rtspUrl?: string; streamInfo: StreamInfo }> {
	const camera = getCameraById(cameraId);

	if (!camera.containerIp) {
		return {
			success: false,
			streamInfo: { active: false, codec: null, audioCodec: null, producers: 0, resolution: null }
		};
	}

	// RTSP DESCRIBE against go2rtc :8554 needs the credentials of its rtsp: block.
	const rtspAuth = buildRtspAuth(camera);
	// Up to 6 attempts, 5 s apart — go2rtc/ONVIF may still be starting. Each
	// DESCRIBE may itself wait up to 5 s, so this can take about 60 s in total.
	let streamInfo: StreamInfo = { active: false, codec: null, audioCodec: null, producers: 0, resolution: null };
	for (let attempt = 0; attempt < 6; attempt++) {
		streamInfo = await checkStreamHealth(camera.containerIp, camera.streamName, rtspAuth);
		if (streamInfo.active) break;
		await new Promise(r => setTimeout(r, 5000));
	}

	if (streamInfo.active) {
		const rtspUrl = `rtsp://${camera.containerIp}:8554/${camera.streamName}`;

		db.update(cameras)
			.set({
				rtspUrl,
				status: CAMERA_STATUS.VERIFIED,
				updatedAt: new Date().toISOString()
			})
			.where(eq(cameras.id, cameraId))
			.run();

		return { success: true, rtspUrl, streamInfo };
	}

	return { success: false, streamInfo };
}

/**
 * Gets the next available VMID based on settings and existing cameras.
 */
export async function getNextVmid(): Promise<number> {
	// Auto-detect: find highest VMID on Proxmox, round up to next 1000, then increment
	try {
		const { listContainers } = await import('./proxmox');
		const containers = await listContainers();
		const allVmids = containers.map((c) => c.vmid);

		// Also include our DB entries
		const dbRows = db.select({ vmid: cameras.vmid }).from(cameras).all() as any[];
		for (const r of dbRows) {
			if (r.vmid > 0) allVmids.push(r.vmid);
		}

		// Also get VMs (not just LXC) to avoid conflicts with any Proxmox resource
		try {
			const { getProxmoxClient, getNodeName } = await import('./proxmox');
			const proxmox = await getProxmoxClient();
			const node = await getNodeName();
			const vms = await proxmox.nodes.$(node).qemu.$get() as any[];
			for (const vm of vms) {
				if (vm.vmid) allVmids.push(vm.vmid);
			}
		} catch { /* ignore — LXC list is enough */ }

		if (allVmids.length === 0) return 2000;

		const maxVmid = Math.max(...allVmids);
		// Our managed VMIDs start at 2000+. If none of ours exist yet,
		// round up to next 1000 boundary. Otherwise just increment.
		const ourVmids = allVmids.filter((v) => v >= 2000);
		let next: number;
		if (ourVmids.length === 0) {
			// First managed container: round up to next 1000
			next = Math.ceil((maxVmid + 1) / 1000) * 1000;
		} else {
			// Subsequent: just max + 1
			next = Math.max(...ourVmids) + 1;
		}
		// Skip any that are already in use
		const usedSet = new Set(allVmids);
		while (usedSet.has(next)) next++;
		return next;
	} catch {
		// Fallback if Proxmox unreachable
		const rows = db.select({ maxVmid: sql<number>`MAX(${cameras.vmid})` }).from(cameras).all();
		const maxVmid = rows[0]?.maxVmid || 0;
		return maxVmid > 0 ? maxVmid + 1 : 2000;
	}
}

/**
 * Helper to get a camera record by ID.
 */
function getCameraById(cameraId: number): Camera {
	const row = db.select().from(cameras).where(eq(cameras.id, cameraId)).get();
	if (!row) {
		throw new Error(`Camera with id ${cameraId} not found`);
	}
	return row as Camera;
}
