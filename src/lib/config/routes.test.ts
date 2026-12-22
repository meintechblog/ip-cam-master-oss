// which paths skip the login check.
import { describe, it, expect } from 'vitest';
import { isPublicPath, isStandalonePage } from './routes';

describe('isPublicPath', () => {
	it.each([
		['/setup', true],
		['/login', true],
		['/login/', true],
		['/api/auth', true],
		['/api/auth/login', true],
		['/api/settings', false],
		['/api/settings/udm-ssh', false],
		['/api/settings/unifi-test', false],
		['/api/authx', false],
		['/setupfoo', false],
		['/loginhelp', false],
		['/settings', false],
		['/', false],
		// prefix traps
		['/api/settings-x', false],
		['/api/settings/', false],
		['//api/settings', false],
		['/api/%73ettings', false],
		['/API/SETTINGS', false],
		['/Api/Auth/login', false],
		['/api/auth%2F..%2Fsettings', false],
		['/api/auth-x', false],
		['/loginx/../settings', false]
	])('%s → %s', (path, expected) => {
		expect(isPublicPath(path)).toBe(expected);
	});

	it.each(['/api/auth/../settings', '/api/auth/%2e%2e/settings', '/login/..%2F/api/settings', '/setup/./../api/settings'])(
		'%s as the hook sees it (URL-normalized pathname) is not public',
		(raw) => {
			const pathname = new URL(`http://box.local${raw}`).pathname;
			expect(isPublicPath(pathname), pathname).toBe(false);
		}
	);

	it('standalone pages: exactly /setup and /login (with subpaths)', () => {
		expect(isStandalonePage('/setup')).toBe(true);
		expect(isStandalonePage('/login/x')).toBe(true);
		expect(isStandalonePage('/setupfoo')).toBe(false);
	});
});
