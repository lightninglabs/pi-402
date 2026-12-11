# pi-402/src

## Purpose

The pi-402 extension itself: the code Pi loads to register a paid, L402-settled
model provider backed by an embedded Wavelength wallet.

## Module Structure

- `index.ts` — extension entry (`export default function (pi)`): registers the
  provider, bootstraps the wallet on `session_start`, and wires the wallet
  commands.
- `provider.ts` — `makeStreamSimple`: the provider's `streamSimple`. Builds an
  OpenAI client whose `fetch` is `createPayingFetch(...)` and translates the
  OpenAI SSE stream into Pi's `AssistantMessageEventStream`, text, reasoning
  and tool calls alike (`BlockWriter`). This is the seam that injects payment
  without touching Pi core.
- `payer.ts` — `InvoicePayer` implementations: `MockInvoicePayer` (dev) and
  `WalletInvoicePayer` (delegates to `WalletService`).
- `wallet.ts` — `WalletService`: the embedded Wavelength WASM wrapper
  (`prepareSend` → `sendPrepared` → await preimage; balance; boarding address).
- `policy.ts` — `buildBudgetPolicy`: per-request and daily spend ceilings; the
  daily counter seeds from the receipt ledger on first assertion.
- `store.ts` — durable state under `PI402_DATA_DIR` (default `~/.pi402`):
  `FileTokenStore` (paid L402 tokens, atomic rewrite, 0600) and
  `FileReceiptLog` (append-only NDJSON spend ledger).
- `pending.ts`: `PendingPayments` writes a send to the ledger as a pending
  line before dispatch. One left without an outcome refuses new payments for
  its seller and model (`PaymentPendingError`) until
  `WalletService.lookupSend` reports it settled or failed; only the wallet
  named on the line (`walletIdentity`) can end it as failed. Each send has
  an attempt id, and outcomes name the attempt they end. An invoice whose
  hash is already in the ledger is never sent again (`InvoiceReusedError`),
  checked before and after writing the line. `/receipts` lists
  such payments, and `/receipts forget <hash>` clears one by hand.
- `purchases.ts`: `ScopePurchases` lets one call at a time buy a token for
  a seller and model. A call that reached a payment while another was
  buying waits, then sends its request again (`PurchasedMeanwhile`)
  instead of paying the challenge it held: with the token bought, or for a
  fresh challenge if that purchase failed. It also records whether a
  response sent with the last token bought has brought at least one chunk
  and then ended or was stopped; a 402 while that token is new and no
  response sent with it has done so or is streaming ends the call with
  `SellerRefusedTokenError` instead of a payment.
- `commands.ts` — `/wallet`, `/fund`, `/deposit`, `/balance`, `/receipts`. Two
  funding paths: `/fund <sats>` returns a BOLT11 invoice (wallet `receive`,
  settled through an inbound swap in seconds), `/deposit` returns an on-chain
  boarding address (a confirmation plus an Ark round before it is spendable).

## Invariants

- `streamSimple` owns the whole request path; payment is injected here, nowhere
  in Pi core. The OpenAI client sets `maxRetries: 0` so the paying fetch owns
  retry semantics and the SDK never re-enters it to double-pay.
- The token cache is per provider instance and file-backed outside mock mode,
  so paid tokens are reused until expiry, across process restarts, and retries
  never re-pay. Every settled payment appends a self-verifying receipt
  (`sha256(preimage) == payment_hash`) to the ledger; mock-mode spends never
  touch either file.
- After `sendPrepared`, a failure other than the wallet marking the send failed
  surfaces as `PaymentOutcomeUnknownError`. Its message avoids the phrases Pi's
  turn retry matches, and the provider reports it word for word
  (`paymentHold`), since the OpenAI SDK swaps a fetch error that mentions a
  timeout for its own "Request timed out.".
- The budget policy runs before any wallet action, and the wallet re-asserts the
  per-request ceiling on the *quoted total outflow* (invoice principal plus swap
  fee) after `prepareSend`, before dispatching `send`/`sendPrepared`. The daily
  cap is checked on that total too (`assertQuotedOutflow`). A quote without a
  fee (`total_outflow_known: false`) is prepared again with `max_fee_sat` set to
  Wavelength's default fee cap (1%, at least 10 sat), cut to the room left under
  the ceiling, and the limits use that bound. A stated zero
  total is a real zero (credit covers the invoice). The wallet also refuses an
  outflow above the confirmed balance (`assertCanAfford`).

## Status / TODO

- `provider.ts` streams text, reasoning and tool calls. Declaring Pi's tools on
  the request is not optional: Pi's system prompt tells the model it has tools
  either way, so a request that omits them leaves a model like Kimi K3 emitting
  its own native tool-call syntax as ordinary assistant text. Images on the
  input side are still unmapped.
- `wallet.ts` implements both backends: the sidecar HTTP/JSON gateway
  (`PI402_WALLETD_GATEWAY`) and the embedded WASM bridge. Both run
  `prepareSend` → open settle stream → `send`/`sendPrepared` → read preimage,
  which arrives on the settled entry, so the real payer path is live.
- Run with `PI402_MOCK_PAYER=1` to exercise the loop without spending sats.
