# Security notes: the invoice agent's contracts

How the Solidity in this package is tested and statically analysed, what each tool reported, and what is **not** covered.
To report a vulnerability, use the repository's policy: [`SECURITY.md`](../../SECURITY.md) (GitHub private vulnerability
reporting; please do not open a public issue). This is a developer alpha on a testnet: **not audited**, not meant for
production funds.

## Scope

| Source | Status | Changed by this work? |
|---|---|---|
| `contracts/src/InvoiceMandate.sol` | **Deployed on Aevum Testnet** (immutable, source verified) | No. Byte-identical; only tests were added. |
| `contracts/src/LocalTestUSD8.sol` | Local test token (demo, tests) | No |
| `erc8004/src/SettledInvoiceFeedback.sol` | ERC-8004 adapter, local only (not deployed) | No |
| `erc8004/src/LocalBootstrapUUPS.sol`, `erc8004/src/Deploy8004.sol` | Local deploy helpers for the vendored registries | No |

Out of scope: `erc8004/vendor/` (the ERC-8004 reference registries and OpenZeppelin 5.4.0, vendored and pinned, see
`erc8004/vendor/PROVENANCE.md`), forge-std, the TypeScript agent (its guarantees and tests are in the
[README](README.md#what-is-guaranteed-and-under-which-conditions)).

## Tests

Unit and adversarial tests already existed (`contracts/test/InvoiceMandate.t.sol`, `InvoiceMandateReview.t.sol` from the
2026-11-23 independent review, `InvoiceMandateScript.t.sol`, the opt-in `AevumFork.t.sol`; `erc8004/test/`). The
stateful (invariant) suites below add random sequences of calls.

### `InvoiceMandate`: `contracts/test/invariant/`

`InvoiceMandateHandler` calls the vault as the operator, two agent keys (current and former), a stranger and a funder,
and moves time forward, often to a few seconds before or after a UTC midnight. Its actions: `payInvoice` (ids from a
small pool, so duplicates are frequent; sometimes a stale vendor / payee; amounts up to 125% of the cap), `deposit` (a
plain transfer, by the operator or a stranger), `withdraw` / `withdrawTo` (sometimes above the balance, sometimes by a
non-operator), `sweep` of the vault's own token, `setMandate`, `pause`, `unpause`, `revokeAgent`, `warp`. The token is a
6-decimal mock that records every unit that enters or leaves the vault and who received it.

The handler keeps an independent model of what the vault must accept. Every call is checked against it **both ways**: a
call the model refuses must revert, and a call the model accepts must succeed.

| Invariant | Exact property |
|---|---|
| `invariant_callsMatchTheModel` | **(e), (f)** `payInvoice` succeeds iff: caller == `mandate.agent` != 0, not paused, `block.timestamp < expiresAt`, vendor and payee equal the mandate's, `0 < amount <= maxPerInvoice`, the (invoiceId, vendor) key never settled, the UTC day's total + amount `<= maxPerDay` in force, and the vault holds the amount. `setMandate` / `pause` / `unpause` / `revokeAgent` / `withdraw*` succeed iff the caller is the operator (and, for withdraw, the amount `<=` the balance); `sweep` of the vault token always reverts. |
| `invariant_dailyLimitPerCalendarUtcDay` | **(a)** For each UTC day `d = timestamp / 1 days` with payments: paid on `d` `<=` the `maxPerDay` in force at `d`'s last payment, and `<=` the largest `maxPerDay` ever set; two consecutive days together `<= 2 ×` that largest limit; `day()` and `spentToday()` equal the last payment day and its total. |
| `invariant_eachInvoiceSettlesAtMostOnce` | **(b)** Each key settles at most once; `settlements(key)` is non-zero iff it was paid, with the amount, block and agent of that one payment, and the amount `<=` the cap in force then. |
| `invariant_fundsLeaveOnlyToPayeeOrOperator` | **(c)** As the token records it, every unit that left the vault went to the registered payee of a successful `payInvoice` or to the operator / the address the operator named in `withdrawTo`, per recipient exactly as the model expects. |
| `invariant_tokenConservation` | **(d)** vault balance + total paid + total withdrawn == total deposited (and the token's own inflow record agrees). |
| `invariant_operatorAndTokenFixed` | The immutables never change. |

**What the daily limit really is.** The limit is per *calendar* UTC day and today's total carries over a `setMandate`.
So it is not a rolling 24-hour bound: up to 2× `maxPerDay` can leave within seconds around midnight (README, "Its limits,
by design"; `test_dayBoundary_upToTwiceTheDailyLimitAroundMidnight_documented`), and if the operator *raises* the limit
mid-day, the day's total is bounded by the new limit. The invariant encodes exactly that, not a stricter rule.

**Sanity check of the harness (mutation canaries).** Removing any one of four clauses from the model (daily limit,
once-only, expiry, pause) makes `invariant_callsMatchTheModel` fail within the default runs: the fuzzer reaches those
paths. (Run once on 2026-12-01; the canaries are not committed.)

### `SettledInvoiceFeedback`: `erc8004/test/invariant/`

Over the real vendored ERC-8004 registries and the deployed `InvoiceMandate` source, `FeedbackHandler` settles invoices,
rotates the mandate's vendor and payee (one possible payee is the agent's own identity owner), rates the agent as the
operator, a payee, a stranger, the agent wallet or the identity owner, and revokes entries as the rater or someone
else.

| Invariant | Exact property |
|---|---|
| `invariant_ratingsFollowTheRules` | A rating succeeds iff the invoice is settled in the bound vault by the agent wallet, the rater is the operator or the current mandate's payee for that vendor, the rater is neither the agent wallet nor the identity owner, and that (settlement, role) was never rated; the feedback index is the next one; only the rater can revoke. |
| `invariant_oneRatingPerRolePerSettlement` | At most one rating per (vault, invoice key, role), whatever the payee rotations and revocations; `rated()` agrees. |
| `invariant_everyEntryIsAnchoredByACounterparty` | `anchorCount` == the registry's `getLastIndex` == successful ratings; every anchor names the bound vault, a settled invoice settled by the agent wallet, and a counterparty rater that is not the agent or its owner. |

### Runs, depth, runtime

| Suite | Config (`foundry.toml`) | Calls per invariant | Time (local, Windows, Foundry 1.7.1) |
|---|---|---|---|
| `InvoiceMandateInvariantTest` (6 invariants) | `[profile.default.invariant]` runs 64, depth 128 | 8,192 | ~6.5 s |
| `SettledInvoiceFeedbackInvariantTest` (3 invariants) | runs 64, depth 64 | 4,096 | ~2.5 s (+ the `via_ir` build) |

`fail_on_revert = false`: the handlers expect reverts and check them against the model instead. A deeper campaign uses
the `deep` profile (contracts: 1,000 × 500; erc8004: 256 × 500). The erc8004 suite also passed once at 256 × 500
(128,000 calls per invariant, ~5 min).

### Reproduce

```bash
cd packages/invoice-agent/contracts   # or packages/invoice-agent/erc8004
forge test --match-contract Invariant -vv          # CI-sized
FOUNDRY_PROFILE=deep forge test --match-contract Invariant   # longer
forge test                                          # everything (what CI runs)
```

## Static analysis (Slither)

Slither 0.11.3 (`pip install slither-analyzer==0.11.3`, in a virtual environment), solc 0.8.24.

```bash
cd packages/invoice-agent/contracts
slither . --config-file slither.config.json

cd ../erc8004
slither src/SettledInvoiceFeedback.sol --compile-force-framework solc --config-file slither.config.json
slither src/LocalBootstrapUUPS.sol --compile-force-framework solc --config-file slither.config.json
```

`erc8004/` is analysed file by file: on the whole project Slither 0.11.3 aborts while parsing the vendored
`ERC1967Proxy` (aliased import, `Contract OZProxy.ERC1967Proxy not found`), a tool limitation in vendored code. For the
same reason `src/Deploy8004.sol` (a local deploy helper that imports it) is not analysed.

Each directory's `slither.config.json` leaves out the dependencies and the detectors triaged below, and fails on any
other finding of severity low or above (CI job *Slither (invoice-agent)*, added in this branch: it runs locally as
above, and in CI once the branch is pushed). Excluding a whole detector is coarse: it also
hides a future finding of the same kind in these files. For `InvoiceMandate` that cannot happen (its source cannot
change); for the adapter, a change to its source should be re-run without the exclusions.

### Findings and triage (run of 2026-12-01, before exclusions)

| # | Detector | Severity / confidence | Where | Verdict | Rationale | Action |
|---|---|---|---|---|---|---|
| 1 | `incorrect-equality` | Medium / High | `InvoiceMandate.payInvoice` (`today == day`), `remainingToday` | **False positive** | The "dangerous strict equality" pattern is about balances an attacker can nudge. Here both sides are UTC day numbers (`block.timestamp / 1 days`): equality is the intended test "is the stored total today's?". Not attacker-controllable. | Excluded |
| 2 | `timestamp` | Low / Medium | `setMandate` (expiry in the future), `payInvoice` (expiry, day), `remainingToday` | **True positive, accepted by design** | The expiry and the calendar-day limit are defined on `block.timestamp`. A block producer can skew it by seconds; at worst a payment lands on the other side of a midnight or of the expiry by that margin. The 2× around midnight is already documented; the exposure stays bounded by `maxPerDay` per calendar day and the registered payee. | Excluded; documented |
| 3 | `reentrancy-events` | Low / Medium | `InvoiceMandate._withdrawTo` (`Withdrawn`), `sweep` (`Swept`) | **True positive, no impact** | The event is emitted after the token call. Both paths are operator-only; tUSD8 does not call back; a hostile `otherToken` in `sweep` re-entering is not the operator, so every state-changing path rejects it (`NotOperator` / `NotAgent`). Only event order could change, nothing is paid twice. (`payInvoice`, the agent's path, already writes state and emits before the transfer; tested with a re-entrant token.) | Excluded |
| 4 | `low-level-calls` | Informational / High | `InvoiceMandate._safeTransfer` | **By design** | SafeERC20-style call: tolerates tokens that return nothing and checks a returned `bool`; tested with a token returning `false`. | Excluded |
| 5 | `unused-return` | Medium / Medium | `SettledInvoiceFeedback.roleOf`, `linkOf` (`vault.mandate()`) | **False positive** | Partial tuple destructuring: the fields needed (`payTo`, `vendor`, `agent`) are used; the others are intentionally skipped. | Excluded |
| 6 | `reentrancy-benign` | Low / Medium | `SettledInvoiceFeedback.giveSettledFeedback` (`_anchors` written after `reputation.giveFeedback`) | **True positive, accepted** | The once-per-role guard (`rated`) is set **before** the call, so a re-entrant call cannot rate twice; the callee is the immutable Reputation Registry fixed at construction (vendored reference code, no callback). The anchor is written after the call because it needs the index the registry assigns. | Excluded; covered by `invariant_oneRatingPerRolePerSettlement` |
| 7 | `reentrancy-events` | Low / Medium | `SettledInvoiceFeedback.giveSettledFeedback`, `revokeSettledFeedback` | **True positive, no impact** | Same as 6: events after the call to the trusted registry; no state can be double-written. | Excluded |
| 8 | `missing-zero-check` | Low / Medium | `LocalBootstrapUUPS.initialize` (`identityRegistry_`) | **True positive, accepted** | Local bootstrap used only by the local deploy helper and tests, which pass the real registry; never deployed. | Excluded |

**Real issues found in the deployed contract: none.** Nothing above calls for a change to `InvoiceMandate.sol` (which
cannot change anyway) or to the adapter. No fix was needed in tests or scripts.

## What is not covered

- **No audit.** One independent review (2026-11-23) and the tests above; no formal verification.
- **The fuzzing is bounded:** CI runs 64 sequences per invariant (128 calls each for the vault); the model is written by
  the same project as the contract, so a shared misunderstanding of the intended rule would not be caught.
- **The real tUSD8** is exercised only by the opt-in fork test (`AEVUM_FORK=1 forge test --match-contract AevumForkTest`);
  the invariants use a mock with the same shape (6 decimals, `transfer` returns `bool`).
- **Operator trust, by design:** the operator names any agent and payee and can withdraw everything (README, the vault's
  limits).
- **Off-chain limits** (README, threat model): the agent trusts **one RPC** for receipts, the head and `finalized`;
  there is **no fee bumping** (a transaction stuck in the mempool stays `pending`); one public payment is a single
  observation of the Aevum RPC.
- **Not analysed by Slither:** the vendored code (`erc8004/vendor/`), `erc8004/src/Deploy8004.sol` (see above), tests
  and scripts.

## Reporting

See the repository [`SECURITY.md`](../../SECURITY.md): private vulnerability reporting on GitHub, acknowledgement
within 7 days, best effort (solo-maintained alpha).
