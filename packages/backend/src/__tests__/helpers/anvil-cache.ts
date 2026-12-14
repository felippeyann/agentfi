/**
 * Where an anvil started by the backend tests and demos keeps the states it persists to disk.
 *
 * Anvil 1.7.1 writes the states past its in-memory window under `<cache path>/anvil-state-*`, by default in
 * ~/.foundry/anvil/tmp (shared by every anvil on the machine), and removes that folder only on a clean shutdown;
 * `child.kill()` on Windows is a forced termination, so every long enough run used to leave its folder behind.
 * By default each anvil gets its own `--cache-path`: a fresh folder (mkdtemp) under <os tmpdir>/agentfi-anvil, or
 * under `AGENTFI_ANVIL_CACHE=<dir>` when set, holding a marker (owner pid, anvil pid). It is removed when that anvil
 * exits and, as a fallback, when this process exits or gets SIGINT / SIGTERM / SIGHUP. Only folders this process
 * created are removed; an explicit `--cache-path` / `--prune-history` / `--max-persisted-states 0` in the anvil arguments
 * wins (no folder).
 * Same contract as packages/invoice-agent/src/local-tools.ts (whose scripts/anvil-cache-orphans.mjs lists the folders
 * a killed run left in the same root).
 */
import type { ChildProcess } from 'node:child_process';
import { lstatSync, mkdirSync, mkdtempSync, readlinkSync, rmSync, writeFileSync } from 'node:fs';
import { constants as osConstants, hostname, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const MARKER = 'agentfi-anvil-cache.json';
const ownCaches = new Map<string, ChildProcess | null>();
let hooksInstalled = false;
const SIGNALS: NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP'];

function writeMarker(dir: string, anvilPid: number | null): void {
  let pidNs: string | null = null;
  try {
    pidNs = readlinkSync('/proc/self/ns/pid');
  } catch {
    /* not Linux */
  }
  // host / platform / pidNs: the orphan script compares pids only for markers written where it runs.
  writeFileSync(join(dir, MARKER), JSON.stringify({ tool: 'agentfi-anvil-cache', host: hostname(), platform: process.platform, pidNs, ownerPid: process.pid, anvilPid, createdAt: new Date().toISOString() }));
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

/** Stops the anvils still running with a folder of this process and removes those folders (best effort). Returns the folders left. */
export function removeAnvilCaches(): string[] {
  const left: string[] = [];
  for (const [dir, child] of [...ownCaches]) {
    if (child && child.exitCode === null && child.signalCode === null) child.kill();
    if (!removeOne(dir)) left.push(dir);
  }
  return left;
}

function onSignal(signal: NodeJS.Signals): void {
  removeAnvilCaches();
  if (process.listenerCount(signal) === 1) {
    for (const s of SIGNALS) process.removeListener(s, onSignal);
    try {
      process.kill(process.pid, signal);
    } catch {
      process.exit(128 + (osConstants.signals[signal] ?? 0)); // SIGHUP on Windows cannot be raised again (ENOSYS)
    }
  }
}

/** The folder the per-anvil cache folders go to: `AGENTFI_ANVIL_CACHE` when set (not blank), else <tmpdir>/agentfi-anvil (POSIX: agentfi-anvil-<uid>). */
export function anvilCacheRoot(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env['AGENTFI_ANVIL_CACHE']?.trim();
  if (explicit) return resolve(explicit);
  return join(tmpdir(), typeof process.getuid === 'function' ? `agentfi-anvil-${process.getuid()}` : 'agentfi-anvil');
}

/**
 * `--cache-path <a new folder of this process>` (`dir` is that folder), or nothing when `anvilArgs` already carry
 * `--cache-path` / `--prune-history`.
 */
export function anvilCache(env: NodeJS.ProcessEnv = process.env, anvilArgs: readonly string[] = []): { args: string[]; dir: string | null } {
  if (anvilArgs.some((a, i) => a === '--cache-path' || a.startsWith('--cache-path=') || a === '--prune-history' || a.startsWith('--prune-history=') ||
    a === '--max-persisted-states=0' || (a === '--max-persisted-states' && anvilArgs[i + 1] === '0'))) {
    return { args: [], dir: null };
  }
  const root = anvilCacheRoot(env);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const st = lstatSync(root);
  if (st.isSymbolicLink() || !st.isDirectory()) throw new Error(`anvil cache root ${root} is not a plain directory; refusing to use it`);
  const dir = mkdtempSync(join(root, `anvil-${process.pid}-`));
  writeMarker(dir, null);
  ownCaches.set(dir, null);
  if (!hooksInstalled) {
    hooksInstalled = true;
    process.once('exit', () => void removeAnvilCaches());
    for (const s of SIGNALS) process.on(s, onSignal);
  }
  return { args: ['--cache-path', dir], dir };
}

/** Ties `dir` to `child` (the anvil using it): removed once that anvil exits (or fails to start). */
export function removeCacheOnExit(child: ChildProcess, dir: string | null): void {
  if (!dir) return;
  ownCaches.set(dir, child);
  if (child.pid !== undefined) writeMarker(dir, child.pid);
  if (child.exitCode !== null || child.signalCode !== null) removeOne(dir);
  else {
    child.once('exit', () => void removeOne(dir));
    child.once('error', () => void removeOne(dir));
  }
}
