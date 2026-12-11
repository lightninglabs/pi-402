import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { type TestContext, test } from "node:test";
import { type AssistantMessage, isRetryableAssistantError, retryAssistantCall } from "@earendil-works/pi-ai";
import { WalletInvoicePayer } from "../src/payer.ts";
import { buildBudgetPolicy } from "../src/policy.ts";
import { makeStreamSimple } from "../src/provider.ts";
import { PaymentOutcomeUnknownError, SendFailedError, WalletService } from "../src/wallet.ts";

const HASH = "ab".repeat(32);

// retryable runs an error message through the classifier Pi uses to decide
// whether to restart a failed turn.
function retryable(message: string): boolean {
	return isRetryableAssistantError({ stopReason: "error", errorMessage: message } as never);
}

// sellerAlways402 is a seller that answers every request with a fresh L402
// challenge, as aperture does for a request with no valid token. It counts
// the challenges it hands out.
async function sellerAlways402(t: TestContext): Promise<{ url: string; challenges: () => number }> {
	let challenges = 0;
	const server = createServer((_req, res) => {
		challenges++;
		res.writeHead(402, { "Content-Type": "application/json" });
		res.end(
			JSON.stringify({
				macaroon: "bWFjYXJvb24=",
				invoice: `lnbcrt5u1fresh${"q".repeat(challenges)}`,
				amount_sat: 500,
				challenge_id: `challenge-${challenges}`,
			}),
		);
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	t.after(() => server.close());
	const { port } = server.address() as AddressInfo;
	return { url: `http://127.0.0.1:${port}/v1`, challenges: () => challenges };
}

// stuckBridge wires a WalletService to a fake WASM bridge whose send goes out
// and then never settles: the activity stream stays silent until the wait
// gives up and closes it. Each send moves the mocked clock past the preimage
// wait, so the wait runs out as soon as the send is out.
function stuckBridge(t: TestContext): { wallet: WalletService; sends: () => number } {
	let sends = 0;
	const wallet = new WalletService();
	(wallet as any).call = async (method: string) => {
		switch (method) {
			case "prepareSend":
				return {
					SendIntentID: `intent-${sends}`,
					PaymentHash: HASH,
					AmountSat: 500,
					ExpectedFeeSat: 3,
					FeeKnown: true,
					ExpectedTotalOutflowSat: 503,
					TotalOutflowKnown: true,
				};
			case "balance":
				return { ConfirmedSat: 100_000 };
			case "subscribe": {
				let release: ((entry: null) => void) | undefined;
				return {
					next: () =>
						new Promise<null>((resolve) => {
							release = resolve;
						}),
					close: () => release?.(null),
				};
			}
			case "sendPrepared":
				sends++;
				setImmediate(() => t.mock.timers.tick(120_000));
				return {};
			default:
				throw new Error(`unexpected wallet call ${method}`);
		}
	};
	return { wallet, sends: () => sends };
}

function paidModel(baseUrl: string) {
	return {
		id: "kimi-k3",
		name: "Kimi K3",
		api: "l402-openai",
		provider: "pi402",
		baseUrl,
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1_000,
		maxTokens: 300,
	} as never;
}

// The flow under test: a payment is dispatched, the preimage never arrives
// and the wallet gives up waiting. The turn must end there, with one send and
// an error Pi does not retry. Everything is the real
// code path (provider, paying fetch, payer, policy, wallet) except the two
// ends: a seller that always answers 402 and a wallet bridge whose send never
// settles. Pi's own retry loop drives the turn with its default budget.
test("a send whose preimage never arrives is paid once and Pi does not restart the turn", async (t) => {
	const seller = await sellerAlways402(t);
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const { wallet, sends } = stuckBridge(t);

	const policy = buildBudgetPolicy({} as never);
	const streamSimple = makeStreamSimple({
		payer: new WalletInvoicePayer(wallet, policy),
		policy,
	});

	let retries = 0;
	const final: AssistantMessage = await retryAssistantCall(
		() => streamSimple(paidModel(seller.url), { messages: [{ role: "user", content: "hi", timestamp: 0 }] }).result(),
		{ enabled: true, maxRetries: 3, baseDelayMs: 1 },
		undefined,
		{
			onRetryScheduled: () => {
				retries++;
				// Let Pi's backoff sleep run out.
				setImmediate(() => t.mock.timers.tick(60_000));
			},
		},
	);

	assert.equal(final.stopReason, "error");
	assert.equal(sends(), 1, "the stuck payment must be the only payment");
	assert.equal(seller.challenges(), 1);
	assert.equal(retries, 0, "Pi must not restart the turn");
	assert.equal(isRetryableAssistantError(final), false, `retryable: ${final.errorMessage}`);
	assert.match(final.errorMessage ?? "", /money may be in flight/);
	assert.match(final.errorMessage ?? "", new RegExp(HASH));
});

test("the outcome-unknown message is not retryable under Pi's patterns", () => {
	const unknown = new PaymentOutcomeUnknownError(HASH, new Error(`timed out waiting for preimage of ${HASH}`));
	assert.equal(retryable(unknown.message), false, unknown.message);

	// The underlying error, which Pi would retry, stays off the message.
	assert.equal(retryable((unknown.cause as Error).message), true);
	assert.doesNotMatch(unknown.message, /timed? ?out/i);
});

// dispatchBridge wires a WalletService to a fake WASM bridge whose activity
// stream delivers the given entries after the send, then ends.
function dispatchBridge(entries: unknown[], sendPrepared: () => Promise<unknown> = async () => ({})) {
	const wallet = new WalletService();
	(wallet as any).call = async (method: string) => {
		switch (method) {
			case "prepareSend":
				return {
					SendIntentID: "intent",
					PaymentHash: HASH,
					AmountSat: 10,
					ExpectedFeeSat: 1,
					FeeKnown: true,
					ExpectedTotalOutflowSat: 11,
					TotalOutflowKnown: true,
				};
			case "balance":
				return { ConfirmedSat: 100_000 };
			case "subscribe":
				return { next: async () => entries.shift() ?? null, close: () => {} };
			case "sendPrepared":
				return sendPrepared();
			default:
				throw new Error(`unexpected wallet call ${method}`);
		}
	};
	return wallet;
}

test("payInvoice reports a send that went quiet or could not be confirmed as outcome unknown", async () => {
	// The stream ends before the send settles or fails.
	await assert.rejects(
		() => dispatchBridge([]).payInvoice("lnbc1", 10),
		(err: Error) =>
			err instanceof PaymentOutcomeUnknownError &&
			err.paymentHash === HASH &&
			/stream ended/.test(String((err.cause as Error).message)),
	);

	// The dispatch call throws: the wallet may have taken the send anyway.
	await assert.rejects(
		() =>
			dispatchBridge([], async () => {
				throw new Error("connection reset");
			}).payInvoice("lnbc1", 10),
		PaymentOutcomeUnknownError,
	);
});

test("payInvoice passes a send the wallet marked failed through as failed", async () => {
	const failed = dispatchBridge([{ Progress: { PaymentHash: HASH }, Status: "failed", FailureReason: "no route" }]);
	await assert.rejects(
		() => failed.payInvoice("lnbc1", 10),
		(err: Error) => err instanceof SendFailedError && /send failed: no route/.test(err.message),
	);
});
