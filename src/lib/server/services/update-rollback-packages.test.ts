import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// npm ci deletes node_modules before it installs. When the
// registry is down, a rollback that runs npm ci again cannot bring the old
// version back. The whole scripts/update.sh runs here in bash, with stubs for
// npm, systemd, the app's HTTP routes and the lock; git is real.
const script = readFileSync(path.join(process.cwd(), 'scripts', 'update.sh'), 'utf8');

// systemd: the app runs the build it was started with ($RUN holds the commit of
// that build, build/sha); "start" leaves a running app as it is, as systemctl
// does. START_FAILS: the n-th start fails.
// SIGNAL_AT: an npm step that runs as a child in the foreground until the test
// stops the updater unit (TERM to the process group); once that happened, each
// "systemctl stop" (in the rollback) waits a little, for a second TERM.
const STUBS = `
flock() { :; }
node() { echo v22.0.0; }
sha256sum() { echo "x  $1"; }
sleep() { command sleep 0.05; }
systemctl() {
  if [ "$*" = "show -p ActiveState --value ip-cam-master" ]; then
    if [ -e "$RUN" ]; then echo active; else echo inactive; fi
    return
  fi
  echo "systemctl $*" >> "$CALLS"
  case "$1" in
    # STOP_FAILS_FROM: from the n-th stop on the app keeps running
    stop)
      n=$(( $(cat "$CALLS.stops" 2>/dev/null || echo 0) + 1 )); echo $n > "$CALLS.stops"
      if [ -z "\${STOP_FAILS_FROM:-}" ] || [ "$n" -lt "$STOP_FAILS_FROM" ]; then rm -f "$RUN"; fi
      if [ -e "$CALLS.signal" ] || [ -e "$CALLS.failed" ]; then touch "$CALLS.rollback"; command sleep 1; fi ;;
    start)
      n=$(( $(cat "$CALLS.starts" 2>/dev/null || echo 0) + 1 )); echo $n > "$CALLS.starts"
      [ "$n" != "\${START_FAILS:-}" ] || return 1
      [ -e "$RUN" ] || cat "$INSTALL_DIR/build/sha" > "$RUN" 2>/dev/null || : ;;
  esac
}
npm() {
  echo "npm $*" >> "$CALLS"
  if [ "$*" = "\${SIGNAL_AT:-}" ]; then touch "$CALLS.signal"; command sleep 20; fi
  case "$1" in
    # like npm ci: node_modules goes first, then the download
    ci) rm -rf node_modules; [ "$*" != "\${FAIL:-}" ] || { touch "$CALLS.failed"; return 1; }; mkdir node_modules; echo new > node_modules/mark ;;
    run) [ "$*" != "\${FAIL:-}" ] || return 1; mkdir -p build; echo new > build/mark; command git rev-parse HEAD > build/sha ;;
  esac
}
# RESET_FAIL: the first git reset of the rollback fails
git() {
  if [ -n "\${RESET_FAIL:-}" ] && [ "$*" = "reset --hard $PRE_SHA" ] && [ ! -e "$CALLS.reset" ]; then
    touch "$CALLS.reset"; return 1
  fi
  command git "$@"
}
# MKDIR_SIGNAL: the updater unit is stopped right after .update-alt exists
# (TERM to bash itself; the trap runs before the next command)
mkdir() {
  command mkdir "$@" || return
  if [ -n "\${MKDIR_SIGNAL:-}" ] && [ "$*" = .update-alt ]; then kill -TERM $$; fi
}
# TAR_FAIL: the snapshot cannot be extracted (stage 2)
tar() {
  if [ -n "\${TAR_FAIL:-}" ] && [ "$1" = -xzf ]; then return 1; fi
  command tar "$@"
}
# MV_FAIL: the build of the old version cannot be moved back
mv() {
  if [ -n "\${MV_FAIL:-}" ] && [ "$1" = .update-alt/build ]; then return 1; fi
  command mv "$@"
}
# drain answers 200; /api/version reports the build the app runs (none: no
# answer), UNHEALTHY: a new version that never answers
curl() {
  case "$*" in
    *prepare-for-shutdown*) printf 200 ;;
    *api/version*)
      [ -e "$RUN" ] || return 7
      h=$(cat "$RUN")
      if [ -n "\${UNHEALTHY:-}" ] && [ "$h" != "$PRE_SHA" ]; then return 22; fi
      printf '{"sha":"%s","dbHealthy":true}' "$h" ;;
  esac
}
`;

