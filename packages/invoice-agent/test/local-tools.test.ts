/**
 * src/local-tools.ts: which Foundry binary the demos, fixtures and tests run (ANVIL_PATH / FORGE_PATH / CAST_PATH,
 * then PATH, then ~/.foundry/bin), and the demos' refusal to start on a port that is already taken. No chain.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, it } from 'node:test';
import { anvilCacheArgs, assertPortsFree, foundryBin, portInUse, removeAnvilCaches } from '../src/local-tools.js';
import { freePort } from './fixtures/free-port.js';

const PKG = join(dirname(fileURLToPath(import.meta.url)), '..');
/** Something else listening on 127.0.0.1 (counts the connections it receives). */
async function squatter(): Promise<{ port: number; server: Server; connections: () => number }> {
  let n = 0;
  const server = createServer((s) => {
    n++;
    s.destroy();
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  return { port: (server.address() as { port: number }).port, server, connections: () => n };
}

describe('ports: a demo never starts on a port something else already uses (B6)', () => {
  it('portInUse / assertPortsFree: a listener is detected and refused in plain language; a free port passes', async () => {
    const s = await squatter();
    try {
      assert.equal(await portInUse(s.port), true);
      await assert.rejects(assertPortsFree([{ port: s.port, what: "the demo's Anvil", env: 'DEMO_ANVIL_PORT' }]), /port \d+ \(the demo's Anvil\) already accepts connections .*Nothing was started or deployed.*DEMO_ANVIL_PORT=<port>/);
    } finally {
      s.server.close();
    }
    const free = await freePort();
    assert.equal(await portInUse(free), false);
    await assertPortsFree([{ port: free, what: 'x' }]);
  });

  for (const [script, args] of [['src/demo.ts', ['--vault']], ['src/demo-requests.ts', []], ['src/demo.ts', []]] as const) {
    it(`${script} ${args.join(' ')}: refuses when the Anvil or the agent port is taken; starts nothing`, { timeout: 60_000 }, async () => {
      const s = await squatter();
      try {
        const takenAnvil = script === 'src/demo-requests.ts' || args.length > 0;
        const other = await freePort();
        const transcript = join(mkdtempSync(join(tmpdir(), 'invoice-agent-ports-')), 't.txt');
        const env = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('INVOICE_'))), DEMO_TRANSCRIPT: transcript,
          DEMO_ANVIL_PORT: String(takenAnvil ? s.port : other), DEMO_AGENT_PORT: String(takenAnvil ? other : s.port) };
        const r = await new Promise<{ code: number | null; text: string }>((resolve) => {
          const c = spawn(process.execPath, ['--import', 'tsx', script, ...args], { cwd: PKG, env, stdio: ['ignore', 'pipe', 'pipe'] });
          let text = '';
          c.stdout!.on('data', (d) => (text += d));
          c.stderr!.on('data', (d) => (text += d));
          c.on('exit', (code) => resolve({ code, text }));
        });
        assert.notEqual(r.code, 0, r.text);
        assert.match(r.text + readFileSync(transcript, 'utf8'), new RegExp(`port ${s.port} \\(the demo's ${takenAnvil ? 'Anvil' : 'agent'}\\) already accepts connections`));
        assert.equal(s.connections(), 1, 'only the probe connected: nothing was deployed or sent to it');
        assert.equal(await portInUse(other), false, 'nothing was started on the other port');
      } finally {
        s.server.close();
      }
    });
  }
});

const exe = (n: string) => (process.platform === 'win32' ? `${n}.exe` : n);
/** A directory holding empty stand-ins for the given binaries (only their existence is looked at). */
function binDir(...names: string[]): string {
  const d = mkdtempSync(join(tmpdir(), 'invoice-agent-bin-'));
  mkdirSync(d, { recursive: true });
  for (const n of names) writeFileSync(join(d, exe(n)), '');
  return d;
}

describe('foundryBin: ANVIL_PATH / FORGE_PATH / CAST_PATH, then PATH, then ~/.foundry/bin', () => {
  it('an explicit *_PATH wins over PATH; a *_PATH that does not exist is an error, not a silent fallback', () => {
    const onPath = binDir('anvil', 'forge', 'cast');
    const pinned = join(binDir('anvil'), exe('anvil'));
    assert.equal(foundryBin('anvil', { PATH: onPath, ANVIL_PATH: pinned }), pinned);
    const forge = join(binDir('forge'), exe('forge'));
    assert.equal(foundryBin('forge', { PATH: onPath, FORGE_PATH: forge }), forge);
    assert.equal(foundryBin('cast', { PATH: onPath, ANVIL_PATH: pinned }), join(onPath, exe('cast')), 'ANVIL_PATH is for anvil only');
    assert.throws(() => foundryBin('anvil', { PATH: onPath, ANVIL_PATH: join(onPath, 'missing', exe('anvil')) }), /ANVIL_PATH=.*no such file/);
  });

  it('PATH, in order, before ~/.foundry/bin; nothing found → the bare name', () => {
    const empty = binDir();
    const first = binDir('anvil'), second = binDir('anvil');
    assert.equal(foundryBin('anvil', { PATH: [empty, first, second].join(delimiter) }), join(first, exe('anvil')));
    // With nothing on PATH the answer is ~/.foundry/bin's binary if it exists, else the bare name (never a PATH entry).
    const none = foundryBin('cast', { PATH: empty });
    assert.ok(none === exe('cast') || none.endsWith(join('.foundry', 'bin', exe('cast'))), none);
  });
});

describe('anvilCacheArgs: with AGENTFI_ANVIL_CACHE, each anvil keeps its states in its own folder of the task, removed on exit', () => {
  it('unset (or blank): no extra argument, anvil keeps its default', () => {
    assert.deepEqual(anvilCacheArgs({}), []);
    assert.deepEqual(anvilCacheArgs({ AGENTFI_ANVIL_CACHE: '  ' }), []);
  });

  it('set: a distinct --cache-path folder under it per anvil, all removed by removeAnvilCaches', () => {
    const root = mkdtempSync(join(tmpdir(), 'anvil-cache-'));
    const a = anvilCacheArgs({ AGENTFI_ANVIL_CACHE: root });
    const b = anvilCacheArgs({ AGENTFI_ANVIL_CACHE: root });
    assert.equal(a[0], '--cache-path');
    assert.equal(dirname(a[1]!), root);
    assert.notEqual(a[1], b[1]);
    writeFileSync(join(a[1]!, '0xstate.json'), '{}'); // what anvil persists there
    assert.equal(readdirSync(root).length, 2);
    assert.deepEqual(removeAnvilCaches(), []);
    assert.equal(readdirSync(root).length, 0, 'own folders removed; the root (the task\'s) stays');
    assert.ok(existsSync(root));
  });

  it('the folders a process created are removed when it exits', async () => {
    const root = mkdtempSync(join(tmpdir(), 'anvil-cache-exit-'));
    const mod = pathToFileURL(join(PKG, 'src', 'local-tools.ts')).href;
    const code = `import { anvilCacheArgs } from ${JSON.stringify(mod)}; const [, d] = anvilCacheArgs(); (await import('node:fs')).writeFileSync(d + '/s.json', '{}'); console.log(d);`;
    const r = await new Promise<{ code: number | null; out: string }>((resolve) => {
      const c = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', code], { cwd: PKG, env: { ...process.env, AGENTFI_ANVIL_CACHE: root }, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      c.stdout!.on('data', (d) => (out += d));
      c.stderr!.on('data', (d) => (out += d));
      c.on('exit', (code) => resolve({ code, out }));
    });
    assert.equal(r.code, 0, r.out);
    assert.ok(r.out.trim().startsWith(root), r.out);
    assert.deepEqual(readdirSync(root), [], 'nothing left behind after exit');
  });
});
