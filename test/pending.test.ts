import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, realpath, symlink } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { type TestContext, test } from "node:test";
import { type AssistantMessage, isRetryableAssistantError, retryAssistantCall } from "@earendil-works/pi-ai";
import { registerReceiptCommands } from "../src/commands.ts";
import { WalletInvoicePayer } from "../src/payer.ts";
import { InvoiceReusedError, PaymentPendingError, PendingPayments } from "../src/pending.ts";
import { buildBudgetPolicy } from "../src/policy.ts";
import { makeStreamSimple } from "../src/provider.ts";
import { FileReceiptLog } from "../src/store.ts";
import { type SendLookup, WalletService, walletIdentity } from "../src/wallet.ts";

// Each send pays its own invoice, so each has its own preimage and hash.
const preimage = (n: number) => n.toString(16).padStart(2, "0").repeat(32);
const hashOf = (preimageHex: string) => createHash("sha256").update(Buffer.from(preimageHex, "hex")).digest("hex");

const KIMI = "moonshotai/Kimi-K3";
const GLM = "zai-org/GLM-5.2";

// seller answers a request that presents an L402 credential with a short
// streamed completion, and anything else with a fresh L402 challenge, as
// aperture does.
async function seller(t: TestContext): Promise<{ url: string; challenges: () => number }> {
	let challenges = 0;
	const server = createServer((req, res) => {
		if (req.headers.authorization?.startsWith("L402 ")) {
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.write(`data: ${JSON.stringify({ id: "1", choices: [{ index: 0, delta: { content: "hi" } }] })}\n\n`);
			res.write(
				`data: ${JSON.stringify({ id: "1", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`,
			);
			res.end("data: [DONE]\n\n");
			return;
		}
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

// Bridge is a fake WASM wallet bridge. Each prepareSend quotes a new invoice
// (503 sat with fees). A send either settles at once or, when stuck, goes
// quiet until the preimage wait gives up. history is the send history the
// wallet's list reports, by payment hash.
interface Bridge {
	wallet: WalletService;
	sends: () => number;
	sentHashes: string[];
	stuck: boolean;
	// fixed quotes the same invoice on every prepareSend; failWith makes each
	// send fail with that reason.
	fixed: boolean;
	failWith?: string;
	history: Map<string, { Status: string; Preimage?: string; FailureReason?: string }>;
}

function bridge(t: TestContext, first: number): Bridge {
	let quote = first - 1;
	const state: Bridge = {
		wallet: new WalletService(),
		sends: () => state.sentHashes.length,
		sentHashes: [],
		stuck: false,
		fixed: false,
		history: new Map(),
	};
	(state.wallet as any).call = async (method: string) => {
		switch (method) {
			case "prepareSend":
				if (!state.fixed || quote < first) {
					quote++;
				}
				return {
					SendIntentID: `intent-${quote}`,
					PaymentHash: hashOf(preimage(quote)),
					AmountSat: 500,
					ExpectedFeeSat: 3,
					FeeKnown: true,
					ExpectedTotalOutflowSat: 503,
					TotalOutflowKnown: true,
				};
			case "balance":
				return { ConfirmedSat: 100_000 };
			case "subscribe": {
				const settled = preimage(quote);
				if (state.failWith) {
					const reason = state.failWith;
					return {
						next: async () => ({
							Progress: { PaymentHash: hashOf(settled) },
							Status: "failed",
							FailureReason: reason,
						}),
						close: () => {},
					};
				}
				if (!state.stuck) {
					return {
						next: async () => ({
							Progress: { PaymentHash: hashOf(settled), Preimage: settled },
							Status: "complete",
						}),
						close: () => {},
					};
				}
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
				state.sentHashes.push(hashOf(preimage(quote)));
				if (state.stuck) {
					setImmediate(() => t.mock.timers.tick(120_000));
				}
				return {};
			case "list": {
				const Entries = [...state.history].map(([hash, entry]) => ({
					Status: entry.Status,
					FailureReason: entry.FailureReason,
					Progress: { PaymentHash: hash, Preimage: entry.Preimage },
				}));
				return { Activity: { Entries, HasMore: false } };
			}
			default:
				throw new Error(`unexpected wallet call ${method}`);
		}
	};
	return state;
}

// session is one Pi process: the provider, payer, policy and pending records
// the extension wires, over the ledger in dir and the given wallet bridge.
function session(dir: string, wallet: WalletService, now?: () => number) {
	const ledger = new FileReceiptLog(join(dir, "receipts.ndjson"));
	const pending = new PendingPayments(ledger, { wallet, now });
	const policy = buildBudgetPolicy({} as never, ledger);
	const streamSimple = makeStreamSimple({
		payer: new WalletInvoicePayer(wallet, policy, undefined, pending),
		policy,
		pending,
		receiptLog: ledger,
		wireModelId: (id) => id,
	});
	return { ledger, pending, streamSimple };
}

function paidModel(baseUrl: string, id: string) {
	return {
		id,
		name: id,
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

// ask sends one prompt through Pi's retry loop with its default budget, and
// returns the final message and how many restarts Pi scheduled.
async function ask(
	t: TestContext,
	streamSimple: ReturnType<typeof makeStreamSimple>,
	baseUrl: string,
	model: string,
): Promise<{ final: AssistantMessage; retries: number }> {
	let retries = 0;
	const final = await retryAssistantCall(
		() =>
			streamSimple(paidModel(baseUrl, model), {
				messages: [{ role: "user", content: "hi", timestamp: 0 }],
			}).result(),
		{ enabled: true, maxRetries: 3, baseDelayMs: 1 },
		undefined,
		{
			onRetryScheduled: () => {
				retries++;
				setImmediate(() => t.mock.timers.tick(60_000));
			},
		},
	);
	return { final, retries };
}

// stuckFirstRun is the first Pi process: one prompt whose send goes out and
// never settles, as the stuck-payment test drives it, over the ledger in a
// new data dir. It returns the dir and the stuck payment's hash.
async function stuckFirstRun(t: TestContext, url: string): Promise<{ dir: string; hash: string }> {
	const dir = await mkdtemp(join(tmpdir(), "pi402-pending-"));
	const first = bridge(t, 1);
	first.stuck = true;
	t.mock.timers.enable({ apis: ["setTimeout"] });
	try {
		const { final, retries } = await ask(t, session(dir, first.wallet).streamSimple, url, KIMI);
		assert.equal(first.sends(), 1);
		assert.equal(retries, 0);
		assert.match(final.errorMessage ?? "", /money may be in flight/);
	} finally {
		t.mock.timers.reset();
	}
	return { dir, hash: first.sentHashes[0] as string };
}

test("a send left without an outcome holds off the next payment for its model after a restart", async (t) => {
	const shop = await seller(t);
	const { dir, hash } = await stuckFirstRun(t, shop.url);

	// Restart: a new process over the same data dir, whose wallet still
	// shows the send in flight.
	const second = bridge(t, 2);
	second.history.set(hash, { Status: "pending" });
	const restarted = session(dir, second.wallet);

	const { final, retries } = await ask(t, restarted.streamSimple, shop.url, KIMI);
	assert.equal(second.sends(), 0, "nothing may be paid while the first send may still settle");
	assert.equal(retries, 0, "Pi must not restart the turn");
	assert.equal(isRetryableAssistantError(final), false, `retryable: ${final.errorMessage}`);
	assert.match(final.errorMessage ?? "", /earlier Lightning payment for this model/);
	assert.match(final.errorMessage ?? "", new RegExp(hash));

	// The stuck amount still counts toward the day after the restart.
	assert.equal(await restarted.ledger.spentTodaySat(), 503);

	// Another model at the same seller is not held off.
	const other = await ask(t, restarted.streamSimple, shop.url, GLM);
	assert.equal(other.final.stopReason, "stop", other.final.errorMessage);
	assert.equal(second.sends(), 1);
});

test("a send the wallet later shows settled gets its receipt and frees the model", async (t) => {
	const shop = await seller(t);
	const { dir, hash } = await stuckFirstRun(t, shop.url);

	const second = bridge(t, 2);
	second.history.set(hash, { Status: "complete", Preimage: preimage(1) });
	const restarted = session(dir, second.wallet);

	const { final } = await ask(t, restarted.streamSimple, shop.url, KIMI);
	assert.equal(final.stopReason, "stop", final.errorMessage);
	assert.equal(second.sends(), 1);

	// The late settle is a receipt like any other, dated when it was sent and
	// stamped with its model, and is counted once.
	const receipts = await restarted.ledger.readAll();
	const late = receipts.find((r) => r.paymentHash === hash);
	assert.equal(late?.preimageHex, preimage(1));
	assert.equal(late?.paidSat, 503);
	assert.equal(late?.model, KIMI);
	assert.deepEqual((await restarted.ledger.readLedger()).open, []);
	assert.equal(await restarted.ledger.spentTodaySat(), 1006);
});

test("a send the wallet shows failed frees the model and leaves the day", async (t) => {
	const shop = await seller(t);
	const { dir, hash } = await stuckFirstRun(t, shop.url);
	const second = bridge(t, 2);
	second.history.set(hash, { Status: "failed", FailureReason: "no route" });
	const restarted = session(dir, second.wallet);

	assert.deepEqual(await restarted.pending.review(), []);
	assert.equal(await restarted.ledger.spentTodaySat(), 0);

	const { final } = await ask(t, restarted.streamSimple, shop.url, KIMI);
	assert.equal(final.stopReason, "stop", final.errorMessage);
	assert.equal(second.sends(), 1);
});

// The wallet may add a send's row only once its pay worker is running, so a
// send it does not list is not proof that nothing was sent until the line is
// older than the preimage wait plus a margin.
test("a send the wallet does not list holds until it is old, then frees the model", async (t) => {
	const shop = await seller(t);
	const { dir, hash } = await stuckFirstRun(t, shop.url);
	const second = bridge(t, 2);

	const soon = session(dir, second.wallet);
	assert.deepEqual(
		(await soon.pending.review()).map((r) => r.paymentHash),
		[hash],
	);
	assert.equal(await soon.ledger.spentTodaySat(), 503);

	const later = Date.now() + 181_000;
	const restarted = session(dir, second.wallet, () => later);
	assert.deepEqual(await restarted.pending.review(), []);
	assert.equal(await restarted.ledger.spentTodaySat(), 0);

	const { final } = await ask(t, restarted.streamSimple, shop.url, KIMI);
	assert.equal(final.stopReason, "stop", final.errorMessage);
	assert.equal(second.sends(), 1);
});

test("the refusal message is not retryable under Pi's patterns", () => {
	const refused = new PaymentPendingError([hashOf(preimage(1)), hashOf(preimage(2))]);
	assert.equal(
		isRetryableAssistantError({ stopReason: "error", errorMessage: refused.message } as never),
		false,
		refused.message,
	);
});

// pendingLedger is a ledger in a new data dir holding one pending payment.
async function pendingLedger(pid = process.pid, timestamp = new Date().toISOString()) {
	const ledger = new FileReceiptLog(join(await mkdtemp(join(tmpdir(), "pi402-pending-")), "receipts.ndjson"));
	const hash = hashOf(preimage(1));
	await ledger.storePending({
		status: "pending",
		paymentHash: hash,
		attempt: "a1",
		amountSat: 500,
		paidSat: 503,
		invoice: "lnbcrt5u1fresh",
		timestamp,
		origin: "http://127.0.0.1:1",
		model: KIMI,
		pid,
	});
	return { ledger, hash };
}

const lookup = (answer: SendLookup | Error) => ({
	lookupSend: async () => {
		if (answer instanceof Error) {
			throw answer;
		}
		return answer;
	},
});

test("a settle whose preimage does not match, or a lookup that fails, keeps the hold", async () => {
	for (const wallet of [
		lookup({ state: "settled", preimageHex: preimage(2) }),
		lookup(new Error("wallet not started")),
		undefined,
	]) {
		const { ledger, hash } = await pendingLedger(process.pid + 1, "2026-01-01T00:00:00Z");
		const pending = new PendingPayments(ledger, { wallet });
		await assert.rejects(
			() => pending.assertNoneOpen({ origin: "http://127.0.0.1:1", model: KIMI }),
			(err: Error) => err instanceof PaymentPendingError && err.paymentHashes[0] === hash,
		);
		assert.deepEqual(await ledger.readAll(), []);
	}
});

test("a payment another live session is waiting on does not hold off, one it left behind does", async () => {
	const scope = { origin: "http://127.0.0.1:1", model: KIMI };
	const { ledger } = await pendingLedger(process.pid + 1);
	const unasked = lookup(new Error("must not be asked"));

	await new PendingPayments(ledger, { wallet: unasked, isProcessAlive: () => true }).assertNoneOpen(scope);

	// The other session exited, or has waited longer than its preimage wait.
	await assert.rejects(
		() => new PendingPayments(ledger, { isProcessAlive: () => false }).assertNoneOpen(scope),
		PaymentPendingError,
	);
	const later = Date.now() + 181_000;
	await assert.rejects(
		() => new PendingPayments(ledger, { isProcessAlive: () => true, now: () => later }).assertNoneOpen(scope),
		PaymentPendingError,
	);
});

// receiptsCommand registers /receipts against a fake Pi and returns a runner
// that records what it shows.
function receiptsCommand(ledger: FileReceiptLog, pending: PendingPayments) {
	let handler: ((args: string, ctx: any) => Promise<void>) | undefined;
	registerReceiptCommands(
		{
			registerCommand: (_name: string, cmd: any) => {
				handler = cmd.handler;
			},
		} as any,
		ledger,
		pending,
	);
	return async (args: string) => {
		const shown: [string, string][] = [];
		await handler?.(args, { ui: { notify: (text: string, level: string) => shown.push([text, level]) } });
		return shown;
	};
}

test("/receipts lists a payment without an outcome, and forget clears it by hand", async () => {
	const scope = { origin: "http://127.0.0.1:1", model: KIMI };
	const { ledger, hash } = await pendingLedger(process.pid + 1, "2026-01-01T00:00:00Z");
	const pending = new PendingPayments(ledger, { wallet: lookup({ state: "pending" }) });
	const receipts = receiptsCommand(ledger, pending);

	const [[listed, level]] = await receipts("");
	assert.equal(level, "warning");
	assert.match(listed, new RegExp(`503 sat  ${KIMI.replace("/", "\\/")}  ${hash}`));
	assert.match(listed, /\/receipts forget <hash>/);

	const [[cleared]] = await receipts(`forget ${hash}`);
	assert.match(cleared, /Cleared payment/);
	await pending.assertNoneOpen(scope);
	assert.deepEqual(await receipts(""), [["No payments recorded yet.", "info"]]);

	// Its amount still counts toward the day it was sent.
	assert.equal(await ledger.spentTodaySat(new Date("2026-01-01T12:00:00Z")), 503);
	assert.match((await receipts(`forget ${hash}`))[0]?.[0] ?? "", /No payment .* is waiting/);
});

test("the payer ends the record of a send the wallet marks failed, and sends nothing it could not record", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "pi402-pending-"));
	const ledger = new FileReceiptLog(join(dir, "receipts.ndjson"));
	const pending = new PendingPayments(ledger);
	const policy = buildBudgetPolicy({} as never);

	const failing = bridge(t, 1);
	failing.stuck = false;
	(failing.wallet as any).call = ((call) => async (method: string, req: any) => {
		if (method === "subscribe") {
			return {
				next: async () => ({
					Progress: { PaymentHash: hashOf(preimage(1)) },
					Status: "failed",
					FailureReason: "no route",
				}),
				close: () => {},
			};
		}
		return call(method, req);
	})((failing.wallet as any).call);

	const input = { invoice: "lnbcrt5u1fresh", amountSat: 500, challengeId: "c" };
	await assert.rejects(
		() => new WalletInvoicePayer(failing.wallet, policy, undefined, pending).payInvoice(input),
		/send failed: no route/,
	);
	assert.equal(failing.sends(), 1);
	assert.deepEqual((await ledger.readLedger()).open, []);
	assert.equal(await ledger.spentTodaySat(), 0);

	// A ledger that cannot be written stops the payment before the send.
	const unwritable = new PendingPayments({
		...ledger,
		readLedger: () => ledger.readLedger(),
		firstLineFor: (hash) => ledger.firstLineFor(hash),
		store: (r) => ledger.store(r),
		storeOutcome: (r) => ledger.storeOutcome(r),
		storePending: async () => {
			throw new Error("disk full");
		},
	});
	const blocked = bridge(t, 5);
	await assert.rejects(
		() => new WalletInvoicePayer(blocked.wallet, policy, undefined, unwritable).payInvoice(input),
		/disk full/,
	);
	assert.equal(blocked.sends(), 0);
});

// Two sessions can find the same stuck payment settled in the wallet at the
// same moment. Both write its receipt; it is still one payment.
test("two sessions receipting the same late settle count it once", async () => {
	const { ledger, hash } = await pendingLedger(process.pid + 1, "2026-01-01T00:00:00Z");
	let release: () => void = () => {};
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	const wallet = {
		lookupSend: async (): Promise<SendLookup> => {
			await gate;
			return { state: "settled", preimageHex: preimage(1) };
		},
	};
	const one = new PendingPayments(ledger, { wallet, isProcessAlive: () => false });
	const two = new PendingPayments(ledger, { wallet, isProcessAlive: () => false });

	const reviews = Promise.all([one.review(), two.review()]);
	setTimeout(release, 20);
	assert.deepEqual(await reviews, [[], []]);

	const receipts = await ledger.readAll();
	assert.deepEqual(
		receipts.map((r) => [r.paymentHash, r.reconciled]),
		[[hash, true]],
	);
	assert.equal(await ledger.spentTodaySat(new Date("2026-01-01T12:00:00Z")), 503);
});

// The buyer loop writes the receipt after the payer returns, and swallows a
// failed write. The payment must not then stay live in this process for good:
// the next review finds it settled in the wallet and writes the receipt.
test("a settled payment whose receipt write failed is receipted from the wallet", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "pi402-pending-"));
	const ledger = new FileReceiptLog(join(dir, "receipts.ndjson"));
	const wallet = bridge(t, 1);
	const pending = new PendingPayments(ledger, { wallet: wallet.wallet });
	const policy = buildBudgetPolicy({} as never);
	const scope = { origin: "http://127.0.0.1:1", model: KIMI };

	// The payer settles; the buyer loop's receipt never reaches the ledger.
	await new WalletInvoicePayer(wallet.wallet, policy, undefined, pending).payInvoice({
		invoice: "lnbcrt5u1fresh",
		amountSat: 500,
		challengeId: "c",
		scope,
	});
	wallet.history.set(hashOf(preimage(1)), { Status: "complete", Preimage: preimage(1) });

	assert.deepEqual(await pending.review(), []);
	const receipts = await ledger.readAll();
	assert.equal(receipts.length, 1);
	assert.equal(receipts[0]?.preimageHex, preimage(1));
	assert.deepEqual((await ledger.readLedger()).open, []);
});

