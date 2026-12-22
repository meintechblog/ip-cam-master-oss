import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

// the in-app updater keeps no copy of the
// database; after a rollback the old version runs on the database the new one
// changed at its start. That is safe only while the startup schema adds
// columns the old version can ignore: nullable or with a DEFAULT, and drops
// nothing but the transient stream_health table.
const src = readFileSync(path.join(process.cwd(), 'src', 'lib', 'server', 'db', 'startup-schema.ts'), 'utf8');

describe('startup schema stays additive', () => {
	const columns = [...src.matchAll(/ensureColumn\(\s*'([^']+)',\s*'([^']+)',\s*("[^"]*"|'[^']*')\s*\)/g)];

	it('finds the column migrations', () => {
		expect(columns.length).toBeGreaterThan(10);
		// every call is matched, none hides behind another quoting
		const calls = (src.match(/\bensureColumn\s*\(/g) ?? []).length - (src.match(/function\s+ensureColumn\s*\(/g) ?? []).length;
		expect(columns.length).toBe(calls);
	});

	it('adds only columns that are nullable or have a DEFAULT', () => {
		const bad = columns
			.map(([, t, c, d]) => ({ col: `${t}.${c}`, def: d.slice(1, -1) }))
			.filter(({ def }) => /\bNOT\s+NULL\b/i.test(def) && !/\bDEFAULT\b/i.test(def));
		expect(bad).toEqual([]);
	});

	it('drops no table but stream_health', () => {
		// every DROP TABLE, whatever the quoting of the name, and no other DROP
		const drops = (src.match(/\bDROP\s+TABLE\b/gi) ?? []).length;
		const known = (src.match(/\bDROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?stream_health\b/gi) ?? []).length;
		expect(drops).toBeGreaterThan(0);
		expect(known).toBe(drops);
		expect(src.match(/\bDROP\s+(?!TABLE\b)\w+/gi) ?? []).toEqual([]);
	});
});
