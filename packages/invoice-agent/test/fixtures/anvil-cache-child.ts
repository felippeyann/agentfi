/**
 * A process that starts one anvil through spawnAnvil(), makes it persist states to disk (mines past anvil's in-memory
 * window) and then ends the way test/anvil-cache.test.ts asks:
 *
 *   tsx test/fixtures/anvil-cache-child.ts <port> <mode> [holdMs]
 *
 *   normal  waits holdMs, stops its anvil and waits for it, then ends on its own
 *   exit    process.exit(0) with the anvil still running
 *   throw   an uncaught exception with the anvil still running
 *   sigint  emits SIGINT to itself the way a Ctrl-C reaches node (process.emit; see the test for why not process.kill)
 *   sighup  the same with SIGHUP (a closed console on Windows, where node cannot raise it again: ENOSYS)
 *   hold    waits until it is killed
 *
 * Prints one JSON line once the states are on disk: { dir, anvilPid }.
 */
import { existsSync, readdirSync } from 'node:fs';
import { spawnAnvil } from '../../src/local-tools.js';

const [port = '0', mode = 'normal', holdMs = '0'] = process.argv.slice(2);
const anvil = spawnAnvil(['--port', port, '--silent']);
const dir = (anvil.spawnargs[anvil.spawnargs.indexOf('--cache-path') + 1] ?? '') as string;
const rpc = async (method: string, params: unknown[] = []) =>
  ((await (await fetch(`http://127.0.0.1:${port}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })).json()) as { result: unknown }).result;

for (let i = 0; ; i++) {
  if (await rpc('eth_chainId').then(() => true, () => false)) break;
  if (i > 200) throw new Error('anvil did not start');
  await new Promise((r) => setTimeout(r, 100));
}
await rpc('anvil_mine', ['0x3e8']); // 1000 blocks: past anvil's in-memory window, so it writes states to disk
for (let i = 0; !(existsSync(dir) && readdirSync(dir).some((f) => f.startsWith('anvil-state-'))); i++) {
  if (i > 100) throw new Error(`anvil wrote no state under ${dir}`);
  await new Promise((r) => setTimeout(r, 100));
}
console.log(JSON.stringify({ dir, anvilPid: anvil.pid }));

if (mode === 'normal') {
  await new Promise((r) => setTimeout(r, Number(holdMs)));
  anvil.kill();
  await new Promise((r) => anvil.once('exit', r));
} else if (mode === 'exit') {
  process.exit(0);
} else if (mode === 'throw') {
  throw new Error('the run failed');
} else if (mode === 'sigint' || mode === 'sighup') {
  const sig = mode === 'sigint' ? 'SIGINT' : 'SIGHUP';
  process.emit(sig, sig);
  await new Promise((r) => setTimeout(r, 5_000)); // only reached if the signal did not end the process
  process.exit(99);
} else {
  setInterval(() => {}, 1_000);
}
