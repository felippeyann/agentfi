/**
 * src/local-tools.ts: every anvil started through spawnAnvil() keeps the states it persists in its own folder, removed
 * when that anvil (or the process that started it) ends; an explicit configuration wins; one run never removes
 * another's folder; a killed run's folder is found as an orphan only once its owner and its anvil are gone.
 * Real anvils (they mine past anvil's in-memory window so states land on disk); each on a free port.
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, describe, it } from 'node:test';
import { ANVIL_CACHE_MARKER, anvilCacheArgs, anvilCacheRoot, hostIdentity, listAnvilCacheOrphans, removeAnvilCaches, spawnAnvil } from '../src/local-tools.js';
import { freePort } from './fixtures/free-port.js';

const PKG = join(dirname(fileURLToPath(import.meta.url)), '..');
const CHILD = join('test', 'fixtures', 'anvil-cache-child.ts');
/** The default root, written out independently of the code: <tmpdir>/agentfi-anvil, per user on POSIX. */
const DEFAULT_ROOT = join(tmpdir(), typeof process.getuid === 'function' ? `agentfi-anvil-${process.getuid()}` : 'agentfi-anvil');
const states = (dir: string) => (existsSync(dir) ? readdirSync(dir).filter((f) => f.startsWith('anvil-state-')) : []);
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
async function until(cond: () => boolean, ms = 10_000): Promise<boolean> {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 100))) if (cond()) return true;
  return cond();
}

/** Every fixture process started here; any still running when the file ends (a failed assertion) is stopped. */
const started: ChildProcess[] = [];
after(() => started.forEach((c) => c.exitCode === null && c.signalCode === null && c.kill()));

/** Runs the fixture; resolves with its first JSON line (the folder and the anvil pid) and its exit. */
function child(mode: string, env: NodeJS.ProcessEnv, port: number, holdMs = 0) {
  const c = spawn(process.execPath, ['--import', 'tsx', CHILD, String(port), mode, String(holdMs)], { cwd: PKG, env, stdio: ['ignore', 'pipe', 'pipe'] });
  started.push(c);
  let out = '';
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null; out: string }>((r) => c.on('exit', (code, signal) => r({ code, signal, out })));
  const ready = new Promise<{ dir: string; anvilPid: number }>((res, rej) => {
    c.stdout!.on('data', (d) => {
      out += d;
      const line = out.split('\n').find((l) => l.startsWith('{'));
      if (line) res(JSON.parse(line) as { dir: string; anvilPid: number });
    });
    c.stderr!.on('data', (d) => (out += d));
    void exited.then(() => rej(new Error(`fixture ended before its anvil was ready: ${out}`)));
  });
  return { c, ready, exited };
}

describe('anvilCacheArgs: by default a fresh folder per anvil; AGENTFI_ANVIL_CACHE and explicit arguments are respected', () => {
  it('unset: a distinct --cache-path folder per anvil under <tmpdir>/agentfi-anvil (POSIX: agentfi-anvil-<uid>), with the marker; removeAnvilCaches removes only those', () => {
    const env = {};
    const root = anvilCacheRoot(env);
    assert.equal(root, DEFAULT_ROOT);
    const a = anvilCacheArgs(env);
    const b = anvilCacheArgs(env);
    assert.equal(a[0], '--cache-path');
    assert.equal(dirname(a[1]!), root);
    assert.match(basename(a[1]!), new RegExp(`^anvil-${process.pid}-`));
    assert.notEqual(a[1], b[1]);
    assert.ok(existsSync(join(a[1]!, ANVIL_CACHE_MARKER)));
    // Someone else's folders in the same root: one with a marker (another run), one without. Never touched.
    const other = mkdtempSync(join(root, 'anvil-other-'));
    writeFileSync(join(other, ANVIL_CACHE_MARKER), JSON.stringify({ tool: 'agentfi-anvil-cache', ownerPid: process.pid, anvilPid: null, createdAt: '' }));
    const foreign = mkdtempSync(join(root, 'anvil-state-'));
    writeFileSync(join(a[1]!, '0xstate.json'), '{}');
    assert.deepEqual(removeAnvilCaches(), []);
    assert.equal(existsSync(a[1]!) || existsSync(b[1]!), false, 'own folders removed');
    assert.ok(existsSync(other) && existsSync(foreign), "another run's folders stay");
    assert.ok(existsSync(root), 'the root stays');
    rmSync(other, { recursive: true });
    rmSync(foreign, { recursive: true });
  });

  it('AGENTFI_ANVIL_CACHE set: the folders go under it (as before); blank means unset', () => {
    const root = mkdtempSync(join(tmpdir(), 'anvil-cache-'));
    const a = anvilCacheArgs({ AGENTFI_ANVIL_CACHE: root });
    assert.equal(dirname(a[1]!), root);
    assert.equal(dirname(anvilCacheArgs({ AGENTFI_ANVIL_CACHE: '  ' })[1]!), DEFAULT_ROOT);
    assert.deepEqual(removeAnvilCaches(), []);
    assert.deepEqual(readdirSync(root), [], "own folders removed; the root (the task's) stays");
    rmSync(root, { recursive: true });
  });

  it('an explicit --cache-path or --prune-history in the anvil arguments wins: no folder, no extra argument', () => {
    const root = mkdtempSync(join(tmpdir(), 'anvil-cache-explicit-'));
    for (const args of [['--cache-path', 'x'], ['--cache-path=x'], ['--prune-history'], ['--prune-history=10'], ['--max-persisted-states', '0'], ['--max-persisted-states=0']]) {
      assert.deepEqual(anvilCacheArgs({ AGENTFI_ANVIL_CACHE: root }, args), [], args.join(' '));
    }
    assert.deepEqual(readdirSync(root), []);
    rmSync(root, { recursive: true });
  });
});

