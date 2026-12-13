/**
 * `npm run demo:vault` end to end (its own Anvil and agent, on free ports): every invariant holds, and the
 * instant-revocation steps are there: the revoked agent is refused by the chain (vault:NotAgent, nothing signed),
 * `ops status --vault` shows "agent NONE", a new key named with setMandate pays, the revoked key stays refused.
 *
 * Run: npm test (in packages/invoice-agent). Needs `anvil` on PATH or in ~/.foundry/bin.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { it } from 'node:test';
import { freePort } from './fixtures/free-port.js';

const PKG = join(dirname(fileURLToPath(import.meta.url)), '..');

const isFree = (port: number) => new Promise<boolean>((resolve) => {
  const srv = createServer();
  srv.once('error', () => resolve(false));
  srv.listen(port, '127.0.0.1', () => srv.close(() => resolve(true)));
});

it('demo:vault: pause, then revoke in one transaction (vault:NotAgent), then a new agent key pays; exit 0', { timeout: 300_000 }, async () => {
  const anvilPort = await freePort();
  // The demo starts a second agent on AGENT_PORT + 1 (it must refuse to start): take a pair of free ports.
  let agentPort = await freePort();
  for (let i = 0; i < 20 && !(await isFree(agentPort + 1)); i++) agentPort = await freePort();
  const transcript = join(mkdtempSync(join(tmpdir(), 'invoice-agent-demo-vault-')), 'transcript.txt');
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('INVOICE_')));
  // stderr is kept: a demo that dies before its first step (a port taken between freePort and the bind, Anvil slow to
  // start under load) writes its reason only there, and the transcript alone then shows just the header. DEMO_VERBOSE
  // forwards the agent's own stderr too (why it did not answer /health).
  let stderr = '';
  const code = await new Promise<number | null>((resolve) => {
    const c = spawn(process.execPath, ['--import', 'tsx', 'src/demo.ts', '--vault'], {
      cwd: PKG, env: { ...env, DEMO_ANVIL_PORT: String(anvilPort), DEMO_AGENT_PORT: String(agentPort), DEMO_TRANSCRIPT: transcript, DEMO_VERBOSE: '1' }, stdio: ['ignore', 'ignore', 'pipe'],
    });
    c.stderr!.on('data', (d) => { stderr = (stderr + d).slice(-4000); });
    c.on('close', resolve);
  });
  const text = readFileSync(transcript, 'utf8');
  assert.equal(code, 0, `${text.slice(-3000)}\n--- stderr (ports ${anvilPort}, ${agentPort}, ${agentPort + 1}) ---\n${stderr}`);
  assert.match(text, /OK: every invariant held\./);
  assert.doesNotMatch(text, /INVARIANT BROKEN/);
  assert.match(text, /10\. Instant revocation/);
  assert.match(text, /\$ npm run ops -- revoke --chain-id 31337 --account qday-operator\n\s+ON CHAIN 31337:[\s\S]*cast send '0x[0-9a-fA-F]{40}' 'revokeAgent\(\)' --rpc-url '[^']+' --chain '31337'/);
  assert.match(text, /from the revoked agent[^\n]*→ REFUSED\n\s+reason: The operator has revoked this agent's key/);
  assert.match(text, /✓ refused by the chain itself \(vault:NotAgent\): the revoked key signed and sent nothing/);
  assert.match(text, /agent +NONE \(revoked: no key can pay\)/);
  assert.match(text, /11\. The operator names a NEW agent key/);
  assert.match(text, /INV-007 resubmitted to the new agent → PAID/);
  assert.match(text, /✓ the revoked key is still refused by the vault \(NotAgent\)/);
});
