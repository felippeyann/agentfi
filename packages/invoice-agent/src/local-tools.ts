/**
 * What the local demos, fixtures and tests need from the machine: the Foundry binaries, and a port nobody else uses.
 *
 * foundryBin('anvil' | 'forge' | 'cast'): `ANVIL_PATH` / `FORGE_PATH` / `CAST_PATH` first (an explicit binary, e.g. a
 * pinned version), then the first match on PATH, then ~/.foundry/bin (foundryup's default), else the bare name (spawn
 * then fails with ENOENT, which names it). PATH comes before ~/.foundry/bin so that the binary the shell would run is
 * the one used (a machine where ~/.foundry/bin is blocked or stale can put another version first).
 */
import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { constants as osConstants, homedir, hostname, tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';

export type FoundryTool = 'anvil' | 'forge' | 'cast';

export function foundryBin(name: FoundryTool, env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env[`${name.toUpperCase()}_PATH`]?.trim();
  if (explicit) {
    if (!existsSync(explicit)) throw new Error(`${name.toUpperCase()}_PATH=${explicit}: no such file`);
    return explicit;
  }
  const exe = process.platform === 'win32' ? `${name}.exe` : name;
  for (const dir of (env['PATH'] ?? env['Path'] ?? '').split(delimiter)) {
    if (!dir) continue;
    const p = join(dir.replace(/^"(.*)"$/, '$1'), exe);
    if (existsSync(p)) return p;
  }
  const home = join(homedir(), '.foundry', 'bin', exe);
  return existsSync(home) ? home : exe;
}

/*
 * Where an anvil started here keeps the states it persists to disk, and who removes them.
 *
 * Anvil 1.7.1 keeps the last states in memory and, past that window (a few hundred blocks), writes the older ones to
 * `<cache path>/anvil-state-<date>-<random>/`; the cache path defaults to ~/.foundry/anvil/tmp, shared by every anvil
 * on the machine. Anvil removes that folder only on a clean shutdown, and `child.kill()` on Windows is a forced
 * termination, so every long enough run left its folder behind (259 folders, 38.5 GiB in a day on the dev machine).
 *
 * By default every anvil started through spawnAnvil() / anvilCacheArgs() gets its own `--cache-path`: a fresh folder
 * (mkdtemp) under <os tmpdir>/agentfi-anvil, or under `AGENTFI_ANVIL_CACHE=<dir>` when that is set. The folder holds a
 * marker (ANVIL_CACHE_MARKER: the owning Node pid, then the anvil pid) and is removed when that anvil exits, and as a
 * fallback when this process exits or gets SIGINT / SIGTERM / SIGHUP. Only folders this process created are ever
 * removed: nothing is matched by prefix, and an anvil started through here never writes to ~/.foundry/anvil/tmp (an
 * anvil started by hand still does). An explicit `--cache-path`, `--prune-history` or `--max-persisted-states 0`
 * in the anvil's own arguments wins: no folder is created and nothing is removed.
 *
 * A process killed without a chance to run code (SIGKILL, TerminateProcess, a crash of node itself) leaves its folder
 * behind (now under the root above, with the marker; a process killed between mkdtemp and the marker leaves a folder
 * without it, which is never listed): listAnvilCacheOrphans() finds the folders that carry the marker, were written
 * on this host, platform and pid namespace, and whose owner and anvil are both gone;
 * `node --import tsx scripts/anvil-cache-orphans.mjs` lists them, and removes them only with `--delete`.
 */
export const ANVIL_CACHE_MARKER = 'agentfi-anvil-cache.json';
const MARKER_TOOL = 'agentfi-anvil-cache';

/**
 * The folder the per-anvil cache folders go to: `AGENTFI_ANVIL_CACHE` when set (not blank), else <tmpdir>/agentfi-anvil
 * (on POSIX <tmpdir>/agentfi-anvil-<uid>, so that two users of one machine do not share it).
 */
export function anvilCacheRoot(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env['AGENTFI_ANVIL_CACHE']?.trim();
  if (explicit) return resolve(explicit);
  return join(tmpdir(), typeof process.getuid === 'function' ? `agentfi-anvil-${process.getuid()}` : 'agentfi-anvil');
}

/** Creates the root if needed; refuses a root that is a symbolic link (or junction) or not a directory. */
function ensureRoot(root: string): void {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const st = lstatSync(root);
  if (st.isSymbolicLink() || !st.isDirectory()) throw new Error(`anvil cache root ${root} is not a plain directory; refusing to use it`);
}

/** Where the marker was written: two processes can only compare pids when these three match. */
interface HostId { host: string; platform: string; pidNs: string | null }
function pidNamespace(): string | null {
  try {
    return readlinkSync('/proc/self/ns/pid'); // Linux (WSL, containers): e.g. pid:[4026531836]
  } catch {
    return null;
  }
}
export function hostIdentity(): HostId {
  return { host: hostname(), platform: process.platform, pidNs: pidNamespace() };
}

interface Marker extends Partial<HostId> { tool: string; ownerPid: number; anvilPid: number | null; createdAt: string }
const ownCaches = new Map<string, ChildProcess | null>();
let hooksInstalled = false;

function writeMarker(dir: string, anvilPid: number | null): void {
  const m: Marker = { tool: MARKER_TOOL, ...hostIdentity(), ownerPid: process.pid, anvilPid, createdAt: new Date().toISOString() };
  writeFileSync(join(dir, ANVIL_CACHE_MARKER), JSON.stringify(m));
}

function removeOne(dir: string): boolean {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    ownCaches.delete(dir);
    return true;
  } catch {
    return false;
  }
}

