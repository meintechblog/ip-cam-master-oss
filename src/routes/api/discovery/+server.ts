import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { db } from '$lib/server/db/client';
import { cameras, credentials } from '$lib/server/db/schema';
import { decrypt } from '$lib/server/services/crypto';
import {
	discoverBambuDevices,
	normalizeBambuModel
} from '$lib/server/services/bambu-discovery';
import { basicFetch, hostUrl, isPrivateAddress, isValidHost } from '$lib/server/camera-http';
import { parseScanParams, type ScanParams } from '$lib/server/services/discovery-params';
import { forbiddenJson, isSameOrigin } from '$lib/server/same-origin';
import { savedLoginsAllowed } from '$lib/server/services/credential-ref';

// Fix common German umlaut replacements (Mobotix camera titles lack UTF-8)
// Uses word-boundary-aware replacement to avoid false positives
function fixGermanUmlauts(name: string): string {
	const replacements: [RegExp, string][] = [
		[/(?<=[A-Z])ue(?=[a-z])/g, 'ü'],    // Haustuer → Haustür
		[/(?<=[a-z])ue(?=[a-z]|$)/g, 'ü'],   // haustuer → haustür
		[/^Ue(?=[a-z])/g, 'Ü'],              // Uebersicht → Übersicht
		[/(?<=[A-Z])ae(?=[a-z])/g, 'ä'],      // Gaeste → Gäste
		[/(?<=[a-z])ae(?=[a-z]|$)/g, 'ä'],
		[/^Ae(?=[a-z])/g, 'Ä'],
		[/(?<=[A-Z])oe(?=[a-z])/g, 'ö'],      // Hoehe → Höhe
		[/(?<=[a-z])oe(?=[a-z]|$)/g, 'ö'],
		[/^Oe(?=[a-z])/g, 'Ö'],
	];
	for (const [pattern, replacement] of replacements) {
		name = name.replace(pattern, replacement);
	}
	return name;
}

// Read at most `limit` bytes of a response body (the <title> sits in the page head;
// bounds memory even when the response is a stream)
async function readHead(res: Response, limit = 64 * 1024): Promise<string> {
	if (!res.body) return '';
	const reader = res.body.getReader();
	const chunks: Uint8Array[] = [];
	let size = 0;
	try {
		while (size < limit) {
			const { done, value } = await reader.read();
			if (done) break;
			const part = value.subarray(0, limit - size);
			chunks.push(part);
			size += part.byteLength;
		}
	} finally {
		await reader.cancel().catch(() => {});
	}
	return new TextDecoder('utf-8').decode(Buffer.concat(chunks));
}

export interface DiscoveredCamera {
	ip: string;
	type: 'mobotix' | 'mobotix-onvif' | 'loxone' | 'bambu' | 'unknown';
	alreadyOnboarded: boolean;
	name: string | null;
	// Optional Bambu-only annotations (set only when type === 'bambu'):
	serialNumber?: string;
	model?: string;
	lanModeHint?: 'likely_on';
}

/**
 * the scan sends saved logins, so it is a POST
 * with a same-origin check.
 * Only Mobotix/Loxone logins are tried (Bambu rows hold an access code), and
 * none without a session of this request (credential-ref.savedLoginsAllowed;
 * the scan takes seconds, the login may be switched on meanwhile).
 */