// A line this process is still waiting on is not looked up: the wallet may
// not list the send yet, and the payment is not stuck.
test("a payment this process is still waiting on is not looked up", async () => {
	const ledger = new FileReceiptLog(join(await mkdtemp(join(tmpdir(), "pi402-pending-")), "receipts.ndjson"));
	let lookups = 0;
	const pending = new PendingPayments(ledger, {
		wallet: {
			lookupSend: async () => {
				lookups++;
				return { state: "failed", reason: "x" };
			},
		},
	});
	const scope = { origin: "http://127.0.0.1:1", model: KIMI };
	await pending.begin({ paymentHash: hashOf(preimage(1)), amountSat: 500, outflowSat: 503, invoice: "i", scope });

	await pending.assertNoneOpen(scope);
	assert.equal(lookups, 0);
	assert.equal((await ledger.readLedger()).open.length, 1);
});

// A session that stops waiting marks the line, so another session checks the
// wallet at once rather than take the payment for one still in flight.
test("a payment another session abandoned holds off at once", async () => {
	const scope = { origin: "http://127.0.0.1:1", model: KIMI };
	const { ledger, hash } = await pendingLedger(process.pid + 1);
	await ledger.storeOutcome({
		status: "abandoned",
		paymentHash: hash,
		attempt: "a1",
		timestamp: new Date().toISOString(),
	});

	const pending = new PendingPayments(ledger, { wallet: lookup({ state: "pending" }), isProcessAlive: () => true });
	await assert.rejects(() => pending.assertNoneOpen(scope), PaymentPendingError);
});

