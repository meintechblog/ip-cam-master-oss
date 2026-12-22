// the 44 px tap height of the card also covers input and select, for every pointer type.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const source = readFileSync('src/lib/components/cameras/CameraDetailCard.svelte', 'utf8');
const style = source.slice(source.indexOf('<style>'), source.indexOf('</style>'));
/** Rules outside any @media block, so they apply to mouse and touch alike. */
const unconditional = style.replace(/@media[^{]*\{(?:[^{}]*\{[^}]*\})*[^{}]*\}/g, '');

describe('CameraDetailCard tap height', () => {
	it('gives select a min-height of 44px regardless of pointer type', () => {
		expect(unconditional).toMatch(/(^|[\s,}])select\b[^{]*\{[^}]*min-height:\s*44px/);
	});
	it('gives text and password inputs a min-height of 44px regardless of pointer type', () => {
		expect(unconditional).toMatch(/(^|[\s,}])input\b[^{]*\{[^}]*min-height:\s*44px/);
	});
	it('keeps checkboxes out of the rule (their label row is already min-h-11)', () => {
		expect(unconditional).toMatch(/input:not\(\[type=['"]?checkbox['"]?\]\)/);
	});
});
