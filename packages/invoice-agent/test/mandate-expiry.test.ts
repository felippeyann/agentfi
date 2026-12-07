/**
 * /verify mandate card: a past expiry is said in words. After the QDay mandate expired (6 Dec 2026, 14:55:45 UTC), the
 * card under "Paid and verified" showed only a past ISO date, which a finance reader can take as a doubt about the
 * payment. An expired mandate stops new payments; a payment it already made stays settled and verifiable.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import { mandateExpiryLabel } from '../verify/verify.js';

const EXPIRY = 1796568945; // 2026-12-06T14:55:45Z, the QDay mandate's expiry
const ISO = '2026-12-06T14:55:45.000Z';

describe('mandate card: expiry label', () => {
  it('a past expiry says expired and that past payments stay verifiable', () => {
    const label = mandateExpiryLabel(EXPIRY, Date.parse('2026-12-07T19:14:20Z'));
    assert.equal(label, `${ISO} (expired: no new payments; past payments stay verifiable)`);
  });

  it('the expiry instant itself counts as expired (the vault refuses at timestamp >= expiresAt)', () => {
    assert.match(mandateExpiryLabel(EXPIRY, EXPIRY * 1000), /\(expired: /);
  });

  it('a future expiry is the bare ISO time; 0 is "not set"', () => {
    assert.equal(mandateExpiryLabel(EXPIRY, EXPIRY * 1000 - 1), ISO);
    assert.equal(mandateExpiryLabel(0, Date.now()), 'not set');
  });

  it('the page renders the card through the label (not a bare date)', () => {
    const app = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'verify', 'app.js'), 'utf8');
    assert.match(app, /\['expires', mandateExpiryLabel\(m\.expiresAt\)\]/);
  });
});
