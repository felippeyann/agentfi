# Integrating the receipt check into your accounts payable

For a developer who has to wire `receipt:check` (or the `examples/accounts-payable/ap.mjs` pattern) into a company's
books. The [README](README.md) explains the product and the public evidence; this page is only the contract you
program against and the operational facts the README leaves implicit.

Status: testnet (Aevum, chain 44005), not audited, the package is `private` and runs inside this monorepo.

## 1. The contract of `receipt:check`

```
npm run receipt:check -- --receipt <receipt.json> --expect <expected.json> [--rpc <url>] [--request] [--json]
```

- **Branch on the exit code or, with `--json`, on `decision`.** Never on the text lines, `answer` or `checks[].what`:
  they are written for people and may change. The `--json` document is versioned
  ([`schemas/receipt-check.v1.schema.json`](schemas/receipt-check.v1.schema.json), `format`
  `agentfi.receipt-check`, `version` 1). New optional fields can appear in version 1; a removed field or a changed
  meaning is a new version.
- With `--json`, stdout holds exactly one JSON document, also for a caller error (`kind: "error"`). Warnings and
  error messages still go to stderr.

| Exit | `decision` | States | What your books do |
|---|---|---|---|
| 0 | `settle` | `settle` | Mark the invoice paid **once per `settlementId`** (make it `UNIQUE` in your table). |
| 2 | `reject` | `divergent`, `not_paid`, `mismatch`, `invalid` | Do not mark with this receipt. The invoice stays open. |
| 3 | `retry` | `pending`, `inconclusive` | **No evidence either way.** Keep the invoice open; check again later or with another RPC. Never treat it as "not paid", and never turn it into a reject by yourself. |
| 4 | `reject` | `request_invalid`, `request_mismatch` (only with `--request`) | The vendor's signed request does not hold: do not mark as a vendor-requested payment. |
| 1 | none | caller error (usage, unreadable or non-JSON file, crash) | Not a decision: fix the call and run again. A JSON record with a wrong shape is still exit 2 `invalid`. |

`settlementId` is present exactly on `settle`. `uncertainty: node_behind_or_receipt_invalid` (on a retry) means one
RPC cannot tell a genuine receipt from a node that is behind: ask a second RPC before a person looks at it.

## 2. `ap.mjs` uses other exit codes

`ap.mjs` is an example of the caller's side (inbox, retry policy, books). Its exit codes are **not** those of
`receipt:check`; in particular **4 means something else**.

| Exit | `ap.mjs` (`deliver`, `retry`) | Same code in `receipt:check` |
|---|---|---|
| 0 | settled, or already settled by this payment | settle |
| 2 | rejected (any reject, **including `conflict` and `payment_already_used`**) | reject |
| 3 | left in the inbox for an automatic retry (`queued`) | retry |
| 4 | **parked for review** (`needs_review`): invoice open, no automatic retry | the signed request does not hold |
| 1 | usage or state error | caller error |

Read the `RESULT {json}` line, not only the exit code:

- `retry` (the command) returns the worst code of the batch in the order 3 > 4 > 2 > 0: a batch with one `queued` and
  one `rejected` delivery exits 3. Each result is in `RESULT.results[]`.
- A `rejected` with state `conflict` (the invoice is already marked by **another** payment) or
  `payment_already_used` (this payment already settled another invoice) is a possible double payment: alert a person.
  It exits 2 like an ordinary divergent copy.
- An exception inside `deliver` during `retry` (for example a corrupt `expected` in the books) is reported as
  `queued` with state `error` but does not count an attempt: it is retried on every `retry` and never reaches
  `needs_review`. Watch for `state: "error"`.

## 3. Configuration and operation (`ap.mjs`)

- `AP_STATE` is a **directory** (default `examples/accounts-payable/.state`); the state is `AP_STATE/ap.sqlite`
  (SQLite in WAL mode, with `-wal` and `-shm` files next to it). Back up the directory, not just the `.sqlite` file,
  or use SQLite's backup API. Keep it on a local disk: SQLite locking on network shares is not reliable.
- `AP_BOOKS` is read only by `init`. Changing the books afterwards needs a new state (or your own migration).
- `AP_RPC` is the only source of chain evidence. There is no built-in second RPC.
- `AP_MAX_ATTEMPTS` (default 5) and `AP_RETRY_BASE_S` (default 30): backoff `base x 2^(attempts-1)` seconds, at most one
  hour, then the delivery is parked. With the defaults the fifth check happens about 7.5 minutes after the first; a
  finalized payment on Aevum can take about 1 to 1.5 hours to become `settle`, so a receipt delivered right after the
  payment is likely to be parked. Raise the attempts or the base for Aevum, or deliver after finality. Both must be
  plain positive numbers: they are not validated, and a non-numeric `AP_MAX_ATTEMPTS` means a delivery is never
  parked.
- Delivering the same receipt again is the explicit re-check of a parked delivery (same delivery id).

## 4. Where the identifiers and keys come from

- **`vendorId`** is the id the payer's **operator** gave the vendor in the vault mandate (`setMandate` with
  `vendorKey("<id>")`, e.g. `vendor-1`). It is not a tax id or a supplier code of your ERP. The operator gives you the
  list; keep a table from your supplier code (or CNPJ) to the vault's `vendorId`. The public vault on Aevum serves one
  vendor at a time.
- **`vault`, `token`, `chainId`, `payee`** come from the payer and the vendor when you agree to be paid this way, and
  are written once in your records. Never copy them from a receipt.
- **`vendorSigner`** is the vendor's signing address for payment requests. Get it from the vendor through a channel
  you already trust (not from a receipt or a request). Rotating it is a change to your records, made the same way.
- **`ap.mjs` does not check the vendor's signature.** It calls the check without `--request`. If you need the signed
  request checked, run `receipt:check --request` (exit 0) before delivering the receipt, or add the `eip712` option in
  your own caller.

## 5. Known limits that affect a caller

- One RPC per check. A receipt that is genuine can be `inconclusive` on a node that is behind (retry). A
  load-balanced RPC whose backends are at different heights can answer the vault read and the transaction lookup
  from different backends; the check then answers `inconclusive` (retry), not `not_paid`: a `not_paid` rests on the
  transaction's own receipt (its logs, in its own block) showing that it did not settle your invoice, and only when
  that receipt is complete and consistent (the transaction asked for, its logs agreeing with its own logs bloom).
  A `mismatch` because the transaction or the declared block is elsewhere needs that block to be at or below the
  RPC's finalized block; a node stuck on a fork below finality, or a load-balanced RPC answering the lookup of the
  transaction or declared block and the read of the finalized block from different backends, can still produce one.
  The check trusts the RPC's answers once they are complete and consistent: an RPC that forges the logs together
  with a matching bloom is believed. If you suspect a faulty RPC, confirm a `not_paid` or such a `mismatch` with
  another one before telling the payer.
- `inconclusive` is never a settle, and it is not always a genuine payment: a forged receipt can also come back
  `inconclusive` (the bloom is a filter with false positives, and a node on a short fork answers like one behind).
  Cap the retries and hand the receipt to a person, as `ap.mjs` does.
- `--json` does not change any decision: it is the same result in a stable shape.
- Amounts are base units (`amountUnits` `"1000000"` for 1.00 of a 6-decimal token): `"1.00"` is `invalid`, `"1"` is a
  1-unit amount and therefore `divergent`.
