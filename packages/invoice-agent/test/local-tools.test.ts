/**
 * src/local-tools.ts: which Foundry binary the demos, fixtures and tests run (ANVIL_PATH / FORGE_PATH / CAST_PATH,
 * then PATH, then ~/.foundry/bin). No chain.
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { describe, it } from 'node:test';
import { foundryBin } from '../src/local-tools.js';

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
