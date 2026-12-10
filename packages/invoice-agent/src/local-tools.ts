/**
 * What the local demos, fixtures and tests need from the machine: the Foundry binaries, and a port nobody else uses.
 *
 * foundryBin('anvil' | 'forge' | 'cast'): `ANVIL_PATH` / `FORGE_PATH` / `CAST_PATH` first (an explicit binary, e.g. a
 * pinned version), then the first match on PATH, then ~/.foundry/bin (foundryup's default), else the bare name (spawn
 * then fails with ENOENT, which names it). PATH comes before ~/.foundry/bin so that the binary the shell would run is
 * the one used (a machine where ~/.foundry/bin is blocked or stale can put another version first).
 */
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { connect } from 'node:net';
import { homedir } from 'node:os';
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
 * anvilCacheArgs(): where an anvil started here keeps the states it persists to disk.
 *
 * Anvil writes historical states under ~/.foundry/anvil/tmp/anvil-state-* and removes that folder only on a clean
 * shutdown; `child.kill()` on Windows is a forced termination, so every run used to leave its folder behind (409
 * folders, ~34 GiB on the dev machine by 10/12/2026). With `AGENTFI_ANVIL_CACHE=<dir>` each anvil gets its own
 * `--cache-path` subfolder of <dir>, removed when this Node process exits; the folder is the caller's (a task's), so
 * nothing lands in the shared one. Unset: no extra argument, anvil's default as before.
 */
const ownCaches = new Set<string>();
let exitHook = false;
let seq = 0;

export function anvilCacheArgs(env: NodeJS.ProcessEnv = process.env): string[] {
  const root = env['AGENTFI_ANVIL_CACHE']?.trim();
  if (!root) return [];
  const dir = join(resolve(root), `anvil-${process.pid}-${Date.now().toString(36)}-${seq++}`);
  mkdirSync(dir, { recursive: true });
  ownCaches.add(dir);
  if (!exitHook) {
    exitHook = true;
    process.once('exit', removeAnvilCaches);
  }
  return ['--cache-path', dir];
}

/**
 * Removes the cache folders anvilCacheArgs() created in this process (best effort: a folder anvil still holds is left
 * for the task's closure). Runs on process exit; exported for tests. Returns the folders that could not be removed.
 */
export function removeAnvilCaches(): string[] {
  const left: string[] = [];
  for (const dir of ownCaches) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      ownCaches.delete(dir);
    } catch {
      left.push(dir);
    }
  }
  return left;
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
