// What `npm run receipt:check` prints: the exit code of a check, and its structured form for --json.
// The JSON document is the stable contract for scripts (schemas/receipt-check.v1.schema.json); the text lines stay for
// people and for the existing consumers that read them. Both come from the same result, so they cannot disagree.

export const CHECK_FORMAT = 'agentfi.receipt-check';
export const CHECK_VERSION = 1;

/** The exit code of a decision: 0 settle, 3 retry, 4 the signed request does not hold, 2 any other reject. */
export function exitCodeFor(result) {
  if (result.decision === 'settle') return 0;
  if (result.decision === 'retry') return 3;
  if (result.state === 'request_invalid' || result.state === 'request_mismatch') return 4;
  return 2;
}

/**
 * The --json document of a decision (exit 0, 2, 3 or 4). Only fields a consumer may branch on are carried, under
 * fixed names; `verdict` (the page's internal reading) is left out on purpose: it is not part of the contract.
 */
export function decisionJson(result, { rpc, requestChecked, warnings = [] }) {
  const out = {
    format: CHECK_FORMAT,
    version: CHECK_VERSION,
    kind: 'decision',
    exitCode: exitCodeFor(result),
    state: result.state,
    decision: result.decision,
    conclusive: result.conclusive,
    answer: result.answer,
    rpc,
    requestChecked: !!requestChecked,
    checks: result.checks.map((c) => ({ ok: !!c.ok, what: String(c.what) })),
    warnings,
  };
  if (result.settlementId) out.settlementId = result.settlementId;
  if (result.proof) out.proof = { ...result.proof };
  if (result.uncertainty) out.uncertainty = result.uncertainty;
  if (result.evidence) out.evidence = result.evidence;
  if (result.field) out.field = result.field;
  if (result.likelyCause) out.likelyCause = result.likelyCause;
  if (result.source) out.source = result.source;
  if (result.differences) out.differences = result.differences.map((d) => ({ ...d }));
  return out;
}

/** The --json document of a caller error (exit 1): never a decision, so it carries no state and no decision. */
export function errorJson(code, message) {
  return { format: CHECK_FORMAT, version: CHECK_VERSION, kind: 'error', exitCode: 1, error: { code, message } };
}