test("the payer marks a send it stops waiting on as abandoned", async (t) => {
	const ledger = new FileReceiptLog(join(await mkdtemp(join(tmpdir(), "pi402-pending-")), "receipts.ndjson"));
	const stuck = bridge(t, 1);
	stuck.stuck = true;
	t.mock.timers.enable({ apis: ["setTimeout"] });
	try {
		await assert.rejects(
			() =>
				new WalletInvoicePayer(
					stuck.wallet,
					buildBudgetPolicy({} as never),
					undefined,
					new PendingPayments(ledger),
				).payInvoice({
					invoice: "lnbcrt5u1fresh",
					amountSat: 500,
					challengeId: "c",
				}),
			/money may be in flight/,
		);
	} finally {
		t.mock.timers.reset();
	}
	assert.deepEqual(
		(await ledger.readLedger()).open.map((p) => p.abandoned),
		[true],
	);
});

test("the hold is scoped to the seller origin and the model; a line without a scope holds every model", async () => {
	const { ledger } = await pendingLedger(process.pid + 1, "2026-01-01T00:00:00Z");
	const pending = new PendingPayments(ledger, { wallet: lookup({ state: "pending" }), isProcessAlive: () => false });

	await pending.assertNoneOpen({ origin: "http://127.0.0.2:1", model: KIMI });
	await pending.assertNoneOpen({ origin: "http://127.0.0.1:1", model: GLM });
	await assert.rejects(
		() => pending.assertNoneOpen({ origin: "http://127.0.0.1:1", model: KIMI }),
		PaymentPendingError,
	);

	const unscoped = new FileReceiptLog(join(await mkdtemp(join(tmpdir(), "pi402-pending-")), "receipts.ndjson"));
	await unscoped.storePending({
		status: "pending",
		paymentHash: hashOf(preimage(3)),
		attempt: "a3",
		amountSat: 500,
		paidSat: 503,
		invoice: "i",
		timestamp: "2026-01-01T00:00:00Z",
		pid: process.pid + 1,
	});
	const any = new PendingPayments(unscoped, { wallet: lookup({ state: "pending" }), isProcessAlive: () => false });
	await assert.rejects(() => any.assertNoneOpen({ origin: "http://127.0.0.2:1", model: GLM }), PaymentPendingError);
});

