// guard: no application code may call go2rtc's /api/streams (or
// /api/config); those paths are not registered (api.allow_paths).
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { GO2RTC_API_ALLOW_PATHS } from './go2rtc-api-paths';

function sourceFiles(directory: string): string[] {
	return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
		const path = join(directory, entry.name);
		if (entry.isDirectory()) return entry.name === 'node_modules' ? [] : sourceFiles(path);
		return /\.(ts|svelte|js|mjs)$/.test(entry.name) && !/\.(test|spec)\.ts$/.test(entry.name) ? [path] : [];
	});
}

it('allow-list has no credential-bearing or control path', () => {
	for (const forbidden of ['/api/streams', '/api/config', '/api/restart', '/api/exit', '/api/log', '/api/preload']) {
		expect(GO2RTC_API_ALLOW_PATHS).not.toContain(forbidden);
	}
});

it('no source file builds a request URL for go2rtc /api/streams or /api/config', () => {
	// A URL is ":1984/api/streams" / ":1984/api/config" (template or literal) or a path
	// argument of hostUrl(); mentions in prose comments without the port are allowed.
	const pattern = /(:1984|hostUrl\([^;]*['"`])\/api\/(streams|config)\b/;
	for (const call of ['`http://${ip}:1984/api/streams`', "hostUrl(ip, '/api/streams', 'http:', 1984)", 'hostUrl(\n\tip,\n\t`/api/config?x`)']) {
		expect(call).toMatch(pattern);
	}
	const offenders = [...sourceFiles('src'), ...sourceFiles('lxc-assets')].filter((path) =>
		pattern.test(readFileSync(path, 'utf8'))
	);
	expect(offenders).toEqual([]);
});

it('only bridge code talks to port 1984; camera containers keep it on localhost', () => {
	const offenders = sourceFiles('src')
		.flatMap((path) => readFileSync(path, 'utf8').split('\n').map((line) => ({ path, line })))
		.filter(({ line }) => /\}:1984|, 1984\b/.test(line) && !/bridge/i.test(line))
		.map(({ path, line }) => `${path}: ${line.trim()}`);
	expect(offenders).toEqual([
		// provisions the hub bridge itself
		'src/lib/server/orchestration/protect-hub/bridge-provision.ts: await fetch(`http://${containerIp}:1984/api`, { signal: controller.signal });',
		'src/lib/server/orchestration/protect-hub/bridge-provision.ts: throw new Error(`go2rtc not responding on ${containerIp}:1984`);',
		// looks for containers that still expose it, and checks the bridge
		"src/lib/server/services/setup-exposure.ts: httpStatus(containerIp, 1984, '/api'),",
		"src/lib/server/services/setup-exposure.ts: ['/api/streams', '/api/ws'].map((path) => httpStatus(containerIp, 1984, path))"
	]);
});
