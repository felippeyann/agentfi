/**
 * Where an anvil started by the backend tests and demos keeps the states it persists to disk.
 *
 * Anvil writes historical states under ~/.foundry/anvil/tmp/anvil-state-* and removes that folder only on a clean
 * shutdown; `child.kill()` on Windows is a forced termination, so every run used to leave its folder behind. With
 * `AGENTFI_ANVIL_CACHE=<dir>` each anvil gets its own `--cache-path` subfolder of <dir>, removed when that anvil exits
 * (and, as a fallback, when this process exits); the folder is the caller's (a task's), so nothing lands in the shared
 * one. Unset: no extra argument, anvil's default as before. Same contract as packages/invoice-agent/src/local-tools.ts.
 */
import type { ChildProcess } from 'node:child_process';
import { mkdirSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';

const ownCaches = new Set<string>();
let exitHook = false;
let seq = 0;

function removeOne(dir: string): boolean {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    ownCaches.delete(dir);
    return true;
  } catch {
    return false;
  }
}

/** Removes every cache folder this process created (best effort). Returns the folders that could not be removed. */
export function removeAnvilCaches(): string[] {
  return [...ownCaches].filter((dir) => !removeOne(dir));
}

/** `--cache-path <own subfolder>` when AGENTFI_ANVIL_CACHE is set, else nothing; `dir` is that subfolder. */
export function anvilCache(env: NodeJS.ProcessEnv = process.env): { args: string[]; dir: string | null } {
  const root = env['AGENTFI_ANVIL_CACHE']?.trim();
  if (!root) return { args: [], dir: null };
  const dir = join(resolve(root), `anvil-${process.pid}-${Date.now().toString(36)}-${seq++}`);
  mkdirSync(dir, { recursive: true });
  ownCaches.add(dir);
  if (!exitHook) {
    exitHook = true;
    process.once('exit', removeAnvilCaches);
  }
  return { args: ['--cache-path', dir], dir };
}

/** Removes `dir` once `child` (the anvil using it) has exited. */
export function removeCacheOnExit(child: ChildProcess, dir: string | null): void {
  if (!dir) return;
  if (child.exitCode !== null || child.signalCode !== null) removeOne(dir);
  else child.once('exit', () => removeOne(dir));
}