describe('spawnAnvil: the folder goes when the anvil or its process ends', { timeout: 180_000 }, () => {
  it('normal end: anvil persisted states in its own folder; stopping it removes the folder', async () => {
    const root = mkdtempSync(join(tmpdir(), 'anvil-cache-normal-'));
    const port = await freePort();
    const r = child('normal', { ...process.env, AGENTFI_ANVIL_CACHE: root }, port);
    const { dir } = await r.ready;
    assert.equal(dirname(dir), root);
    assert.ok(states(dir).length > 0, 'states were on disk, in the own folder');
    const end = await r.exited;
    assert.equal(end.code, 0, end.out);
    assert.deepEqual(readdirSync(root), []);
    rmSync(root, { recursive: true });
  });

  it('anvil fails to start (bad argument, missing binary): the folder is removed', async () => {
    const root = mkdtempSync(join(tmpdir(), 'anvil-cache-fail-'));
    const env = { ...process.env, AGENTFI_ANVIL_CACHE: root };
    const bad = spawnAnvil(['--no-such-flag'], { env });
    const code = await new Promise((r) => bad.once('exit', r));
    assert.notEqual(code, 0);
    const missing = spawnAnvil(['--silent'], { env, bin: join(root, 'no-anvil.exe') });
    await new Promise((r) => missing.once('error', r));
    assert.ok(await until(() => readdirSync(root).length === 0), String(readdirSync(root)));
    rmSync(root, { recursive: true });
  });

  for (const mode of ['exit', 'throw', 'sigint', 'sighup'] as const) {
    it(`the process ends (${mode}) with its anvil still running: the exit / signal hook stops the anvil and removes the folder`, async () => {
      const root = mkdtempSync(join(tmpdir(), `anvil-cache-${mode}-`));
      const r = child(mode, { ...process.env, AGENTFI_ANVIL_CACHE: root }, await freePort());
      const { dir, anvilPid } = await r.ready;
      assert.ok(states(dir).length > 0);
      const end = await r.exited;
      assert.notEqual(end.code, 99, 'the signal ended the process');
      if (mode.startsWith('sig')) {
        assert.doesNotMatch(end.out, /ENOSYS|Uncaught|Error/, 'ended by the signal, not by an exception');
        // Windows: SIGINT raised again ends the process at once (TerminateProcess); SIGHUP cannot be raised, so 128 + 1.
        if (process.platform === 'win32' && mode === 'sighup') assert.equal(end.code, 129, end.out);
      }
      assert.ok(await until(() => !alive(anvilPid)), 'the anvil was stopped');
      assert.deepEqual(readdirSync(root), [], end.out);
      rmSync(root, { recursive: true });
    });
  }

  it('killed from outside (SIGTERM, SIGKILL, taskkill /F): an orphan only once its owner and its anvil are gone; listed, and removed only on request; a live run beside it is untouched', async () => {
    const root = mkdtempSync(join(tmpdir(), 'anvil-cache-kill-'));
    const env = { ...process.env, AGENTFI_ANVIL_CACHE: root };
    // A run that stays alive in the same root the whole time: never listed, never removed.
    const bystander = child('hold', env, await freePort());
    const running = await bystander.ready;
    const ways = process.platform === 'win32' ? (['SIGTERM', 'SIGKILL', 'taskkill'] as const) : (['SIGTERM', 'SIGKILL'] as const);
    for (const signal of ways) {
      const r = child('hold', env, await freePort());
      const { dir, anvilPid } = await r.ready;
      assert.ok(!listAnvilCacheOrphans(root).includes(dir), 'owner alive: not an orphan');
      if (signal === 'taskkill') assert.equal(spawnSync('taskkill', ['/F', '/PID', String(r.c.pid)]).status, 0);
      else r.c.kill(signal);
      await r.exited;
      if (process.platform !== 'win32' && signal === 'SIGTERM') {
        // POSIX: SIGTERM reaches the handler, which stops the anvil and removes the folder.
        assert.ok(await until(() => !existsSync(dir)), 'SIGTERM handled');
        continue;
      }
      // Windows (any signal from outside is TerminateProcess) and SIGKILL: no code runs, the folder stays behind.
      assert.ok(existsSync(dir) && states(dir).length > 0, 'the folder is left behind');
      if (process.platform === 'win32') {
        // libuv puts node's children in a job object closed with node: the anvil goes with its owner.
        assert.ok(await until(() => !alive(anvilPid)), 'on Windows the anvil dies with its owner');
      } else if (alive(anvilPid)) {
        // POSIX SIGKILL: the anvil outlives its owner, and its folder is not an orphan while it runs.
        assert.ok(!listAnvilCacheOrphans(root).includes(dir), 'anvil alive: not an orphan');
        process.kill(anvilPid);
        assert.ok(await until(() => !alive(anvilPid)));
      }
      assert.ok(listAnvilCacheOrphans(root).includes(dir), 'owner and anvil gone: an orphan');
    }
    // Markers from another host, platform or pid namespace (WSL, a container, another machine sharing the root), or
    // without those fields, are never orphans even with dead pids: their pids cannot be checked from here.
    const here = hostIdentity();
    const dead = { tool: 'agentfi-anvil-cache', ownerPid: 2_147_483_000, anvilPid: null, createdAt: '' };
    const foreign: Record<string, object> = {
      'other-host': { ...dead, ...here, host: here.host + '-x' },
      'other-platform': { ...dead, ...here, platform: here.platform === 'win32' ? 'linux' : 'win32' },
      'other-pidns': { ...dead, ...here, pidNs: 'pid:[1]' },
      'no-host-fields': dead,
    };
    for (const [name, m] of Object.entries(foreign)) {
      mkdirSync(join(root, name));
      writeFileSync(join(root, name, ANVIL_CACHE_MARKER), JSON.stringify(m));
    }
    mkdirSync(join(root, 'same-host'));
    writeFileSync(join(root, 'same-host', ANVIL_CACHE_MARKER), JSON.stringify({ ...dead, ...here }));
    const byHost = listAnvilCacheOrphans(root);
    for (const name of Object.keys(foreign)) assert.ok(!byHost.includes(join(root, name)), name);
    assert.ok(byHost.includes(join(root, 'same-host')), 'same host, dead pids: an orphan');
    // A folder without the marker, and one whose marker names a live owner, are never orphans.
    mkdirSync(join(root, 'not-ours'));
    const live = join(root, 'live');
    mkdirSync(live);
    writeFileSync(join(live, ANVIL_CACHE_MARKER), JSON.stringify({ tool: 'agentfi-anvil-cache', ...hostIdentity(), ownerPid: process.pid, anvilPid: null, createdAt: '' }));
    const listed = listAnvilCacheOrphans(root);
    assert.ok(!listed.includes(join(root, 'not-ours')) && !listed.includes(live));
    const dry = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/anvil-cache-orphans.mjs', '--root', root], { cwd: PKG, encoding: 'utf8' });
    assert.equal(dry.status, 0, dry.stderr);
    for (const d of listed) assert.ok(existsSync(d), 'listing removes nothing');
    assert.ok(!listed.includes(running.dir), 'the live run is not an orphan');
    const del = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/anvil-cache-orphans.mjs', '--root', root, '--delete'], { cwd: PKG, encoding: 'utf8' });
    assert.equal(del.status, 0, del.stdout + del.stderr);
    assert.ok(states(running.dir).length > 0 && alive(running.anvilPid), 'the live run kept its folder and its anvil');
    assert.deepEqual(readdirSync(root).filter((d) => d !== basename(running.dir)).sort(), ['live', 'no-host-fields', 'not-ours', 'other-host', 'other-pidns', 'other-platform']);
    bystander.c.kill();
    await bystander.exited;
    if (process.platform !== 'win32') assert.ok(await until(() => !existsSync(running.dir)), 'POSIX: SIGTERM handled');
    else for (const d of listAnvilCacheOrphans(root)) rmSync(d, { recursive: true }); // Windows: TerminateProcess left it
    rmSync(root, { recursive: true });
  });

  it('concurrent runs on one root: each removes its own folder only, the others keep theirs until they end', async () => {
    const root = mkdtempSync(join(tmpdir(), 'anvil-cache-conc-'));
    const env = { ...process.env, AGENTFI_ANVIL_CACHE: root };
    const runs: ReturnType<typeof child>[] = [];
    for (const hold of [0, 2_000, 4_000, 6_000]) runs.push(child('normal', env, await freePort(), hold));
    const ready = await Promise.all(runs.map((r) => r.ready));
    assert.equal(new Set(ready.map((x) => x.dir)).size, 4, 'four distinct folders');
    const first = await runs[0]!.exited;
    assert.equal(first.code, 0, first.out);
    assert.equal(existsSync(ready[0]!.dir), false, 'the first removed its own');
    const stillRunning = ready.slice(1).filter((_, i) => runs[i + 1]!.c.exitCode === null);
    assert.ok(stillRunning.length > 0);
    for (const x of stillRunning) assert.ok(states(x.dir).length > 0, `${x.dir} untouched while its run goes on`);
    for (const r of runs) assert.equal((await r.exited).code, 0);
    assert.deepEqual(readdirSync(root), []);
    rmSync(root, { recursive: true });
  });
});