function onSignal(signal: NodeJS.Signals): void {
  removeAnvilCaches();
  // Keep the signal's usual effect: when nobody else handles it, stop listening and raise it again. Where the
  // platform cannot raise it (SIGHUP on Windows: ENOSYS), end the way the signal would: 128 + its number.
  if (process.listenerCount(signal) === 1) {
    for (const s of SIGNALS) process.removeListener(s, onSignal);
    try {
      process.kill(process.pid, signal);
    } catch {
      process.exit(128 + (osConstants.signals[signal] ?? 0));
    }
  }
}
const SIGNALS: NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP'];

function installHooks(): void {
  if (hooksInstalled) return;
  hooksInstalled = true;
  process.once('exit', () => void removeAnvilCaches());
  for (const s of SIGNALS) process.on(s, onSignal);
}

/** Whether the anvil arguments already say where (or whether) states are persisted. */
function explicitStateConfig(args: readonly string[]): boolean {
  return args.some((a, i) =>
    a === '--cache-path' || a.startsWith('--cache-path=') || a === '--prune-history' || a.startsWith('--prune-history=') ||
    a === '--max-persisted-states=0' || (a === '--max-persisted-states' && args[i + 1] === '0'));
}

/**
 * `--cache-path <a new folder of this process>`, or nothing when `anvilArgs` already carry `--cache-path` /
 * `--prune-history` / `--max-persisted-states 0`. The folder is removed by removeAnvilCaches() (on exit, on SIGINT / SIGTERM / SIGHUP) or, through
 * spawnAnvil(), as soon as that anvil exits.
 */
export function anvilCacheArgs(env: NodeJS.ProcessEnv = process.env, anvilArgs: readonly string[] = []): string[] {
  if (explicitStateConfig(anvilArgs)) return [];
  const root = anvilCacheRoot(env);
  ensureRoot(root);
  const dir = mkdtempSync(join(root, `anvil-${process.pid}-`));
  writeMarker(dir, null);
  ownCaches.set(dir, null);
  installHooks();
  return ['--cache-path', dir];
}

/**
 * Starts anvil (foundryBin('anvil'), or `opts.bin`) with `args` plus its own cache folder (anvilCacheArgs), removed
 * when that anvil exits. The one entry point the demos, fixtures, tests and scripts use to start an anvil. Never
 * detached: on Windows that keeps the anvil in node's job object, so it dies with the process that started it.
 */