export const POST: RequestHandler = async ({ url, request, locals }) => {
	if (!isSameOrigin(request, url)) return forbiddenJson({ cameras: [], error: 'Nicht erlaubt' });
	// Accept strict numeric subnet and range values.
	let scan: ScanParams;
	try {
		scan = parseScanParams(url.searchParams);
	} catch {
		return json({ cameras: [], error: 'Invalid subnet or range' }, { status: 400 });
	}
	const { subnet, start: rangeStart, end: rangeEnd } = scan;

	try {
		const onboarded = new Set(
			(db.select().from(cameras).all() as any[]).map((c) => c.ip)
		);

		const runExistingHttpScan = async (): Promise<DiscoveredCamera[]> => {
			const discovered: DiscoveredCamera[] = [];
			let next = rangeStart;
			// Bound concurrent requests while retaining the existing scan range.
			await Promise.all(Array.from({ length: Math.min(32, rangeEnd - rangeStart + 1) }, async () => {
				while (next <= rangeEnd) {
					const ip = `${subnet}.${next++}`;
					if (!isValidHost(ip)) continue;
					try {
						const readPage = async (follow: boolean) => {
							let target = hostUrl(ip, '/');
							const signal = AbortSignal.timeout(1000);
							for (let redirects = 0; redirects <= 10; redirects++) {
								const res = await fetch(target, { redirect: 'manual', signal });
								const location = res.headers.get('location');
								if (follow && res.status >= 300 && res.status < 400 && location) {
									await res.body?.cancel();
									const url = new URL(location, target);
									const hostname = url.hostname.replace(/^\[|\]$/g, '');
									if (hostname !== ip || !isValidHost(hostname) || !['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('Invalid redirect');
									target = url.href;
									continue;
								}
								return readHead(res, 2000);
							}
							return '';
						};
						let type: DiscoveredCamera['type'];
						if ((await readPage(false)).includes('@VERSION 1.0')) type = 'loxone';
						else if (/mobotix/i.test(await readPage(true))) {
							type = 'mobotix';
							try {
								const res = await fetch(hostUrl(ip, '/onvif/device_service'), { redirect: 'manual', signal: AbortSignal.timeout(1000) });
								await res.body?.cancel();
								if ([200, 405].includes(res.status)) type = 'mobotix-onvif';
							} catch { /* retain HTTP detection */ }
						} else continue;
						discovered.push({ ip, type, alreadyOnboarded: onboarded.has(ip), name: null });
					} catch { /* unreachable host */ }
				}
			}));

			// Get saved credentials for name lookup
			const savedCreds = (savedLoginsAllowed(locals) ? (db.select().from(credentials).all() as any[]) : [])
				.filter((c) => (c.type || 'mobotix') === 'mobotix')
				.sort((a, b) => a.priority - b.priority)
				.map((c) => { try { return { u: c.username, p: decrypt(c.password) }; } catch { return null; } })
				.filter(Boolean) as { u: string; p: string }[];

			// Try to grab camera names using saved credentials
			if (savedCreds.length > 0) {
				await Promise.allSettled(
					discovered.filter((c) => !c.alreadyOnboarded).map(async (cam) => {
						// saved logins only to private IP literals (the subnet is a request parameter).
						if (!isValidHost(cam.ip) || !isPrivateAddress(cam.ip)) return;
						for (const cred of savedCreds) {
							try {
								const res = await basicFetch(cam.ip, '/', cred.u, cred.p, 2000);
								const html = await readHead(res);
								const titleMatch = html.match(/<title>([^<]+)<\/title>/);
								if (titleMatch) {
									let name = titleMatch[1].replace(/ Live$/, '').replace(/Error.*/, '').trim();
									// Fix German umlaut replacements from Mobotix (camera title has no UTF-8)
									name = fixGermanUmlauts(name);
									if (name && !name.includes('Error') && !name.includes('Unauthorized')) {
										cam.name = name;
										break;
									}
								}
							} catch { /* try next cred */ }
						}
					})
				);
			}

			return discovered;
		};

		// Run the existing HTTP-probe scan and the Bambu SSDP listener in parallel.
		// discoverBambuDevices never rejects — it resolves to [] on socket error
		// (e.g. EADDRINUSE on UDP 2021) so the HTTP scan result is authoritative
		// for non-Bambu devices even if UDP is blocked.
		// 12s listen window: Bambu SSDP cadence is ~10-15s per broadcast.
		// A 6s window hit a single broadcast only ~50% of the time during
		// live testing (A1 @ 192.0.2.195 on 2026-04-21). 12s virtually
		// guarantees at least one broadcast per scan without feeling slow.
		const [httpScanResult, bambuDevices] = await Promise.all([
			runExistingHttpScan(),
			discoverBambuDevices({ listenMs: 12000 })
		]);

		const bambuRows: DiscoveredCamera[] = bambuDevices.map((d) => ({
			ip: d.ip,
			type: 'bambu' as const,
			alreadyOnboarded: onboarded.has(d.ip),
			name: d.name,
			serialNumber: d.serialNumber,
			// Normalize wire code (O1C2/N2S) to canonical product code
			// (H2C/A1) so the wizard can do simple `model === 'A1'` checks
			// without knowing the SSDP alias namespace.
			model: normalizeBambuModel(d.model),
			// SSDP only fires when LAN Mode is on; not authoritative (real check
			// lives in the pre-flight handler — Plan 11-03).
			lanModeHint: 'likely_on' as const
		}));

		// Merge: Bambu rows take precedence over HTTP-scan rows on IP collision,
		// since the Bambu annotation (serial, model, lanModeHint) is strictly
		// more informative than a generic 'unknown'/'mobotix' row.
		const byIp = new Map<string, DiscoveredCamera>();
		for (const row of httpScanResult) byIp.set(row.ip, row);
		for (const row of bambuRows) byIp.set(row.ip, row);

		const merged = [...byIp.values()].sort((a, b) => {
			const aNum = parseInt(a.ip.split('.').pop() || '0');
			const bNum = parseInt(b.ip.split('.').pop() || '0');
			return aNum - bNum;
		});

		return json({ cameras: merged });
	} catch {
		return json({ cameras: [], error: 'Scan failed' }); // never the thrown text
	}
};
