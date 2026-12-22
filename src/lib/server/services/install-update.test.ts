import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const script = readFileSync(new URL('../../../../install.sh', import.meta.url), 'utf8');

// The whole script update_vm runs on the box, with stubs for systemd and npm.
const start = script.indexOf('cd /opt/ip-cam-master', script.indexOf("<<'UPDATE_SCRIPT'"));
const section = script.slice(start, script.indexOf('\nUPDATE_SCRIPT\n', start));

// Calls go to the file $CALLS: stdout of "systemctl show" is read by the script.
const STUBS = `set -euo pipefail
systemctl() {
  # the process environment of the app is read from $ENVIRON (see update())
  if [ "$*" = "show -p MainPID --value ip-cam-master" ]; then echo 4242; return; fi
  # STOP_FAILS_FROM: from the n-th stop on the app keeps running
  if [ "$*" = "show -p ActiveState --value ip-cam-master" ]; then
    if [ -n "\${STOP_FAILS_FROM:-}" ] && [ "$(cat "$CALLS.stops" 2>/dev/null || echo 0)" -ge "$STOP_FAILS_FROM" ]; then echo active; else echo inactive; fi
    return
  fi
  echo "systemctl $*" >> "$CALLS"
  case "$1" in
    # DOWN: the app is not running at the second look
    is-active) [ -z "\${DOWN:-}" ] || return 3 ;;
    # after the stop of the update unit: the rollback waits here for a second one
    stop)
      echo $(( $(cat "$CALLS.stops" 2>/dev/null || echo 0) + 1 )) > "$CALLS.stops"
      if [ -e "$CALLS.signal" ]; then touch "$CALLS.rollback"; command sleep 1; fi
      # STOP_SIGNAL: the update unit is stopped during the first stop of the app
      if [ -n "\${STOP_SIGNAL:-}" ] && [ ! -e "$CALLS.signal" ]; then touch "$CALLS.signal"; command sleep 20; fi ;;
    # LOOP: systemd started the app again in between (it answers, then ends)
    show) n=$(cat "$CALLS.n" 2>/dev/null || echo 0); echo "$n"; [ -z "\${LOOP:-}" ] || echo $((n + 1)) > "$CALLS.n" ;;
  esac
}
# CODE: what the login page of the app answers (000: nothing); the Host
# header asked for goes to $CALLS.host
curl() {
  # /api/version: the checked-out commit (VERSION_SHA: another), DBSICK: no database
  case "$*" in *api/version*)
    printf '{"sha":"%s","shaShort":"x","dbHealthy":%s}' "\${VERSION_SHA:-$(git rev-parse HEAD)}" "$([ -n "\${DBSICK:-}" ] && echo false || echo true)"
    return ;;
  esac
  while [ $# -gt 0 ]; do [ "$1" != -H ] || echo "$2" >> "$CALLS.host"; shift; done
  printf '%s' "\${CODE:-200}"
}
sleep() { :; }
# BUSY: the in-app updater holds the deploy lock
flock() { [ -z "\${BUSY:-}" ]; }
npm() {
  echo "npm $*" >> "$CALLS"
  # SIGNAL_AT: npm runs as a child in the foreground until the test stops the
  # update unit (TERM to the process group, as systemd does)
  if [ "$*" = "\${SIGNAL_AT:-}" ]; then touch "$CALLS.signal"; command sleep 20; fi
  [ "$*" != "\${FAIL:-}" ] || return 1
  case "$1" in
    ci) mkdir -p node_modules; echo new > node_modules/mark ;;
    run) mkdir -p build; echo new > build/mark ;;
    # like npm 10 with a lock that does not match package.json (version 0.0.1)
    prune) [[ " $* " == *" --no-save "* ]] || echo rewritten > package-lock.json ;;
  esac
}
# drizzle-kit push changes the schema of the database
npx() {
  echo "npx $*" >> "$CALLS"
  echo 'new schema' > data/ip-cam-master.db; echo wal > data/ip-cam-master.db-wal
  [ "$*" != "\${FAIL:-}" ] || return 1
}
# FREE_KB: free space on the disk of data/
df() { if [ -n "\${FREE_KB:-}" ]; then printf 'Filesystem 1024-blocks Used Available Capacity Mounted\\nx 1 1 %s 1%% /\\n' "$FREE_KB"; else command df "$@"; fi; }
# MV_FAIL: the build of the old version cannot be moved back; MV_DB_FAIL: the
# restored database cannot be renamed into place
mv() {
  if [ -n "\${MV_FAIL:-}" ] && [ "$1" = .update-alt/build ]; then return 1; fi
  if [ -n "\${MV_DB_FAIL:-}" ] && [ "$1" = data/ip-cam-master.db.zurueck ]; then return 1; fi
  command mv "$@"
}
# LN_FAIL: the link that keeps the WAL of the failed version cannot be made
ln() {
  if [ -n "\${LN_FAIL:-}" ] && [ "$1" = data/ip-cam-master.db-wal ]; then return 1; fi
  command ln "$@"
}
# STAMP: the time in the name of the kept database
date() {
  if [ -n "\${STAMP:-}" ] && [ "$*" = +%Y%m%d-%H%M%S ]; then echo "$STAMP"; else command date "$@"; fi
}
# CP_FAIL: the copy of the saved database back fails (disk full)
cp() {
  case "$*" in *.update-alt/data/ip-cam-master.db*)
    for n in build node_modules; do [ ! -e ".update-alt/$n.neu" ] || echo "$n" >> "$CALLS.neu"; done
    [ -z "\${CP_FAIL:-}" ] || return 1 ;;
  esac
  if [ "$2" = /etc/systemd/system/ ]; then echo "cp $*" >> "$CALLS"; else command cp "$@"; fi
}
`;

