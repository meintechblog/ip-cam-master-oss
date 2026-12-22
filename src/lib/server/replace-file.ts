import { promises as fsp } from 'node:fs';

/**
 * Replace a file by rename, never in place. The new version of the
 * app starts while the old update.sh still waits for it in its verify stage;
 * bash reads a script piece by piece, so overwriting it in place would break
 * the updater with a syntax error. After a rename the running script keeps
 * its old file.
 */
export async function replaceFile(sourcePath: string, targetPath: string, mode: number): Promise<void> {
	const tmp = `${targetPath}.new`;
	try {
		await fsp.copyFile(sourcePath, tmp);
		await fsp.chmod(tmp, mode);
		await fsp.rename(tmp, targetPath);
	} catch (err) {
		await fsp.rm(tmp, { force: true });
		throw err;
	}
}
