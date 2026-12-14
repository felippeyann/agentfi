/**
 * Where an anvil started by the backend tests and demos keeps the states it persists to disk.
 *
 * Anvil 1.7.1 writes the states past its in-memory window under `<cache path>/anvil-state-*`, by default in
 * ~/.foundry/anvil/tmp (shared by every anvil on the machine), and removes that folder only on a clean shutdown;
 * `child.kill()` on Windows is a forced termination, so every long enough run used to leave its folder behind.
 * By default each anvil gets its own `--cache-path`: a fresh folder (mkdtemp) under <os tmpdir>/agentfi-anvil, or
 * under `AGENTFI_ANVIL_CACHE=<dir>` when set, holding a marker (owner pid, anvil pid). It is removed when that anvil
 * exits and, as a fallback, when this process exits or gets SIGINT / SIGTERM / SIGHUP. Only folders this process
 * created are removed; an explicit `--cache-path` / `--prune-history` in the anvil arguments wins (no folder).
 * Same contract as packages/invoice-agent/src/local-tools.ts (whose scripts/anvil-cache-orphans.mjs lists the folders
 * a killed run left in the same root).
 */
import type { ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const MARKER = 'agentfi-anvil-cache.json';
const ownCaches = new Map<string, ChildProcess | null>();
let hooksInstalled = false;
const SIGNALS: NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP'];

function writeMarker(dir: string, anvilPid: number | null): void {
  writeFileSync(join(dir, MARKER), JSON.stringify({ tool: 'agentfi-anvil-cache', ownerPid: process.pid, anvilPid, createdAt: new Date().toISOString() }));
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
    process.kill(process.pid, signal);
  }
}

/** The folder the per-anvil cache folders go to: `AGENTFI_ANVIL_CACHE` when set (not blank), else <tmpdir>/agentfi-anvil. */
export function anvilCacheRoot(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env['AGENTFI_ANVIL_CACHE']?.trim();
  return explicit ? resolve(explicit) : join(tmpdir(), 'agentfi-anvil');
}

/**
 * `--cache-path <a new folder of this process>` (`dir` is that folder), or nothing when `anvilArgs` already carry
 * `--cache-path` / `--prune-history`.
 */
export function anvilCache(env: NodeJS.ProcessEnv = process.env, anvilArgs: readonly string[] = []): { args: string[]; dir: string | null } {
  if (anvilArgs.some((a) => a === '--cache-path' || a.startsWith('--cache-path=') || a === '--prune-history' || a.startsWith('--prune-history='))) {
    return { args: [], dir: null };
  }
  const root = anvilCacheRoot(env);
  mkdirSync(root, { recursive: true });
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