test("a refused payment spends no budget", async (t) => {
	const shop = await seller(t);
	let asked = 0;
	const streamSimple = makeStreamSimple({
		payer: new WalletInvoicePayer(bridge(t, 1).wallet, { assertQuotedOutflow() {} }),
		policy: {
			assertAllowed: async () => {
				asked++;
			},
		},
		pending: {
			assertNoneOpen: async () => {
				throw new PaymentPendingError([hashOf(preimage(1))]);
			},
		},
		wireModelId: (id) => id,
	});

	const { final } = await ask(t, streamSimple, shop.url, KIMI);
	assert.match(final.errorMessage ?? "", /earlier Lightning payment/);
	assert.equal(asked, 0, "the budget policy must not count a refused payment");
});

test("forget matches a payment hash in either case", async () => {
	const { ledger, hash } = await pendingLedger(process.pid + 1, "2026-01-01T00:00:00Z");
	const pending = new PendingPayments(ledger, { wallet: lookup({ state: "pending" }), isProcessAlive: () => false });
	assert.equal(await pending.forget(hash.toUpperCase()), true);
	await pending.assertNoneOpen({ origin: "http://127.0.0.1:1", model: KIMI });

	// A wallet that quotes the hash in upper case is matched the same way.
	const upper = hashOf(preimage(4)).toUpperCase();
	await ledger.storePending({
		status: "pending",
		paymentHash: upper,
		attempt: "a4",
		amountSat: 500,
		paidSat: 503,
		invoice: "i",
		timestamp: "2026-01-01T00:00:00Z",
		pid: process.pid + 1,
	});
	assert.equal(await pending.forget(upper.toLowerCase()), true);
	await pending.assertNoneOpen({ origin: "http://127.0.0.1:1", model: KIMI });
});

