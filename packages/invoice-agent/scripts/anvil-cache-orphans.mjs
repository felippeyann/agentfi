// Lists (and with --delete removes) the anvil cache folders a killed run left behind.
//
//   node --import tsx scripts/anvil-cache-orphans.mjs [--root <dir>] [--delete]
//
// Looks only at the direct subfolders of the root (default: AGENTFI_ANVIL_CACHE, else <os tmpdir>/agentfi-anvil) that
// carry the marker src/local-tools.ts writes on this host, platform and pid namespace, and whose owning Node process and
// anvil are both gone (listAnvilCacheOrphans). Markers from another host, WSL or a container sharing the root are
// skipped (their pids cannot be checked from here). Never matches by prefix: pointed at ~/.foundry/anvil/tmp it reads
// that folder but lists nothing there (anvil's own folders have no marker). Without --delete it only lists.
// Not scheduled anywhere: run it by hand when a run was killed.
import { rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { anvilCacheRoot, listAnvilCacheOrphans } from '../src/local-tools.ts';

const argv = process.argv.slice(2);
const at = argv.indexOf('--root');
const root = at >= 0 && argv[at + 1] ? resolve(argv[at + 1]) : anvilCacheRoot();
const remove = argv.includes('--delete');

const orphans = listAnvilCacheOrphans(root);
console.log(`${orphans.length} orphan anvil cache folder(s) under ${root}${remove ? '' : ' (listing only; --delete removes them)'}`);
let failed = 0;
for (const dir of orphans) {
  if (!remove) {
    console.log(`  ${dir}`);
    continue;
  }
  try {
    rmSync(dir, { recursive: true, maxRetries: 5, retryDelay: 100 });
    console.log(`  removed ${dir}`);
  } catch (e) {
    failed++;
    console.log(`  kept ${dir}: ${e instanceof Error ? e.message : String(e)}`);
  }
}
process.exitCode = failed ? 1 : 0;