export function spawnAnvil(args: readonly string[], opts: { bin?: string; env?: NodeJS.ProcessEnv; spawn?: SpawnOptions } = {}): ChildProcess {
  const env = opts.env ?? process.env;
  const cache = anvilCacheArgs(env, args);
  const child = spawn(opts.bin ?? foundryBin('anvil', env), [...args, ...cache], { stdio: 'ignore', ...opts.spawn, detached: false });
  const dir = cache[1];
  if (dir) {
    ownCaches.set(dir, child);
    if (child.pid !== undefined) writeMarker(dir, child.pid);
    const done = () => void removeOne(dir);
    child.once('exit', done);
    child.once('error', done);
  }
  return child;
}

/**
 * Stops the anvils spawnAnvil() started that are still running and removes every cache folder this process created
 * (best effort). Runs on exit and on SIGINT / SIGTERM / SIGHUP; exported for tests. Returns the folders left.
 */
export function removeAnvilCaches(): string[] {
  const left: string[] = [];
  for (const [dir, child] of [...ownCaches]) {
    if (child && child.exitCode === null && child.signalCode === null) child.kill();
    if (!removeOne(dir)) left.push(dir);
  }
  return left;
}

function alive(pid: number | null): boolean {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Cache folders under `root` left by a process that could not clean up (SIGKILL, a forced termination): only the
 * direct subfolders that carry this tool's marker written on this host, platform and pid namespace (hostIdentity()),
 * whose owning Node process and anvil are both gone, and that this process did not create. Anything else (no marker,
 * an unreadable marker, a marker from another host / WSL / container or without the host fields, a live pid) is left
 * alone. Within one pid space a reused pid only makes a folder look alive, never orphaned; two pid spaces that share
 * a root and report the same host, platform and namespace are not told apart. Lists; removing is the caller's choice.
 */
export function listAnvilCacheOrphans(root: string = anvilCacheRoot()): string[] {
  if (!existsSync(root)) return [];
  const out: string[] = [];
  for (const e of readdirSync(root, { withFileTypes: true })) {
    if (!e.isDirectory() || e.isSymbolicLink()) continue;
    const dir = join(root, e.name);
    if (ownCaches.has(dir)) continue;
    let m: Marker;
    try {
      m = JSON.parse(readFileSync(join(dir, ANVIL_CACHE_MARKER), 'utf8')) as Marker;
    } catch {
      continue;
    }
    if (m.tool !== MARKER_TOOL || !Number.isInteger(m.ownerPid)) continue;
    const here = hostIdentity();
    if (m.host !== here.host || m.platform !== here.platform || (m.pidNs ?? null) !== here.pidNs) continue;
    if (alive(m.ownerPid) || alive(m.anvilPid)) continue;
    out.push(dir);
  }
  return out;
}

/** Whether something already accepts TCP connections on host:port (a node, another demo, any server). */
export function portInUse(port: number, host = '127.0.0.1', timeoutMs = 1_000): Promise<boolean> {
  return new Promise((resolve) => {
    const s = connect({ port, host });
    const done = (v: boolean) => {
      s.destroy();
      resolve(v);
    };
    s.setTimeout(timeoutMs, () => done(false));
    s.once('connect', () => done(true));
    s.once('error', () => done(false));
  });
}

/** Refuses (throws, plain language) when one of the ports a local run is about to use is already taken. */
export async function assertPortsFree(ports: { port: number; what: string; env?: string }[]): Promise<void> {
  for (const { port, what, env } of ports) {
    if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error(`${what}: port ${port} is not a TCP port${env ? ` (${env})` : ''}`);
    if (await portInUse(port)) {
      throw new Error(`port ${port} (${what}) already accepts connections on 127.0.0.1: something else is running there (another demo, a node, a server). Nothing was started or deployed. Stop it, or choose a free port${env ? ` with ${env}=<port>` : ''}.`);
    }
  }
}