// Sessions on different wallets can share one ledger. A wallet that did not
// send a payment has nothing to say about whether it failed.
test("only the wallet that sent a payment can end it as failed or not listed", async () => {
	const scope = { origin: "http://127.0.0.1:1", model: KIMI };
	const ledger = new FileReceiptLog(join(await mkdtemp(join(tmpdir(), "pi402-pending-")), "receipts.ndjson"));
	let now = Date.parse("2026-12-11T10:00:00Z");
	const day = () => new Date(now);
	const hash = hashOf(preimage(1));

	const a = new PendingPayments(ledger, {
		wallet: lookup({ state: "pending" }),
		walletId: "embedded:regtest:/a",
		now: () => now,
		isProcessAlive: () => false,
	});
	await a.abandon(await a.begin({ paymentHash: hash, amountSat: 500, outflowSat: 503, invoice: "i", scope }));
	assert.equal((await ledger.readLedger()).open[0]?.record.wallet, "embedded:regtest:/a");

	now += 4 * 60_000;
	for (const answer of [{ state: "absent" }, { state: "failed", reason: "no route" }] as SendLookup[]) {
		const b = new PendingPayments(ledger, {
			wallet: lookup(answer),
			walletId: "embedded:signet:/b",
			now: () => now,
			isProcessAlive: () => false,
		});
		assert.equal((await b.review()).length, 1, answer.state);
		await assert.rejects(() => a.assertNoneOpen(scope), PaymentPendingError);
		assert.equal(await ledger.spentTodaySat(day()), 503);
	}

	// The wallet that sent it can.
	const again = new PendingPayments(ledger, {
		wallet: lookup({ state: "absent" }),
		walletId: "embedded:regtest:/a",
		now: () => now,
		isProcessAlive: () => false,
	});
	assert.deepEqual(await again.review(), []);
	assert.equal(await ledger.spentTodaySat(day()), 0);
});

test("a line that names no wallet is ended by any wallet's answer", async () => {
	const { ledger } = await pendingLedger(process.pid + 1, "2026-01-01T00:00:00Z");
	const pending = new PendingPayments(ledger, {
		wallet: lookup({ state: "failed", reason: "x" }),
		walletId: "embedded:regtest:/b",
		isProcessAlive: () => false,
	});
	assert.deepEqual(await pending.review(), []);
});

test("walletIdentity names a gateway one way however its address is spelled, without credentials", (t) => {
	const saved = { ...process.env };
	t.after(() => {
		process.env = saved;
	});
	const id = (gateway: string) => {
		process.env.PI402_WALLETD_GATEWAY = gateway;
		return walletIdentity();
	};
	assert.equal(id("http://user:secret@127.0.0.1:10031/base/?token=x"), "gateway:http://localhost:10031/base");
	for (const same of [
		"http://localhost:10031",
		"http://LOCALHOST:10031//",
		"http://127.0.0.1:10031/",
		"http://[::1]:10031",
	]) {
		assert.equal(id(same), "gateway:http://localhost:10031", same);
	}
	assert.equal(id("https://h:443/"), id("https://h"));
	assert.notEqual(id("http://localhost:10032"), id("http://localhost:10031"));
	assert.notEqual(id("https://localhost:10031"), id("http://localhost:10031"));
	assert.equal(id("localhost:10031"), "gateway:invalid");
});

