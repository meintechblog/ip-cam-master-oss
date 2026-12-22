// Source smoke test, as ProtectHubTab.test.ts:
// after a failed removal the button leaves the "Wirklich entfernen?" state,
// after a successful one the page data is reloaded so derived states follow.
import { expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const src = readFileSync(resolve('src/lib/components/settings/ClearSecretButton.svelte'), 'utf8');
const script = src.slice(src.indexOf('async function clear'), src.indexOf('</script>'));

it('resets the confirmation in both failure branches', () => {
	const elseBranch = script.slice(script.indexOf('} else {'), script.indexOf('} catch {'));
	const catchBranch = script.slice(script.indexOf('} catch {'), script.indexOf('} finally {'));
	expect(elseBranch).toMatch(/confirming = false;/);
	expect(catchBranch).toMatch(/confirming = false;/);
});

it('reloads the page data after a successful removal', () => {
	expect(src).toMatch(/import \{ invalidateAll \} from '\$app\/navigation';/);
	const okBranch = script.slice(script.indexOf('if (res.ok && data.saved)'), script.indexOf('} else {'));
	expect(okBranch).toMatch(/onCleared\(\);\s*(\/\/[^\n]*\n\s*)*await invalidateAll\(\)/);
});