describe('update.sh keeps the running packages for the rollback', () => {
	let dir: string;
	let up: string;
	let app: string;

	beforeEach(() => {
		dir = mkdtempSync(path.join(tmpdir(), 'upd-'));
		up = path.join(dir, 'up');
		app = path.join(dir, 'app');
	});
	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	function git(cwd: string, ...args: string[]): string {
		const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { cwd, encoding: 'utf8' });
		expect(r.status, r.stderr).toBe(0);
		return r.stdout.trim();
	}

	/** A running install of "old" (packages and build in place, app running) whose origin has "new". */
	function box(): string {
		mkdirSync(up);
		git(up, 'init', '-q', '-b', 'main');
		writeFileSync(path.join(up, '.gitignore'), 'node_modules/\nbuild/\n.update-state/\n/.update-alt/\n');
		writeFileSync(path.join(up, 'app.txt'), 'old\n');
		git(up, 'add', '.');
		git(up, 'commit', '-qm', 'old');
		git(dir, 'clone', '-q', up, app);
		writeFileSync(path.join(up, 'app.txt'), 'new\n');
		git(up, 'commit', '-qam', 'new');
		const old = git(app, 'rev-parse', 'HEAD');
		for (const d of ['build', 'node_modules']) {
			mkdirSync(path.join(app, d));
			writeFileSync(path.join(app, d, 'mark'), 'old\n');
		}
		writeFileSync(path.join(app, 'build', 'sha'), `${old}\n`);
		writeFileSync(path.join(dir, 'running'), `${old}\n`);
		return old;
	}

	function prepare(pre: string, env: Record<string, string>) {
		const calls = path.join(dir, 'calls');
		writeFileSync(calls, '');
		const body = script
			.replace('LOCK_FILE="/run/ip-cam-master-deploy.lock"', `LOCK_FILE="${path.join(dir, 'lock')}"`)
			.replace('HEALTH_TIMEOUT=60', 'HEALTH_TIMEOUT=2');
		expect(body).toContain(path.join(dir, 'lock'));
		return {
			calls,
			args: ['-c', STUBS + body],
			opts: {
				cwd: dir,
				env: {
					...process.env,
					INSTALL_DIR: app,
					LOG: path.join(dir, 'update.log'),
					EXITCODE_FILE: path.join(dir, 'exitcode'),
					PRE_SHA: pre,
					PRE_SCHEMA_HASH: 'x',
					CALLS: calls,
					RUN: path.join(dir, 'running'),
					...env
				}
			}
		};
	}

	function result(calls: string, log: string) {
		const read = (f: string) => (existsSync(path.join(app, f)) ? readFileSync(path.join(app, f), 'utf8') : null);
		const all = readFileSync(calls, 'utf8').split('\n');
		return {
			exit: existsSync(path.join(dir, 'exitcode')) ? readFileSync(path.join(dir, 'exitcode'), 'utf8').trim() : null,
			npm: all.filter((l) => l.startsWith('npm ')),
			systemctl: all.filter((l) => l.startsWith('systemctl ')),
			stopped: all.includes('systemctl stop ip-cam-master'),
			head: git(app, 'rev-parse', 'HEAD'),
			running: existsSync(path.join(dir, 'running')) ? readFileSync(path.join(dir, 'running'), 'utf8').trim() : null,
			modules: read('node_modules/mark'),
			build: read('build/mark'),
			aside: existsSync(path.join(app, '.update-alt')),
			log
		};
	}

	function update(pre: string, env: Record<string, string> = {}) {
		const p = prepare(pre, env);
		const r = spawnSync('bash', p.args, { ...p.opts, encoding: 'utf8' });
		return result(p.calls, r.stdout);
	}

	/**
	 * Like update(), but the test stops the updater unit (TERM to the process
	 * group): at each mark in turn, "signal" (during SIGNAL_AT) or "rollback"
	 * (in the first stop of the app by the rollback).
	 */
	async function updateStopped(pre: string, env: Record<string, string>, marks: string[]) {
		const p = prepare(pre, env);
		const child = spawn('bash', p.args, { ...p.opts, detached: true });
		let out = '';
		child.stdout.on('data', (b) => (out += b));
		const done = new Promise<number | null>((res) => child.on('close', (code) => res(code)));
		const waitFor = async (f: string) => {
			for (let i = 0; i < 200 && !existsSync(f); i++) await new Promise((r) => setTimeout(r, 50));
			expect(existsSync(f), `${f} never appeared`).toBe(true);
		};
		try {
			for (const m of marks) {
				await waitFor(`${p.calls}.${m}`);
				process.kill(-child.pid!, 'SIGTERM');
			}
			await done;
		} finally {
			try {
				process.kill(-child.pid!, 'SIGKILL');
			} catch {
				/* already gone */
			}
		}
		return result(p.calls, out);
	}

	it('takes the new version and leaves nothing aside', () => {
		const old = box();
		const r = update(old);
		expect(r.exit, r.log).toBe('0');
		expect(r.head).not.toBe(old);
		expect(r.running).toBe(r.head);
		expect(r).toMatchObject({ modules: 'new\n', build: 'new\n', aside: false, npm: ['npm ci', 'npm run build'] });
	});

	it('puts the old packages back without npm when npm ci fails (registry down)', () => {
		const old = box();
		const r = update(old, { FAIL: 'ci' });
		expect(r.exit, r.log).toBe('2');
		expect(r.head).toBe(old);
		// no second npm ci: it would need the registry that just failed
		expect(r).toMatchObject({ modules: 'old\n', build: 'old\n', aside: false, npm: ['npm ci'], running: old });
	});

	it('puts the old packages and build back when the build fails', () => {
		const old = box();
		const r = update(old, { FAIL: 'run build' });
		expect(r.exit, r.log).toBe('2');
		expect(r.head).toBe(old);
		expect(r).toMatchObject({ modules: 'old\n', build: 'old\n', aside: false, npm: ['npm ci', 'npm run build'], running: old });
	});

	// "systemctl start" leaves the running new version running.
	it('stops the new version before it puts the old one back when the new one never answers', () => {
		const old = box();
		const r = update(old, { UNHEALTHY: '1' });
		expect(r.exit, r.log).toBe('2');
		expect(r.head).toBe(old);
		expect(r.log).toContain('rolled back stage1');
		expect(r.systemctl.slice(-2)).toEqual(['systemctl stop ip-cam-master', 'systemctl start ip-cam-master']);
		expect(r).toMatchObject({ modules: 'old\n', build: 'old\n', aside: false, npm: ['npm ci', 'npm run build'], running: old });
	});

	// stage 2 deleted the packages stage 1 had put back.
	it('keeps the packages stage 1 put back when stage 2 has to run', () => {
		const old = box();
		const r = update(old, { FAIL: 'ci', START_FAILS: '1' });
		expect(r.exit, r.log).toBe('2');
		expect(r.log).toContain('rolled back stage2');
		expect(r.head).toBe(old);
		expect(r).toMatchObject({ modules: 'old\n', build: 'old\n', aside: false, npm: ['npm ci'], running: old });
	});

	// the snapshot holds no build; stage 2 kept the new one.
	it('puts the old packages and build back in stage 2 when the git reset of stage 1 fails', () => {
		const old = box();
		const r = update(old, { UNHEALTHY: '1', RESET_FAIL: '1' });
		expect(r.exit, r.log).toBe('2');
		expect(r.log).toContain('rolled back stage2');
		expect(r.head).toBe(old);
		expect(r).toMatchObject({ modules: 'old\n', build: 'old\n', aside: false, npm: ['npm ci', 'npm run build'], running: old });
	});

	// node_modules came back, the build did not; a second
	// npm ci deleted the only copy of the packages while the registry was down.
	it('never deletes packages that came back when the build stays in .update-alt', () => {
		const old = box();
		const r = update(old, { FAIL: 'ci', MV_FAIL: '1' });
		expect(r.exit, r.log).toBe('2');
		expect(r.head).toBe(old);
		// the build of the old sources, no second npm ci
		expect(r).toMatchObject({ modules: 'old\n', build: 'new\n', npm: ['npm ci', 'npm run build'], running: old });
	});

	// files replaced under a running app.
	it('changes nothing when the app does not stop', () => {
		const old = box();
		const r = update(old, { STOP_FAILS_FROM: '1' });
		expect(r.exit, r.log).toBe('1');
		expect(r.log).toContain('service did not stop, nothing changed');
		expect(r.head).toBe(old);
		expect(r).toMatchObject({ modules: 'old\n', build: 'old\n', aside: false, npm: [], running: old });
	});

	it('replaces nothing when the new version does not stop for the rollback', () => {
		const old = box();
		const r = update(old, { UNHEALTHY: '1', STOP_FAILS_FROM: '2' });
		expect(r.exit, r.log).toBe('3');
		expect(r.head).not.toBe(old);
		expect(r.npm).toEqual(['npm ci', 'npm run build']);
		expect(r.systemctl.filter((l) => l === 'systemctl start ip-cam-master')).toHaveLength(1);
		expect(r).toMatchObject({ modules: 'new\n', build: 'new\n', aside: true, running: r.head });
	});

	// a stop right after the mkdir left
	// an empty .update-alt, and every later update stopped at it.
	it('leaves no .update-alt when the updater unit is stopped right after it was made', () => {
		const old = box();
		const r = update(old, { MKDIR_SIGNAL: '1' });
		expect(r.exit, r.log).toBe('2');
		expect(r.log).toContain('ROLLBACK reason: signal');
		expect(r.head).toBe(old);
		expect(r).toMatchObject({ modules: 'old\n', build: 'old\n', aside: false, npm: [], running: old });
	});

	// stage 2 stopped the app, the
	// extract failed, and the app stayed stopped although packages and build
	// of the old version were in place.
	it('starts the app once more when both rollback stages fail', () => {
		const old = box();
		const r = update(old, { FAIL: 'ci', START_FAILS: '1', TAR_FAIL: '1' });
		expect(r.exit, r.log).toBe('3');
		expect(r.log).toContain('rollback failed');
		expect(r.log).toContain('last attempt');
		expect(r.head).toBe(old);
		expect(r.systemctl.slice(-1)).toEqual(['systemctl start ip-cam-master']);
		expect(r).toMatchObject({ modules: 'old\n', build: 'old\n', aside: false, running: old });
	});

	// the snapshot holds .env (DB_ENCRYPTION_KEY).
	it('keeps the snapshot readable only by root', () => {
		const old = box();
		writeFileSync(path.join(app, '.env'), 'DB_ENCRYPTION_KEY=0011\n');
		const r = update(old);
		expect(r.exit, r.log).toBe('0');
		const snaps = path.join(app, '.update-state', 'snapshots');
		expect(statSync(snaps).mode & 0o777).toBe(0o700);
		const files = readdirSync(snaps);
		expect(files).toEqual([`${old}.tar.gz`]);
		expect(statSync(path.join(snaps, files[0])).mode & 0o777).toBe(0o600);
	});

	it('leaves the packages alone when the fetch fails', () => {
		const old = box();
		rmSync(up, { recursive: true, force: true });
		const r = update(old);
		expect(r.exit, r.log).toBe('2');
		expect(r.head).toBe(old);
		expect(r).toMatchObject({ modules: 'old\n', build: 'old\n', aside: false, npm: [], running: old });
	});

	it('stops before anything else when an update was cut off', () => {
		const old = box();
		mkdirSync(path.join(app, '.update-alt'));
		const r = update(old);
		expect(r.exit, r.log).toBe('1');
		expect(r).toMatchObject({ stopped: false, npm: [], modules: 'old\n', aside: true, running: old });
	});

	// systemctl stop of the updater unit sends TERM to
	// bash and to npm, its child in the foreground; a second TERM may follow, or
	// the stop comes while a rollback for another reason runs.
	it.each([
		['npm ci', { SIGNAL_AT: 'ci' }, ['signal'], 'signal'],
		['npm run build', { SIGNAL_AT: 'run build' }, ['signal'], 'signal'],
		['npm ci, with a second stop during the rollback', { SIGNAL_AT: 'ci' }, ['signal', 'rollback'], 'signal'],
		['the rollback after a failed npm ci', { FAIL: 'ci' }, ['rollback'], 'npm ci failed']
	])('puts the old version back when the updater unit is stopped during %s', async (_name, env, marks, reason) => {
		const old = box();
		const r = await updateStopped(old, env, marks);
		expect(r.exit, r.log).toBe('2');
		// once, to its end: a further signal does not start it again
		expect(r.log.match(/ROLLBACK reason/g)).toHaveLength(1);
		expect(r.log).toContain(`ROLLBACK reason: ${reason}`);
		expect(r.head).toBe(old);
		expect(r.systemctl.slice(-1)).toEqual(['systemctl start ip-cam-master']);
		expect(r).toMatchObject({ modules: 'old\n', build: 'old\n', aside: false, running: old });
	}, 30000);

	it('gives the rollback of a stopped updater unit time before systemd kills it', () => {
		const unit = readFileSync(path.join(process.cwd(), 'scripts', 'update', 'ip-cam-master-updater.service'), 'utf8');
		expect(unit).toMatch(/^TimeoutStopSec=600$/m);
	});
});