test("walletIdentity names a wallet directory one way through symlinks and relative paths", async (t) => {
	const saved = { ...process.env };
	t.after(() => {
		process.env = saved;
	});
	delete process.env.PI402_WALLETD_GATEWAY;
	delete process.env.PI402_WALLET_DIR;
	const base = await realpath(await mkdtemp(join(tmpdir(), "pi402-id-")));
	await mkdir(join(base, "real", "wallet"), { recursive: true });
	await symlink(join(base, "real"), join(base, "link"));
	const id = (env: Record<string, string | undefined>) => {
		for (const [key, value] of Object.entries(env)) {
			if (value === undefined) {
				delete process.env[key];
			} else {
				process.env[key] = value;
			}
		}
		return walletIdentity();
	};

	const expected = `embedded:signet:${join(base, "real", "wallet")}`;
	assert.equal(id({ PI402_NETWORK: "signet", PI402_DATA_DIR: join(base, "real") }), expected);
	assert.equal(id({ PI402_DATA_DIR: `${join(base, "link")}/` }), expected);
	assert.equal(
		id({ PI402_DATA_DIR: undefined, PI402_WALLET_DIR: relative(process.cwd(), join(base, "link", "wallet")) }),
		expected,
	);

	// A wallet directory not made yet is named as it will be once it is.
	assert.equal(
		id({ PI402_WALLET_DIR: join(base, "link", "fresh", "wallet") }),
		`embedded:signet:${join(base, "real", "fresh", "wallet")}`,
	);

	assert.equal(id({ PI402_NETWORK: undefined }), id({ PI402_NETWORK: "regtest" }));
	assert.notEqual(id({ PI402_NETWORK: "signet" }), id({ PI402_NETWORK: "regtest" }));
});

test("a gateway address that is not an http or https URL is refused at startup", async (t) => {
	const saved = { ...process.env };
	t.after(() => {
		process.env = saved;
	});
	process.env.PI402_DATA_DIR = await mkdtemp(join(tmpdir(), "pi402-gw-"));
	process.env.PI402_WALLETD_GATEWAY = "localhost:10031";
	await assert.rejects(() => new WalletService().startAndUnlock(), /PI402_WALLETD_GATEWAY must be an http/);
});

// Writing the "abandoned" line is a courtesy to other sessions. If it fails,
// the caller must still learn that the outcome is unknown.
test("a ledger that cannot record the abandon still reports the outcome as unknown", async (t) => {
	const ledger = new FileReceiptLog(join(await mkdtemp(join(tmpdir(), "pi402-pending-")), "receipts.ndjson"));
	const pending = new PendingPayments({
		readLedger: () => ledger.readLedger(),
		firstLineFor: (hash) => ledger.firstLineFor(hash),
		store: (r) => ledger.store(r),
		storePending: (r) => ledger.storePending(r),
		storeOutcome: async () => {
			throw new Error("disk full");
		},
	});
	const stuck = bridge(t, 1);
	stuck.stuck = true;
	const warn = console.warn;
	console.warn = () => {};
	t.mock.timers.enable({ apis: ["setTimeout"] });
	try {
		await assert.rejects(
			() =>
				new WalletInvoicePayer(stuck.wallet, buildBudgetPolicy({} as never), undefined, pending).payInvoice({
					invoice: "lnbcrt5u1fresh",
					amountSat: 500,
					challengeId: "c",
				}),
			/money may be in flight/,
		);
	} finally {
		t.mock.timers.reset();
		console.warn = warn;
	}
	assert.equal((await ledger.readLedger()).open.length, 1);
});

test("a send not listed whose line has an unreadable time keeps holding", async () => {
	const { ledger } = await pendingLedger(process.pid + 1, "not a time");
	const pending = new PendingPayments(ledger, { wallet: lookup({ state: "absent" }), isProcessAlive: () => false });
	assert.equal((await pending.review()).length, 1);
});

// An invoice is sent at most once. Whatever became of an earlier send of it,
// in this or another session or wallet, a new payment of it is refused
// before anything is written or sent.
test("an invoice already in the ledger is refused before it is sent, whatever became of it", async () => {
	const scope = { origin: "http://127.0.0.1:1", model: KIMI };
	const hash = hashOf(preimage(1));
	const send = { paymentHash: hash.toUpperCase(), amountSat: 500, outflowSat: 503, invoice: "i", scope };
	const earlier: Record<string, (ledger: FileReceiptLog) => Promise<void>> = {
		"still pending": async (ledger) => {
			await new PendingPayments(ledger, { walletId: "elsewhere" }).begin({ ...send, paymentHash: hash });
		},
		failed: async (ledger) => {
			const other = new PendingPayments(ledger);
			await other.fail(await other.begin({ ...send, paymentHash: hash }), "no route");
		},
		forgotten: async (ledger) => {
			const other = new PendingPayments(ledger, { isProcessAlive: () => false });
			await other.abandon(await other.begin({ ...send, paymentHash: hash }));
			await other.forget(hash);
		},
		receipted: async (ledger) => {
			await ledger.store({
				paymentHash: hash,
				amountSat: 500,
				paidSat: 503,
				invoice: "i",
				preimageHex: preimage(1),
				url: "u",
				timestamp: new Date().toISOString(),
			});
		},
	};
	for (const [name, write] of Object.entries(earlier)) {
		const path = join(await mkdtemp(join(tmpdir(), "pi402-pending-")), "receipts.ndjson");
		const ledger = new FileReceiptLog(path);
		await write(ledger);
		const before = await readFile(path, "utf8");
		const pending = new PendingPayments(ledger);
		await assert.rejects(() => pending.begin(send), InvoiceReusedError, name);
		assert.equal(await readFile(path, "utf8"), before, name);
	}
});