const ALL_STEPS = [
	'systemctl stop ip-cam-master',
	'npm ci',
	'npm run build',
	'npx drizzle-kit push',
	'npm prune --omit=dev --no-save',
	'cp ip-cam-master.service /etc/systemd/system/',
	'systemctl daemon-reload',
	'systemctl start ip-cam-master',
	'systemctl show -p NRestarts --value ip-cam-master',
	'systemctl is-active --quiet ip-cam-master',
	'systemctl show -p NRestarts --value ip-cam-master'
];

describe('install.sh update', () => {
	let dir: string;
	let app: string;
	let up: string;

	beforeEach(() => {
		dir = mkdtempSync(path.join(tmpdir(), 'install-'));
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

	/** A running install of "old" whose upstream has a "new" commit. */
	function box(): string {
		const files = ['package-lock.json', 'other.txt', 'ip-cam-master.service'];
		mkdirSync(up);
		git(up, 'init', '-q', '-b', 'main');
		for (const f of files) writeFileSync(path.join(up, f), 'old\n');
		// the new version leaves this one as it is
		writeFileSync(path.join(up, 'same.txt'), 'same\n');
		git(up, 'add', '.');
		git(up, 'commit', '-qm', 'old');
		git(dir, 'clone', '-q', up, app);
		for (const f of files) writeFileSync(path.join(up, f), 'new\n');
		git(up, 'commit', '-qam', 'new');
		writeFileSync(path.join(app, '.env'), 'DB_ENCRYPTION_KEY=0011\nORIGIN=http://192.0.2.10\n');
		for (const d of ['build', 'node_modules', 'data']) mkdirSync(path.join(app, d));
		for (const d of ['build', 'node_modules']) writeFileSync(path.join(app, d, 'mark'), 'old\n');
		writeFileSync(path.join(app, 'data', 'ip-cam-master.db'), 'old schema\n');
		return git(app, 'rev-parse', 'HEAD');
	}

	function prepare(fail: string, env: Record<string, string>, origin: string | null) {
		const log = path.join(dir, 'calls');
		writeFileSync(log, '');
		const environ = path.join(dir, 'environ');
		writeFileSync(environ, `NODE_ENV=production\0PORT=80\0${origin === null ? '' : `ORIGIN=${origin}\0`}DB_ENCRYPTION_KEY=0011\0`);
		const body = section
			.replaceAll('/opt/ip-cam-master', app)
			.replaceAll('"/proc/$pid/environ"', '"$ENVIRON"')
			.replaceAll('/run/ip-cam-master-deploy.lock', path.join(dir, 'lock'));
		expect(body).toContain('"$ENVIRON"');
		expect(body).toContain(path.join(dir, 'lock'));
		return {
			log,
			args: ['-c', STUBS + body],
			opts: { cwd: app, env: { ...process.env, FAIL: fail, CALLS: log, ENVIRON: environ, ...env } }
		};
	}

	/** origin: the ORIGIN systemd gave the running app (null: none). */
	function update(fail = '', env: Record<string, string> = {}, origin: string | null = 'http://192.0.2.10') {
		const p = prepare(fail, env, origin);
		const r = spawnSync('bash', p.args, { ...p.opts, encoding: 'utf8' });
		return result(p.log, r.status, r.stderr);
	}

	/** Like update(), but the test stops the update unit (TERM to the process group) during SIGNAL_AT. */
	async function updateStopped(env: Record<string, string>, secondSignal: boolean) {
		const p = prepare('', env, 'http://192.0.2.10');
		const child = spawn('bash', p.args, { ...p.opts, detached: true });
		let err = '';
		child.stderr.on('data', (b) => (err += b));
		const done = new Promise<number | null>((res) => child.on('close', (code) => res(code)));
		const waitFor = async (f: string) => {
			for (let i = 0; i < 200 && !existsSync(f); i++) await new Promise((r) => setTimeout(r, 50));
			expect(existsSync(f), `${f} never appeared`).toBe(true);
		};
		let status: number | null;
		try {
			await waitFor(`${p.log}.signal`);
			process.kill(-child.pid!, 'SIGTERM');
			if (secondSignal) {
				await waitFor(`${p.log}.rollback`);
				process.kill(-child.pid!, 'SIGTERM');
			}
			status = await done;
		} finally {
			try {
				process.kill(-child.pid!, 'SIGKILL');
			} catch {
				/* already gone */
			}
		}
		return result(p.log, status, err);
	}

	function result(log: string, status: number | null, stderr: string) {
		const calls = readFileSync(log, 'utf8').split('\n').filter(Boolean);
		const hosts = existsSync(`${log}.host`) ? readFileSync(`${log}.host`, 'utf8').split('\n').filter(Boolean) : [];
		const read = (f: string) => (existsSync(path.join(app, f)) ? readFileSync(path.join(app, f), 'utf8') : null);
		return {
			status,
			calls,
			hosts,
			head: git(app, 'rev-parse', 'HEAD'),
			lock: read('package-lock.json'),
			build: read('build/mark'),
			modules: read('node_modules/mark'),
			db: read('data/ip-cam-master.db'),
			wal: read('data/ip-cam-master.db-wal'),
			aside: existsSync(path.join(app, '.update-alt')),
			saved: read('.update-alt/data/ip-cam-master.db'),
			stderr
		};
	}

	it('takes the new version although npm had rewritten package-lock.json', () => {
		const old = box();
		writeFileSync(path.join(app, 'package-lock.json'), 'changed here\n');
		const r = update();
		expect(r.status).toBe(0);
		expect(r.calls).toEqual(ALL_STEPS);
		// asked under the host of ORIGIN, as a browser does
		expect(r.hosts).toEqual(['Host: 192.0.2.10', 'Host: 192.0.2.10']);
		expect(r.head).not.toBe(old);
		expect(r).toMatchObject({ lock: 'new\n', build: 'new\n', modules: 'new\n', db: 'new schema\n', aside: false });
		// the check of update.sh: a changed tree stops every update from the app
		const clean = spawnSync('git', ['diff-index', '--quiet', 'HEAD', '--'], { cwd: app });
		expect(clean.status, 'tree changed after the update').toBe(0);
	});

	// Measured on a VM (probe 5): npm prune rewrote package-lock.json at the end
	// of every install and update, so the next update from the app failed with
	// "dirty tree".
	it('every npm prune keeps package-lock.json as it is', () => {
		const prunes = script.split('\n').filter((l) => /^\s*npm prune/.test(l));
		expect(prunes).toHaveLength(2);
		for (const l of prunes) expect(l).toContain('--no-save');
	});

	it('leaves the running version alone when the new one cannot be fetched', () => {
		const old = box();
		rmSync(up, { recursive: true, force: true });
		const r = update();
		expect(r.status).not.toBe(0);
		expect(r.calls).toEqual([]);
		expect(r.head).toBe(old);
	});

	// a rollback (git reset --hard) would remove the change.
	it('stops before the stop when a file of the app was changed, and keeps the change', () => {
		const old = box();
		// git pull would take the new version over it, and a failing step would
		// then reset it
		writeFileSync(path.join(app, 'same.txt'), 'changed here\n');
		const r = update();
		expect(r.status).not.toBe(0);
		expect(r.calls).toEqual([]);
		expect(r.head).toBe(old);
		expect(readFileSync(path.join(app, 'same.txt'), 'utf8')).toBe('changed here\n');
	});

	// Type=simple, "systemctl start" returns before the app runs.
	it.each([
		['does not answer', { CODE: '000' }],
		['answers with a server error', { CODE: '500' }],
		['is not running at the second look', { DOWN: '1' }],
		['was started again by systemd in between', { LOOP: '1' }]
	])('puts the old version back when the new one %s', (_name, env) => {
		const old = box();
		const r = update('', env);
		expect(r.status).not.toBe(0);
		// the rollback stops the new version first
		expect(r.calls.slice(-4)).toEqual([
			'systemctl stop ip-cam-master',
			'cp ip-cam-master.service /etc/systemd/system/',
			'systemctl daemon-reload',
			'systemctl start ip-cam-master'
		]);
		expect(r.head).toBe(old);
		expect(r).toMatchObject({ lock: 'old\n', build: 'old\n', modules: 'old\n', db: 'old schema\n', wal: null, aside: false });
	});

	// host-guard lets loopback through without ORIGIN; an app
	// without one (ensure-origin refused an open last line of .env) would pass
	// a check under 127.0.0.1 and be unusable from the network.
	it('puts the old version back when the new one got no ORIGIN', () => {
		const old = box();
		const r = update('', {}, null);
		expect(r.status).not.toBe(0);
		expect(r.hosts).toEqual([]);
		expect(r.calls.slice(-1)).toEqual(['systemctl start ip-cam-master']);
		expect(r.head).toBe(old);
		expect(r).toMatchObject({ build: 'old\n', modules: 'old\n', db: 'old schema\n', wal: null, aside: false });
	});

	it('asks under a host name set as ORIGIN, with its port', () => {
		box();
		const r = update('', {}, 'https://ipcam.lan:8443/');
		expect(r.status).toBe(0);
		expect(r.hosts).toEqual(['Host: ipcam.lan:8443', 'Host: ipcam.lan:8443']);
	});

	// /login alone says nothing about the version or the database.
	it.each([
		['reports another version', { VERSION_SHA: '0'.repeat(40) }],
		['has no working database', { DBSICK: '1' }]
	])('puts the old version and its database back when the new one %s', (_name, env) => {
		const old = box();
		const r = update('', env);
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain('/api/version');
		expect(r.head).toBe(old);
		expect(r).toMatchObject({ build: 'old\n', modules: 'old\n', db: 'old schema\n', wal: null, aside: false });
	});

	// systemctl stop of the update unit (or a shutdown) sends
	// TERM; the EXIT trap could see code 0 and skip the rollback.
	// from outside, to bash and its child npm in the foreground; a
	// second stop during the rollback must not end it.
	it.each([
		['npm ci', 'ci', false],
		['npm run build', 'run build', false],
		['npm ci, with a second stop during the rollback', 'ci', true]
	])('puts the old version back when the update unit is stopped during %s', async (_name, step, second) => {
		const old = box();
		const r = await updateStopped({ SIGNAL_AT: step }, second);
		expect(r.status, r.stderr).toBe(143);
		expect(r.stderr).toContain('Update fehlgeschlagen (Code 143)');
		expect(r.stderr).toContain('laeuft wieder');
		expect(r.calls.slice(-1)).toEqual(['systemctl start ip-cam-master']);
		expect(r.head).toBe(old);
		expect(r).toMatchObject({ build: 'old\n', modules: 'old\n', db: 'old schema\n', aside: false });
	}, 30000);

	it('gives the rollback of a stopped update unit its time before systemd kills it', () => {
		const run = /^\s*local RUN_UPDATE='([^']+)'$/m.exec(script)?.[1] ?? '';
		expect(run).toContain(' -p TimeoutStopSec=600 ');
		// the wait for the old version: at most 30 x (2 s + 1 s), the stop of the
		// app at most its 90 s, so the whole rollback stays well below 600 s
		const from = section.indexOf('restore_old() {');
		const restore = section.slice(from, section.indexOf('\n}\n', from));
		expect(restore).toContain('for _ in $(seq 1 30); do');
		expect(restore).toContain("curl -s -o /dev/null -m 2 -w '%{http_code}' http://127.0.0.1/login");
		expect(restore.split('\n').filter((l) => /\bsleep\b/.test(l))).toEqual(['    sleep 1']);
	});

	// the rollback removed the database before its copy came
	// back, and started the app when the copy failed.
	it('keeps the database and does not start the app when the saved database cannot be copied back', () => {
		const old = box();
		const r = update('prune --omit=dev --no-save', { CP_FAIL: '1' });
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain('Dienst nicht gestartet');
		// no start after the stop of the rollback
		expect(r.calls.slice(r.calls.lastIndexOf('systemctl stop ip-cam-master'))).not.toContain('systemctl start ip-cam-master');
		expect(r.calls).toContain('npx drizzle-kit push');
		expect(r.head).toBe(old);
		// the database the new version left, and the saved one, both whole
		expect(r).toMatchObject({ db: 'new schema\n', wal: 'wal\n', saved: 'old schema\n', aside: true });
		expect(existsSync(path.join(app, 'data', 'ip-cam-master.db.zurueck'))).toBe(false);
	});

	// nothing set aside yet, the rollback took the missing
	// .update-alt for a failure and left the app stopped.
	// npm ci and the build use up the room checked
	// before the stop; the new packages and build go before the database copy.
	it('removes the new packages and build before it copies the database back', () => {
		box();
		const r = update('prune --omit=dev --no-save');
		expect(r.status).not.toBe(0);
		expect(r.db, r.stderr).toBe('old schema\n');
		expect(existsSync(path.join(dir, 'calls.neu')), existsSync(path.join(dir, 'calls.neu')) ? readFileSync(path.join(dir, 'calls.neu'), 'utf8') : '').toBe(false);
	});

	// the new version may have run and written; its
	// database is kept beside the restored one, readable only by root.
	it('keeps the database of the failed version, with its WAL, as a file only root reads', () => {
		box();
		const r = update('', { DBSICK: '1' });
		expect(r.status).not.toBe(0);
		expect(r).toMatchObject({ db: 'old schema\n', wal: null, aside: false });
		const kept = readdirSync(path.join(app, 'data')).filter((f) => f.startsWith('ip-cam-master.db.fehlgeschlagen-')).sort();
		expect(kept).toHaveLength(2);
		const [db, wal] = kept;
		expect(wal).toBe(`${db}-wal`);
		expect(readFileSync(path.join(app, 'data', db), 'utf8')).toBe('new schema\n');
		expect(readFileSync(path.join(app, 'data', wal), 'utf8')).toBe('wal\n');
		for (const f of kept) expect(statSync(path.join(app, 'data', f)).mode & 0o777).toBe(0o600);
		expect(r.stderr).toContain(`data/${db}`);
	});

	// The database comes back even when a folder of the old version does not:
	// the app then stays stopped, but never without its database.
	it('puts the database back when the old build stays aside', () => {
		box();
		const r = update('', { MV_FAIL: '1', DBSICK: '1' });
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain('WIEDERHERSTELLUNG UNVOLLSTAENDIG');
		expect(r).toMatchObject({ db: 'old schema\n', wal: null, aside: true, saved: 'old schema\n' });
		// only the start of the new version, none by the rollback
		expect(r.calls.filter((c) => c === 'systemctl start ip-cam-master')).toHaveLength(1);
		expect(readdirSync(path.join(app, 'data')).filter((f) => f.includes('fehlgeschlagen-'))).toHaveLength(2);
	});

	// the WAL holds writes not yet in the database; when it
	// cannot be kept, nothing of the new database is touched.
	it('touches neither the database nor its WAL when the WAL cannot be kept', () => {
		box();
		const r = update('', { LN_FAIL: '1', DBSICK: '1' });
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain('WIEDERHERSTELLUNG UNVOLLSTAENDIG');
		expect(r).toMatchObject({ db: 'new schema\n', wal: 'wal\n', aside: true, saved: 'old schema\n' });
		expect(readdirSync(path.join(app, 'data')).sort()).toEqual(['ip-cam-master.db', 'ip-cam-master.db-wal']);
		expect(r.calls.filter((c) => c === 'systemctl start ip-cam-master')).toHaveLength(1);
	});

	// a kept database of an earlier rollback with the same
	// time in its name stays as it is.
	it('never overwrites the database kept by an earlier rollback', () => {
		box();
		const earlier = path.join(app, 'data', 'ip-cam-master.db.fehlgeschlagen-20261214-120000');
		writeFileSync(earlier, 'earlier\n');
		writeFileSync(`${earlier}-wal`, 'earlier wal\n');
		const r = update('', { DBSICK: '1', STAMP: '20261214-120000' });
		expect(r).toMatchObject({ db: 'old schema\n', wal: null, aside: false });
		expect(readFileSync(earlier, 'utf8')).toBe('earlier\n');
		expect(readFileSync(`${earlier}-wal`, 'utf8')).toBe('earlier wal\n');
		const kept = readdirSync(path.join(app, 'data')).filter((f) => f.startsWith('ip-cam-master.db.fehlgeschlagen-')).sort();
		expect(kept).toHaveLength(4);
		const mine = kept.filter((f) => !f.startsWith('ip-cam-master.db.fehlgeschlagen-20261214-120000-wal') && f !== 'ip-cam-master.db.fehlgeschlagen-20261214-120000');
		expect(mine.map((f) => readFileSync(path.join(app, 'data', f), 'utf8')).sort()).toEqual(['new schema\n', 'wal\n']);
	});

	// the database is never missing, also when the restored
	// copy cannot be renamed into place.
	it('leaves a database in place when the restored one cannot be renamed into place', () => {
		box();
		const r = update('', { MV_DB_FAIL: '1', DBSICK: '1' });
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain('WIEDERHERSTELLUNG UNVOLLSTAENDIG');
		expect(r.db).toBe('new schema\n');
		const kept = readdirSync(path.join(app, 'data')).filter((f) => f.startsWith('ip-cam-master.db.fehlgeschlagen-')).sort();
		expect(kept.map((f) => readFileSync(path.join(app, 'data', f), 'utf8'))).toEqual(['new schema\n', 'wal\n']);
		expect(r.calls.filter((c) => c === 'systemctl start ip-cam-master')).toHaveLength(1);
	});

	// the copy of the database is for root only.
	it('sets the old version aside in a folder only root opens', () => {
		box();
		const r = update('', { CP_FAIL: '1', DBSICK: '1' });
		expect(r.aside).toBe(true);
		expect(statSync(path.join(app, '.update-alt')).mode & 0o777).toBe(0o700);
	});

	// a second signal right after the first must not
	// end the rollback before it ignores signals.
	it('ignores further signals from the first one on', () => {
		expect(section).toContain(`trap 'trap "" TERM INT HUP; exit 143' TERM INT HUP`);
	});

	it('starts the old version again when the update unit is stopped before anything was set aside', async () => {
		const old = box();
		const r = await updateStopped({ STOP_SIGNAL: '1' }, false);
		expect(r.status, r.stderr).toBe(143);
		expect(r.stderr).toContain('laeuft wieder');
		expect(r.calls.slice(-1)).toEqual(['systemctl start ip-cam-master']);
		expect(r.head).toBe(old);
		expect(r).toMatchObject({ build: 'old\n', modules: 'old\n', db: 'old schema\n', aside: false });
	}, 30000);

	// files and database replaced under a running app.
	it('changes nothing when the app does not stop, and keeps the running version', () => {
		const old = box();
		const r = update('', { STOP_FAILS_FROM: '1' });
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain('laeuft weiter mit der vorigen Fassung');
		expect(r.calls).toEqual(['systemctl stop ip-cam-master', 'systemctl stop ip-cam-master']);
		expect(r.head).toBe(old);
		expect(r).toMatchObject({ build: 'old\n', modules: 'old\n', db: 'old schema\n', aside: false });
	});

	it('replaces nothing when the new version does not stop for the rollback', () => {
		const old = box();
		const r = update('run build', { STOP_FAILS_FROM: '2' });
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain('WIEDERHERSTELLUNG NICHT MOEGLICH');
		expect(r.calls.slice(-1)).toEqual(['systemctl stop ip-cam-master']);
		expect(r.head).not.toBe(old);
		// all of the old version still in .update-alt
		expect(r).toMatchObject({ modules: 'new\n', saved: 'old schema\n', aside: true });
		expect(readFileSync(path.join(app, '.update-alt', 'build', 'mark'), 'utf8')).toBe('old\n');
	});

	// npm ci failed (registry down), the database was never
	// touched, but its copy back failed on a full disk and kept the app stopped.
	it('starts the old version without copying the database back when the database was not touched', () => {
		const old = box();
		const r = update('ci', { CP_FAIL: '1' });
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain('laeuft wieder');
		expect(r.calls.slice(-1)).toEqual(['systemctl start ip-cam-master']);
		expect(r.head).toBe(old);
		expect(r).toMatchObject({ build: 'old\n', modules: 'old\n', db: 'old schema\n', aside: false });
	});

	it('stops before anything else when the disk has no room for both copies of the database', () => {
		const old = box();
		const r = update('', { FREE_KB: '1000' });
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain('zu wenig Platz');
		expect(r.calls).toEqual([]);
		expect(r.head).toBe(old);
		expect(r).toMatchObject({ build: 'old\n', modules: 'old\n', aside: false });
	});

	// both could pass the check for .update-alt.
	it('stops before anything else while the in-app updater holds the deploy lock', () => {
		const old = box();
		const r = update('', { BUSY: '1' });
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain('anderes Update');
		expect(r.calls).toEqual([]);
		expect(r.head).toBe(old);
		expect(r).toMatchObject({ build: 'old\n', modules: 'old\n', aside: false });
	});

	it('says so when the old version does not answer after the rollback', () => {
		box();
		const r = update('', { CODE: '000' });
		expect(r.stderr).toContain('antwortet aber nicht');
		expect(r.stderr).not.toContain('laeuft wieder');
	});

	// a dropped SSH connection must not end the update halfway.
	it('runs the update on the box as a systemd unit from a file, and fails when it fails', () => {
		const run = /^\s*local RUN_UPDATE='([^']+)'$/m.exec(script)?.[1] ?? '';
		expect(run).toMatch(/^systemd-run --unit=ip-cam-master-install-update --collect --wait /);
		expect(run).toContain('bash @FILE@; rc=$?; rm -f @FILE@;');
		expect(run).toMatch(/exit \$rc$/);
		expect(script).toMatch(/"\$\{RUN_UPDATE\/\/@FILE@\/\$UPD_FILE\}" \\\n\s+\|\| error_exit /);
		// no ORIGIN written by the installer any more: ensure-origin.ts does it, checked
		expect(section).not.toMatch(/>>\s*\.env/);
	});

	// a second installer cut the shared file short; the first
	// then ran a script that stopped the app and ended with code 0.
	describe('upload of the update script', () => {
		const upload = /^\s*"(umask 077 && [^"]*cat > \$UPD_FILE\.part [^"]+)" <<'UPDATE_SCRIPT' \\\n\s+\|\| error_exit /m.exec(script)?.[1] ?? '';
		const end = /^\s*local UPD_END='([^']+)'$/m.exec(script)?.[1] ?? '';
		const bodyStart = script.indexOf('\n', script.indexOf('|| error_exit "Update-Skript kam nicht')) + 1;
		const full = script.slice(bodyStart, script.indexOf('\nUPDATE_SCRIPT\n', bodyStart) + 1);

		function send(input: string) {
			const file = path.join(dir, 'upd.sh');
			// the command string as install.sh builds it, run by the remote shell;
			// /root is the test folder
			expect(upload).toContain("find /root -maxdepth 1 -name 'ip-cam-master-install-update.*' ");
			const cmd = upload.replace('find /root ', `find ${dir} `).replaceAll("'ip-cam-master-install-update.*'", "'upd*'");
			const r = spawnSync('bash', ['-c', `UPD_FILE='${file}'\nUPD_END='${end}'\nbash -c "${cmd}"`], { input, encoding: 'utf8' });
			return { status: r.status, file: existsSync(file) ? readFileSync(file, 'utf8') : null, part: existsSync(`${file}.part`) };
		}

		// files of runs whose SSH session broke off
		it('removes update files older than a day, not newer ones', () => {
			const stale = path.join(dir, 'upd.1.1.sh');
			const fresh = path.join(dir, 'upd.2.2.sh.part');
			writeFileSync(stale, 'x');
			writeFileSync(fresh, 'x');
			const day = Date.now() / 1000 - 25 * 3600;
			utimesSync(stale, day, day);
			expect(send(full).status).toBe(0);
			expect([existsSync(stale), existsSync(fresh)]).toEqual([false, true]);
		});

		it('the started script removes its own file first', () => {
			expect(full.split('\n').slice(0, 3)).toEqual(['set -euo pipefail', expect.stringMatching(/^#/), 'rm -f -- "$0"']);
			const file = path.join(dir, 'kopf.sh');
			writeFileSync(file, full.split('\n').slice(0, 3).join('\n') + '\n');
			expect(spawnSync('bash', [file]).status).toBe(0);
			expect(existsSync(file)).toBe(false);
		});

		it('each run has its own file, which is started and removed', () => {
			expect(script).toMatch(/^\s*local UPD_FILE="\/root\/ip-cam-master-install-update\.\$\$\.\$\(date \+%s\)\.sh"$/m);
			expect(end).toBe('# ip-cam-master-install-update vollstaendig');
			expect(full.endsWith(`\n${end}\n`)).toBe(true);
			expect(full.startsWith('set -euo pipefail\n')).toBe(true);
		});

		it('keeps a script that arrived whole', () => {
			expect(send(full)).toEqual({ status: 0, file: full, part: false });
		});

		it.each([
			['after the stop', full.slice(0, full.indexOf('systemctl stop ip-cam-master || true\n') + 37)],
			['without its last line', full.slice(0, full.lastIndexOf(end))],
			['empty', '']
		])('never keeps a script cut off %s', (_name, input) => {
			expect(input.length).toBeLessThan(full.length);
			const r = send(input);
			expect(r).toEqual({ status: 1, file: null, part: false });
		});
	});

	// set -e ended the update after the stop; the service stayed
	// stopped (Restart=on-failure does not undo a stop by systemctl).
	it.each(['ci', 'run build', 'drizzle-kit push', 'prune --omit=dev --no-save'])(
		'puts the old version back and starts it when "%s" fails',
		(step) => {
			const old = box();
			const r = update(step);
			expect(r.status).not.toBe(0);
			expect(r.calls[0]).toBe('systemctl stop ip-cam-master');
			expect(r.calls.slice(-1)).toEqual(['systemctl start ip-cam-master']);
			expect(r.head).toBe(old);
			expect(r).toMatchObject({ lock: 'old\n', build: 'old\n', modules: 'old\n', db: 'old schema\n', wal: null, aside: false });
		}
	);

	it('stops before anything else when an update was cut off', () => {
		const old = box();
		mkdirSync(path.join(app, '.update-alt'));
		const r = update();
		expect(r.status).not.toBe(0);
		expect(r.calls).toEqual([]);
		expect(r.head).toBe(old);
	});

	it('never installs with "npm install", which changes the working tree the updater checks', () => {
		const lines = script.split('\n').map((l) => l.trim());
		expect(lines.filter((l) => l.startsWith('npm install'))).toEqual([]);
		expect(lines.filter((l) => l === 'npm ci')).toHaveLength(2);
	});
});