// Two sessions can both find an invoice new and both write a pending line.
// Only the one whose line is first goes ahead; the other ends its own line
// as not sent.
test("two sessions that both find an invoice new send it at most once", async () => {
	const scope = { origin: "http://127.0.0.1:1", model: KIMI };
	const ledger = new FileReceiptLog(join(await mkdtemp(join(tmpdir(), "pi402-pending-")), "receipts.ndjson"));
	const send = { paymentHash: hashOf(preimage(1)), amountSat: 500, outflowSat: 503, invoice: "i", scope };
	const first = await new PendingPayments(ledger).begin(send);

	// The second session read the ledger before the first wrote its line.
	let stale = true;
	const late = new PendingPayments({
		readLedger: () => ledger.readLedger(),
		firstLineFor: async (hash) => {
			if (stale) {
				stale = false;
				return undefined;
			}
			return ledger.firstLineFor(hash);
		},
		store: (r) => ledger.store(r),
		storePending: (r) => ledger.storePending(r),
		storeOutcome: (r) => ledger.storeOutcome(r),
	});
	await assert.rejects(() => late.begin(send), InvoiceReusedError);
	assert.deepEqual(
		(await ledger.readLedger()).open.map((p) => p.record.attempt),
		[first.attempt],
	);
	assert.equal(await ledger.spentTodaySat(), 503);

	// A ledger that cannot be read back stops the send too.
	const blind = new PendingPayments({
		readLedger: () => ledger.readLedger(),
		firstLineFor: async () => {
			if (!stale) {
				stale = true;
				return undefined;
			}
			throw new Error("disk gone");
		},
		store: (r) => ledger.store(r),
		storePending: (r) => ledger.storePending(r),
		storeOutcome: (r) => ledger.storeOutcome(r),
	});
	await assert.rejects(() => blind.begin({ ...send, paymentHash: hashOf(preimage(2)) }), /disk gone/);
	assert.deepEqual(
		(await ledger.readLedger()).open.map((p) => p.record.attempt),
		[first.attempt],
	);
});

// A seller that sends the same invoice again is refused before the wallet
// sends anything, whether the first send failed or was left without an
// outcome, so nothing about the first send can be taken for the second.
test("the payer does not send an invoice a second time, after a failure or a stuck send", async (t) => {
	for (const first of ["failed", "stuck"]) {
		const ledger = new FileReceiptLog(join(await mkdtemp(join(tmpdir(), "pi402-pending-")), "receipts.ndjson"));
		const pending = new PendingPayments(ledger);
		const wallet = bridge(t, 1);
		wallet.fixed = true;
		if (first === "failed") {
			wallet.failWith = "no route";
		} else {
			wallet.stuck = true;
		}
		const payer = new WalletInvoicePayer(wallet.wallet, buildBudgetPolicy({} as never), undefined, pending);
		const pay = () => payer.payInvoice({ invoice: "lnbcrt5u1fresh", amountSat: 500, challengeId: "c" });

		t.mock.timers.enable({ apis: ["setTimeout"] });
		try {
			await assert.rejects(pay, first === "failed" ? /send failed: no route/ : /money may be in flight/);
			wallet.stuck = false;
			wallet.failWith = undefined;
			await assert.rejects(pay, InvoiceReusedError, first);
		} finally {
			t.mock.timers.reset();
		}
		assert.equal(wallet.sends(), 1, first);
	}
});

// The refusal reaches Pi word for word, and Pi does not restart the turn.
test("a seller that repeats an invoice gets a refusal Pi does not retry", async (t) => {
	const server = createServer((_req, res) => {
		res.writeHead(402, { "Content-Type": "application/json" });
		res.end(
			JSON.stringify({ macaroon: "bWFjYXJvb24=", invoice: "lnbcrt5u1fresh", amount_sat: 500, challenge_id: "c" }),
		);
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	t.after(() => server.close());
	const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;

	const dir = await mkdtemp(join(tmpdir(), "pi402-pending-"));
	const wallet = bridge(t, 1);
	wallet.fixed = true;
	wallet.failWith = "no route";
	const { streamSimple } = session(dir, wallet.wallet);
	const first = await ask(t, streamSimple, url, KIMI);
	assert.match(first.final.errorMessage ?? "", /send failed: no route/);

	wallet.failWith = undefined;
	const sent = wallet.sends();
	const { final, retries } = await ask(t, streamSimple, url, KIMI);
	assert.equal(retries, 0);
	assert.equal(wallet.sends(), sent);
	assert.match(final.errorMessage ?? "", /^pi-402: the seller sent a Lightning invoice .* already tried/);
	assert.equal(isRetryableAssistantError(final), false);
});

test("a receipt from the wallet's history ends the send it was looked up for", async () => {
	const { ledger, hash } = await pendingLedger(process.pid + 1, "2026-01-01T00:00:00Z");
	const live = process.pid + 2;
	await ledger.storePending({
		status: "pending",
		paymentHash: hash,
		attempt: "a2",
		amountSat: 500,
		paidSat: 503,
		invoice: "i",
		timestamp: new Date().toISOString(),
		origin: "http://127.0.0.1:1",
		model: KIMI,
		pid: live,
	});
	const pending = new PendingPayments(ledger, {
		wallet: lookup({ state: "settled", preimageHex: preimage(1) }),
		isProcessAlive: (pid) => pid === live,
	});
	await pending.review();
	assert.deepEqual(
		(await ledger.readLedger()).open.map((p) => p.record.attempt),
		["a2"],
	);
});

test("/receipts names the wallet of a payment sent from another one, and does not say it clears here", async () => {
	const ledger = new FileReceiptLog(join(await mkdtemp(join(tmpdir(), "pi402-pending-")), "receipts.ndjson"));
	const other = new PendingPayments(ledger, { walletId: "embedded:signet:/a", isProcessAlive: () => false });
	const scope = { origin: "http://127.0.0.1:1", model: KIMI };
	await other.abandon(
		await other.begin({ paymentHash: hashOf(preimage(1)), amountSat: 500, outflowSat: 503, invoice: "i", scope }),
	);

	const here = new PendingPayments(ledger, {
		wallet: lookup({ state: "absent" }),
		walletId: "embedded:regtest:/b",
		isProcessAlive: () => false,
	});
	const [[listed]] = await receiptsCommand(ledger, here)("");
	assert.match(listed, /sent from embedded:signet:\/a/);
	assert.doesNotMatch(listed, /this clears on its own/);
	assert.match(listed, /only in a session on that wallet/);

	const same = new PendingPayments(ledger, { wallet: lookup({ state: "pending" }), walletId: "embedded:signet:/a" });
	const [[own]] = await receiptsCommand(ledger, same)("");
	assert.doesNotMatch(own, /sent from/);
	assert.match(own, /this clears on its own/);
});

// forget clears what /receipts lists. A send another running session is
// still waiting on is not listed, so it is not cleared either.
test("forget leaves a send another running session is still waiting on", async () => {
	const scope = { origin: "http://127.0.0.1:1", model: KIMI };
	const { ledger, hash } = await pendingLedger(process.pid + 1, "2026-01-01T00:00:00Z");
	const live = process.pid + 2;
	await ledger.storePending({
		status: "pending",
		paymentHash: hash,
		attempt: "a2",
		amountSat: 500,
		paidSat: 503,
		invoice: "i",
		timestamp: new Date().toISOString(),
		...scope,
		pid: live,
	});
	const alive = new Set([live]);
	const pending = new PendingPayments(ledger, {
		wallet: lookup({ state: "pending" }),
		isProcessAlive: (pid) => alive.has(pid),
	});
	assert.deepEqual(
		(await pending.review()).map((r) => r.attempt),
		["a1"],
	);
	assert.equal(await pending.forget(hash), true);

	// The other session gives up on its send: it holds.
	await ledger.storeOutcome({
		status: "abandoned",
		paymentHash: hash,
		attempt: "a2",
		timestamp: new Date().toISOString(),
	});
	alive.clear();
	await assert.rejects(() => pending.assertNoneOpen(scope), PaymentPendingError);
});

// A process waiting on one send still holds off payments for an older send
// of its own that it gave up on.
test("a send this process gave up on holds while it waits on another", async () => {
	const scope = { origin: "http://127.0.0.1:1", model: KIMI };
	const ledger = new FileReceiptLog(join(await mkdtemp(join(tmpdir(), "pi402-pending-")), "receipts.ndjson"));
	const pending = new PendingPayments(ledger, { wallet: lookup({ state: "pending" }) });
	await pending.abandon(
		await pending.begin({ paymentHash: hashOf(preimage(1)), amountSat: 500, outflowSat: 503, invoice: "i", scope }),
	);
	await pending.begin({ paymentHash: hashOf(preimage(2)), amountSat: 500, outflowSat: 503, invoice: "i", scope });

	await assert.rejects(
		() => pending.assertNoneOpen(scope),
		(err: PaymentPendingError) => err.paymentHashes.join() === hashOf(preimage(1)),
	);
});

// Two sends of one invoice are looked up apart, even at the same moment: one
// from another wallet keeps holding while this wallet's is ended.
test("two sends of one invoice reviewed at once are each looked up for themselves", async () => {
	const ledger = new FileReceiptLog(join(await mkdtemp(join(tmpdir(), "pi402-pending-")), "receipts.ndjson"));
	const hash = hashOf(preimage(1));
	const line = (attempt: string, model: string, wallet: string) => ({
		status: "pending" as const,
		paymentHash: hash,
		attempt,
		amountSat: 500,
		paidSat: 503,
		invoice: "i",
		timestamp: "2026-01-01T00:00:00Z",
		origin: "http://127.0.0.1:1",
		model,
		pid: process.pid + 1,
		wallet,
	});
	await ledger.storePending(line("ours", KIMI, "w-here"));
	await ledger.storePending(line("theirs", GLM, "w-elsewhere"));

	let release: () => void = () => {};
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	const pending = new PendingPayments(ledger, {
		wallet: {
			lookupSend: async () => {
				await gate;
				return { state: "failed", reason: "no route" };
			},
		},
		walletId: "w-here",
		isProcessAlive: () => false,
	});
	const here = pending.assertNoneOpen({ origin: "http://127.0.0.1:1", model: KIMI });
	const there = assert.rejects(
		pending.assertNoneOpen({ origin: "http://127.0.0.1:1", model: GLM }),
		PaymentPendingError,
	);
	release();
	await here;
	await there;
	assert.deepEqual(
		(await ledger.readLedger()).open.map((p) => p.record.attempt),
		["theirs"],
	);
});
