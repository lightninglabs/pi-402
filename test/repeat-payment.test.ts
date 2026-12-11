import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtemp } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { type AssistantMessage, isRetryableAssistantError, retryAssistantCall } from "@earendil-works/pi-ai";
import { encodeRequestObject, formatChallengeHeader } from "@lightninglabs/aperture-core/mpp";
import OpenAI from "openai";
import { MockInvoicePayer, WalletInvoicePayer } from "../src/payer.ts";
import { PendingPayments } from "../src/pending.ts";
import { buildBudgetPolicy } from "../src/policy.ts";
import { makeStreamSimple } from "../src/provider.ts";
import {
	MAX_RESENDS,
	PurchasedMeanwhile,
	REFUSED_TOKEN_HOLD_MS,
	ScopePurchases,
	SellerRefusedTokenError,
} from "../src/purchases.ts";
import { FileCredentialStore, FileReceiptLog, FileTokenStore } from "../src/store.ts";
import { WalletService } from "../src/wallet.ts";

const MODEL = "moonshotai/Kimi-K3";

// Each send pays its own invoice, so each has its own preimage and hash.
const preimage = (n: number) => n.toString(16).padStart(2, "0").repeat(32);
const hashOf = (preimageHex: string) => createHash("sha256").update(Buffer.from(preimageHex, "hex")).digest("hex");

// Seller plays aperture. A request with no credential, or with one it does
// not take, gets a fresh challenge: L402 with a new macaroon, or with scheme
// "charge" a Payment charge challenge. A request with a credential it takes
// gets a short streamed completion. A credential is the L402 macaroon, or the
// whole Payment authorization. accept decides which credentials it takes; by
// default, every macaroon it issued and every Payment credential. The hooks,
// when they return true for a credential, answer with a 500 (overloaded), a
// 400 (badRequest, also told the request's place in presented), a 200 stream
// that sends only keep-alive comments until the client goes (keepAlive), a
// 200 with no event at all (emptyStream), or a 200 stream whose first event
// is an error (errorStream). before is awaited before a request with a
// credential is answered, and midStream after the first chunk of a
// completion. presented lists the credential of every request that sent
// one, and open counts the keep-alive streams still open.
interface Seller {
	url: string;
	challenges: () => number;
	presented: string[];
	accept: (credential: string) => boolean;
	overloaded?: (credential: string) => boolean;
	badRequest?: (credential: string, nth: number) => boolean;
	errorStream?: (credential: string) => boolean;
	before?: (credential: string) => Promise<void> | undefined;
	midStream?: (credential: string) => Promise<void> | undefined;
	keepAlive?: (credential: string) => boolean;
	emptyStream?: (credential: string) => boolean;
	open: () => number;
}

const chunk = (delta: object, finish?: string) =>
	`data: ${JSON.stringify({ id: "1", choices: [{ index: 0, delta, ...(finish ? { finish_reason: finish } : {}) }] })}\n\n`;

async function seller(t: TestContext, scheme: "l402" | "charge" = "l402"): Promise<Seller> {
	const issued = new Set<string>();
	let challenges = 0;
	let open = 0;
	const state: Seller = {
		url: "",
		challenges: () => challenges,
		open: () => open,
		presented: [],
		accept: (credential) => issued.has(credential) || credential.startsWith("Payment "),
	};
	const server = createServer((req, res) => {
		req.resume();
		req.on("end", async () => {
			const auth = req.headers.authorization ?? "";
			const credential = auth.startsWith("L402 ")
				? auth.slice(5).split(":")[0]
				: auth.startsWith("Payment ")
					? auth
					: undefined;
			const nth = state.presented.length;
			if (credential !== undefined) {
				state.presented.push(credential);
				await state.before?.(credential);
			}
			if (credential !== undefined && state.overloaded?.(credential)) {
				res.writeHead(500, { "content-type": "application/json" });
				res.end(JSON.stringify({ error: { message: "upstream overloaded" } }));
				return;
			}
			if (credential !== undefined && state.badRequest?.(credential, nth)) {
				res.writeHead(400, { "content-type": "application/json" });
				res.end(JSON.stringify({ error: { message: "bad request" } }));
				return;
			}
			if (credential !== undefined && state.keepAlive?.(credential)) {
				res.writeHead(200, { "content-type": "text/event-stream" });
				open++;
				const tick = setInterval(() => res.write(": keep-alive\n\n"), 20);
				res.on("close", () => {
					clearInterval(tick);
					open--;
				});
				return;
			}
			if (credential !== undefined && state.emptyStream?.(credential)) {
				res.writeHead(200, { "content-type": "text/event-stream" });
				res.end();
				return;
			}
			if (credential !== undefined && state.errorStream?.(credential)) {
				res.writeHead(200, { "content-type": "text/event-stream" });
				res.end(`data: ${JSON.stringify({ error: { message: "upstream overloaded" } })}\n\n`);
				return;
			}
			if (credential !== undefined && state.accept(credential)) {
				res.writeHead(200, { "content-type": "text/event-stream" });
				res.write(chunk({ content: "hi" }));
				await state.midStream?.(credential);
				res.write(chunk({}, "stop"));
				res.end("data: [DONE]\n\n");
				return;
			}
			challenges++;
			const invoice = `lnbcrt5u1fresh${"q".repeat(challenges)}`;
			if (scheme === "charge") {
				res.writeHead(402, {
					"WWW-Authenticate": formatChallengeHeader({
						id: `challenge-${challenges}`,
						realm: "seller",
						method: "lightning",
						intent: "charge",
						request: encodeRequestObject({ amount: "500", currency: "sat", methodDetails: { invoice } }),
					}),
				});
				res.end("pay");
				return;
			}
			const minted = Buffer.from(`bundle-${challenges}`).toString("base64");
			issued.add(minted);
			res.writeHead(402, { "Content-Type": "application/json" });
			res.end(
				JSON.stringify({
					macaroon: minted,
					invoice,
					amount_sat: 500,
					challenge_id: `challenge-${challenges}`,
				}),
			);
		});
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	t.after(() => server.close());
	const { port } = server.address() as AddressInfo;
	state.url = `http://127.0.0.1:${port}/v1`;
	return state;
}

// singleUse makes each credential the seller takes serve one request, as a
// charge credential or a used-up bundle does.
function singleUse(shop: Seller): void {
	const used = new Set<string>();
	const accept = shop.accept;
	shop.accept = (credential) => {
		if (used.has(credential) || !accept(credential)) {
			return false;
		}
		used.add(credential);
		return true;
	};
}

// Bridge is a fake WASM wallet bridge behind a real WalletService. Each
// prepareSend quotes a new invoice. While hold is set a send waits for
// settle, which also clears hold; otherwise it settles at once. failWith
// makes each send fail instead. paid lists the invoice of each send and when
// it went out.
interface Bridge {
	wallet: WalletService;
	sends: () => number;
	paid: Array<{ invoice: string; at: number }>;
	hold: boolean;
	failWith?: string;
	settle: () => void;
}

function bridge(): Bridge {
	let quote = 0;
	let sends = 0;
	const waiting: Array<() => void> = [];
	const invoices = new Map<string, string>();
	const state: Bridge = {
		wallet: new WalletService(),
		sends: () => sends,
		paid: [],
		hold: false,
		settle: () => {
			state.hold = false;
			for (const go of waiting.splice(0)) {
				go();
			}
		},
	};
	(state.wallet as any).call = async (method: string, args: any) => {
		switch (method) {
			case "prepareSend":
				quote++;
				invoices.set(`intent-${quote}`, args.Invoice);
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
				const paid = preimage(quote);
				const reason = state.failWith;
				const hold = state.hold;
				return {
					next: async () => {
						if (hold) {
							await new Promise<void>((resolve) => waiting.push(resolve));
						}
						return reason
							? { Progress: { PaymentHash: hashOf(paid) }, Status: "failed", FailureReason: reason }
							: { Progress: { PaymentHash: hashOf(paid), Preimage: paid }, Status: "complete" };
					},
					close: () => {},
				};
			}
			case "sendPrepared":
				sends++;
				state.paid.push({ invoice: invoices.get(args.SendIntentID) ?? "", at: Date.now() });
				return {};
			default:
				throw new Error(`unexpected wallet call ${method}`);
		}
	};
	return state;
}

// session is one Pi process as the extension wires it: provider, payer,
// policy, pending records and the durable token and credential stores, over
// a new data dir.
// beforePut, when given, runs before each token is written to the store.
async function session(wallet: WalletService, beforePut?: () => Promise<void>, now?: () => number) {
	const dir = await mkdtemp(join(tmpdir(), "pi402-repeat-"));
	const ledger = new FileReceiptLog(join(dir, "receipts.ndjson"));
	const pending = new PendingPayments(ledger, { wallet });
	const policy = buildBudgetPolicy({} as never, ledger);
	const tokenStore = new FileTokenStore(join(dir, "tokens.json"));
	if (beforePut) {
		const put = tokenStore.put.bind(tokenStore);
		tokenStore.put = async (key, token) => {
			await beforePut();
			await put(key, token);
		};
	}
	const purchases = new ScopePurchases({ now });
	const credentialStore = new FileCredentialStore(join(dir, "credentials.json"));
	const streamSimple = makeStreamSimple({
		payer: new WalletInvoicePayer(wallet, policy, undefined, pending),
		policy,
		pending,
		tokenStore,
		credentialStore,
		purchases,
		receiptLog: ledger,
		wireModelId: (id) => id,
	});
	return { ledger, streamSimple, purchases, tokenStore, credentialStore };
}

function paidModel(baseUrl: string) {
	return {
		id: MODEL,
		name: MODEL,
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
	streamSimple: ReturnType<typeof makeStreamSimple>,
	baseUrl: string,
): Promise<{ final: AssistantMessage; retries: number }> {
	let retries = 0;
	const final = await retryAssistantCall(
		() =>
			streamSimple(paidModel(baseUrl), {
				messages: [{ role: "user", content: "hi", timestamp: 0 }],
			}).result(),
		{ enabled: true, maxRetries: 3, baseDelayMs: 1 },
		undefined,
		{
			onRetryScheduled: () => {
				retries++;
			},
		},
	);
	return { final, retries };
}

// untilSends waits until the wallet has dispatched n sends.
async function untilSends(wallet: Bridge, n: number): Promise<void> {
	while (wallet.sends() < n) {
		await new Promise((resolve) => setImmediate(resolve));
	}
}

test("concurrent first calls for one model buy one token and both use it", async (t) => {
	const shop = await seller(t);
	const wallet = bridge();
	wallet.hold = true;
	t.after(() => wallet.settle());
	const { ledger, streamSimple } = await session(wallet.wallet);

	const first = ask(streamSimple, shop.url);
	const second = ask(streamSimple, shop.url);

	// Both requests went out with no token and got a 402 each; one send is
	// out, and nothing more is paid while it settles.
	await untilSends(wallet, 1);
	await new Promise((resolve) => setTimeout(resolve, 50));
	assert.equal(wallet.sends(), 1, "the second call must wait for the first purchase");
	wallet.settle();

	const results = await Promise.all([first, second]);
	for (const { final } of results) {
		assert.equal(final.stopReason, "stop", final.errorMessage);
	}
	assert.equal(wallet.sends(), 1, "one token for both calls");
	assert.equal(shop.challenges(), 2);
	assert.equal((await ledger.readAll()).length, 1);

	// Both calls presented the one token bought.
	assert.equal(shop.presented.length, 2);
	assert.equal(shop.presented[0], shop.presented[1]);
});

test("a call that waited on a purchase that failed buys its own token", async (t) => {
	const shop = await seller(t);
	const wallet = bridge();
	wallet.hold = true;
	wallet.failWith = "no route";
	const { streamSimple } = await session(wallet.wallet);

	const first = ask(streamSimple, shop.url);
	const second = ask(streamSimple, shop.url);
	await untilSends(wallet, 1);

	// The first send fails; the waiting call then pays on its own.
	wallet.failWith = undefined;
	wallet.hold = false;
	wallet.settle();

	// Either call may be the one that paid first.
	const finals = (await Promise.all([first, second])).map(({ final }) => final);
	const failed = finals.filter((final) => final.stopReason === "error");
	assert.equal(failed.length, 1);
	assert.match(failed[0]?.errorMessage ?? "", /no route/);
	assert.equal(finals.filter((final) => final.stopReason === "stop").length, 1);
	assert.equal(wallet.sends(), 2);
});

test("a call that starts after a payment, before its token is stored, uses that token", async (t) => {
	const shop = await seller(t);
	const wallet = bridge();

	// The second call starts once the first has paid and before the token
	// it bought is in the store, and gets its 402 in that gap.
	let second: Promise<{ final: AssistantMessage }> | undefined;
	const { ledger, streamSimple } = await session(wallet.wallet, async () => {
		if (second) {
			return;
		}
		second = ask(streamSimple, shop.url);
		while (shop.challenges() < 2) {
			await new Promise((resolve) => setImmediate(resolve));
		}
	});

	const first = await ask(streamSimple, shop.url);
	assert.equal(first.final.stopReason, "stop", first.final.errorMessage);
	assert.ok(second);
	const late = await second;
	assert.equal(late.final.stopReason, "stop", late.final.errorMessage);
	assert.equal(wallet.sends(), 1, "the second call must use the token the first bought");
	assert.equal((await ledger.readAll()).length, 1);
	assert.equal(shop.presented[0], shop.presented[1]);
});

test("when the first purchase fails, only one of two waiting calls pays", async (t) => {
	const shop = await seller(t);
	const wallet = bridge();
	wallet.hold = true;
	wallet.failWith = "no route";
	t.after(() => wallet.settle());
	const { streamSimple } = await session(wallet.wallet);

	const calls = [ask(streamSimple, shop.url), ask(streamSimple, shop.url), ask(streamSimple, shop.url)];
	await untilSends(wallet, 1);
	while (shop.challenges() < 3) {
		await new Promise((resolve) => setImmediate(resolve));
	}

	// The first send fails. One waiting call buys the next token, and the
	// other uses it.
	wallet.failWith = undefined;
	wallet.settle();

	const finals = (await Promise.all(calls)).map(({ final }) => final);
	assert.equal(finals.filter((final) => final.stopReason === "error").length, 1);
	assert.equal(finals.filter((final) => final.stopReason === "stop").length, 2);
	assert.equal(wallet.sends(), 2);
});

test("a call aborted while it waits on another call's purchase ends at once and pays nothing", async (t) => {
	const shop = await seller(t);
	const wallet = bridge();
	wallet.hold = true;
	t.after(() => wallet.settle());
	const { streamSimple } = await session(wallet.wallet);
	const context = { messages: [{ role: "user" as const, content: "hi", timestamp: 0 }] };

	const first = streamSimple(paidModel(shop.url), context).result();
	await untilSends(wallet, 1);

	// The second call gets its 402 and waits on the first purchase.
	const abort = new AbortController();
	const second = streamSimple(paidModel(shop.url), context, { signal: abort.signal }).result();
	while (shop.challenges() < 2) {
		await new Promise((resolve) => setImmediate(resolve));
	}
	await new Promise((resolve) => setTimeout(resolve, 20));
	abort.abort();

	const waited = await Promise.race([
		second,
		new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 1_000)),
	]);
	assert.ok(waited, "the aborted call must not wait for the other purchase");
	assert.equal(waited.stopReason, "aborted");

	// The first call's claim is untouched: it completes, and nothing else
	// was paid.
	wallet.settle();
	const done = await first;
	assert.equal(done.stopReason, "stop", done.errorMessage);
	assert.equal(wallet.sends(), 1);
});

test("a waiting call whose request is refused with the new token buys its own", async (t) => {
	const shop = await seller(t);
	singleUse(shop);
	const wallet = bridge();
	wallet.hold = true;
	t.after(() => wallet.settle());
	const { streamSimple } = await session(wallet.wallet);

	const calls = [ask(streamSimple, shop.url), ask(streamSimple, shop.url)];
	await untilSends(wallet, 1);
	while (shop.challenges() < 2) {
		await new Promise((resolve) => setImmediate(resolve));
	}
	wallet.settle();

	// The waiting call sends its request again with the first token, which
	// is used up, and then pays for its own.
	for (const { final } of await Promise.all(calls)) {
		assert.equal(final.stopReason, "stop", final.errorMessage);
	}
	assert.equal(wallet.sends(), 2);
	assert.equal(shop.presented.length, 3);
});

// ChargeSeller plays aperture offering only MPP charge: a request without a
// Payment credential, or with one spent, gets a fresh charge challenge. By
// default each credential serves one request and is then spent; with reuse,
// a credential serves until the test adds it to spent. requests counts every
// request it got, and presented lists the credential of every request that
// sent one. before is awaited before a request with a credential is
// answered. With expiresIn, each challenge expires that many milliseconds
// after it is sent, and expiry maps its invoice to that time.
interface ChargeSeller {
	url: string;
	requests: () => number;
	presented: string[];
	spent: Set<string>;
	expiry: Map<string, number>;
	before?: (credential: string) => Promise<void> | undefined;
}

async function chargeSeller(
	t: TestContext,
	{ reuse = false, expiresIn }: { reuse?: boolean; expiresIn?: number } = {},
): Promise<ChargeSeller> {
	let requests = 0;
	const state: ChargeSeller = {
		url: "",
		requests: () => requests,
		presented: [],
		spent: new Set(),
		expiry: new Map(),
	};
	const server = createServer((req, res) => {
		req.resume();
		req.on("end", async () => {
			const n = ++requests;
			const auth = req.headers.authorization ?? "";
			if (auth.startsWith("Payment ")) {
				state.presented.push(auth);
				await state.before?.(auth);
			}
			if (auth.startsWith("Payment ") && !state.spent.has(auth)) {
				if (!reuse) {
					state.spent.add(auth);
				}
				res.writeHead(200, { "content-type": "text/event-stream" });
				res.write(`data: ${JSON.stringify({ id: "1", choices: [{ index: 0, delta: { content: "hi" } }] })}\n\n`);
				res.end("data: [DONE]\n\n");
				return;
			}
			const invoice = `lnbcrt5u1fresh${"q".repeat(n)}`;
			const expires = expiresIn === undefined ? undefined : Date.now() + expiresIn;
			if (expires !== undefined) {
				state.expiry.set(invoice, expires);
			}
			res.writeHead(402, {
				"WWW-Authenticate": formatChallengeHeader({
					id: `challenge-${n}`,
					realm: "seller",
					method: "lightning",
					intent: "charge",
					request: encodeRequestObject({ amount: "500", currency: "sat", methodDetails: { invoice } }),
					...(expires === undefined ? {} : { expires: new Date(expires).toISOString() }),
				}),
			});
			res.end("pay");
		});
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	t.after(() => server.close());
	const { port } = server.address() as AddressInfo;
	state.url = `http://127.0.0.1:${port}/v1`;
	return state;
}

test("with no stores injected, as in mock mode, charge purchases in sequence complete", async (t) => {
	const shop = await chargeSeller(t);
	const policy = buildBudgetPolicy({} as never);
	const streamSimple = makeStreamSimple({ payer: new MockInvoicePayer(), policy, wireModelId: (id) => id });

	// Each call pays for one credential in two requests: the first sends
	// none, the second sends the first call's, and each gets a 402 and then
	// the paid retry.
	for (let i = 1; i <= 2; i++) {
		const { final } = await ask(streamSimple, shop.url);
		assert.equal(final.stopReason, "stop", final.errorMessage);
	}
	assert.equal(shop.requests(), 4);
});

test("with the session intent on, session deposits in sequence complete", async (t) => {
	const saved = process.env.PI402_MPP_INTENTS;
	process.env.PI402_MPP_INTENTS = "session";
	t.after(() => {
		if (saved === undefined) {
			delete process.env.PI402_MPP_INTENTS;
		} else {
			process.env.PI402_MPP_INTENTS = saved;
		}
	});

	// The seller offers only sessions, and each deposit serves one
	// request. It counts every request it gets.
	let challenges = 0;
	let served = 0;
	let requests = 0;
	const server = createServer((req, res) => {
		req.resume();
		req.on("end", () => {
			requests++;
			if ((req.headers.authorization ?? "").startsWith("Payment ") && served < challenges) {
				served++;
				res.writeHead(200, { "content-type": "text/event-stream" });
				res.write(`data: ${JSON.stringify({ id: "1", choices: [{ index: 0, delta: { content: "hi" } }] })}\n\n`);
				res.end("data: [DONE]\n\n");
				return;
			}
			challenges++;
			res.writeHead(402, {
				"WWW-Authenticate": formatChallengeHeader({
					id: `session-${challenges}`,
					realm: "seller",
					method: "lightning",
					intent: "session",
					request: encodeRequestObject({
						amount: "10",
						currency: "sat",
						depositInvoice: `lnbcrt1u1deposit${"q".repeat(challenges)}`,
						depositAmount: "10",
						paymentHash: hashOf(preimage(challenges)),
					}),
				}),
			});
			res.end("pay");
		});
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	t.after(() => server.close());
	const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;

	let sends = 0;
	const streamSimple = makeStreamSimple({
		payer: {
			payInvoice: async (input) => {
				sends++;
				return { preimageHex: preimage(sends), amountPaidSat: input.amountSat };
			},
		},
		policy: buildBudgetPolicy({} as never),
		wireModelId: (id) => id,
		returnInvoiceMinter: { mintAmountlessInvoice: async () => ({ invoice: "lnbcrt1refund" }) },
	});

	for (let i = 1; i <= 2; i++) {
		const { final } = await ask(streamSimple, url);
		assert.equal(final.stopReason, "stop", final.errorMessage);
	}
	assert.equal(sends, 2);
	assert.equal(requests, 4);
});

// assertRefused checks a prompt ended on the refusal: Pi did not restart the
// turn, the error is one Pi does not retry, and it names no amount.
function assertRefused({ final, retries }: { final: AssistantMessage; retries: number }): void {
	assert.equal(final.stopReason, "error");
	assert.match(final.errorMessage ?? "", /before it accepted the credential/);
	assert.equal(isRetryableAssistantError(final), false, `retryable: ${final.errorMessage}`);
	assert.equal(retries, 0, "Pi must not restart the turn on the refusal");
	assert.doesNotMatch(final.errorMessage ?? "", /\bsat\b|50[03]/);
}

test("a seller that answers the paid retry with a 500 and then refuses the token is paid once", async (t) => {
	const shop = await seller(t);
	shop.overloaded = firstTime();
	shop.accept = () => false;
	const wallet = bridge();
	const { ledger, streamSimple } = await session(wallet.wallet);

	// Pi restarts the turn on the 500; the restart presents the token
	// just bought, the seller asks to be paid again, and the turn ends.
	const { final, retries } = await ask(streamSimple, shop.url);
	assert.equal(retries, 1, "the 500 is Pi's to retry once");
	assertRefused({ final, retries: 0 });
	assert.equal(wallet.sends(), 1);
	assert.equal((await ledger.readAll()).length, 1);

	// Later prompts are refused too, without paying.
	assertRefused(await ask(streamSimple, shop.url));
	assert.equal(wallet.sends(), 1);
});

test("a seller that refuses every token is paid once per hold", async (t) => {
	const shop = await seller(t);
	shop.accept = () => false;
	const wallet = bridge();
	let clock = Date.parse("2026-12-01T12:00:00Z");
	const { streamSimple } = await session(wallet.wallet, undefined, () => clock);

	// The first prompt pays and the paid retry gets a 402.
	const first = await ask(streamSimple, shop.url);
	assert.equal(first.final.stopReason, "error");
	assert.equal(wallet.sends(), 1);

	for (let i = 0; i < 4; i++) {
		assertRefused(await ask(streamSimple, shop.url));
	}
	assert.equal(wallet.sends(), 1);

	// Once the hold has passed, one more payment is made, and the hold
	// starts again from it.
	clock += REFUSED_TOKEN_HOLD_MS;
	await ask(streamSimple, shop.url);
	assert.equal(wallet.sends(), 2);
	assertRefused(await ask(streamSimple, shop.url));
	assert.equal(wallet.sends(), 2);
});

// Each bundle is served only by the paid retry that bought it, and then runs
// out. Each must be bought again: the paid retry's success counts for the
// token it bought, not for the older one the call read before paying.
for (const scheme of ["l402", "charge"] as const) {
	test(`${scheme}: a token the seller accepted is bought again when it runs out, bundle after bundle`, async (t) => {
		const shop = await seller(t, scheme);
		const wallet = bridge();
		const { streamSimple } = await session(wallet.wallet);
		const spent = new Set<string>();
		const accept = shop.accept;
		shop.accept = (credential) => !spent.has(credential) && accept(credential);

		for (let i = 1; i <= 3; i++) {
			const { final } = await ask(streamSimple, shop.url);
			assert.equal(final.stopReason, "stop", `prompt ${i}: ${final.errorMessage}`);
			assert.equal(wallet.sends(), i);
			// The bundle just bought runs out.
			for (const credential of shop.presented) {
				spent.add(credential);
			}
		}
	});
}

for (const scheme of ["l402", "charge"] as const) {
	test(`${scheme}: a token first served after a 500 is bought again when it runs out`, async (t) => {
		const shop = await seller(t, scheme);
		shop.overloaded = firstTime();
		const wallet = bridge();
		const { streamSimple } = await session(wallet.wallet);

		// The paid retry gets a 500, and Pi's restart is served with the
		// token.
		const first = await ask(streamSimple, shop.url);
		assert.equal(first.final.stopReason, "stop", first.final.errorMessage);
		assert.equal(first.retries, 1);

		const spent = shop.presented[0];
		const accept = shop.accept;
		shop.accept = (credential) => credential !== spent && accept(credential);

		const second = await ask(streamSimple, shop.url);
		assert.equal(second.final.stopReason, "stop", second.final.errorMessage);
		assert.equal(wallet.sends(), 2);
	});
}

test("a request served with an older token while a new one is stored does not mark the new one accepted", async (t) => {
	const shop = await seller(t);
	const wallet = bridge();

	// The second call starts once the first has paid for a new token and
	// before it is stored, so it is sent, and served, with the old one.
	let second: Promise<{ final: AssistantMessage }> | undefined;
	let gate = false;
	const { streamSimple } = await session(wallet.wallet, async () => {
		if (!gate || second) {
			return;
		}
		second = ask(streamSimple, shop.url);
		await second;
	});

	const first = await ask(streamSimple, shop.url);
	assert.equal(first.final.stopReason, "stop", first.final.errorMessage);
	const old = shop.presented[0] as string;

	// The seller asks for a new payment on the old token once, serves it
	// again after that, and takes no new token.
	let refusedOld = false;
	shop.accept = (macaroon) => {
		if (macaroon !== old) {
			return false;
		}
		if (!refusedOld) {
			refusedOld = true;
			return false;
		}
		return true;
	};
	gate = true;

	await ask(streamSimple, shop.url);
	assert.ok(second);
	const late = await second;
	assert.equal(late.final.stopReason, "stop", late.final.errorMessage);
	assert.equal(wallet.sends(), 2);

	// The new token was never served, so it is not paid for again.
	const after = await ask(streamSimple, shop.url);
	assert.equal(after.final.stopReason, "error");
	assert.match(after.final.errorMessage ?? "", /before it accepted the credential/);
	assert.equal(wallet.sends(), 2);
});

// firstTime returns a hook that is true the first time it sees a credential.
function firstTime(): (credential: string) => boolean {
	const seen = new Set<string>();
	return (credential) => {
		const first = !seen.has(credential);
		seen.add(credential);
		return first;
	};
}

for (const scheme of ["l402", "charge"] as const) {
	test(`${scheme}: a paid retry whose stream fails at once is paid once, and Pi's restart is refused`, async (t) => {
		const shop = await seller(t, scheme);
		shop.errorStream = firstTime();
		shop.accept = () => false;
		const wallet = bridge();
		const { ledger, streamSimple } = await session(wallet.wallet);

		// The stream error is Pi's to retry once; the restart sends the
		// credential just bought, and the seller asks to be paid again.
		const { final, retries } = await ask(streamSimple, shop.url);
		assert.equal(retries, 1);
		assertRefused({ final, retries: 0 });
		assert.equal(wallet.sends(), 1);
		assert.equal((await ledger.readAll()).length, 1);
	});
}

test("a call sent with the new token while the buyer's retry is out marks it accepted", async (t) => {
	const shop = await seller(t);
	const wallet = bridge();
	const { streamSimple } = await session(wallet.wallet);

	// The paid retry is held at the seller until a second call, sent with
	// the token just stored, has been served in full. The paid retry then
	// fails, so only the second call can mark the token accepted.
	shop.badRequest = (_credential, nth) => nth === 0;
	let second: Promise<{ final: AssistantMessage }> | undefined;
	shop.before = () => {
		if (second || shop.presented.length !== 1) {
			return undefined;
		}
		second = ask(streamSimple, shop.url);
		return second.then(() => {});
	};
	const first = await ask(streamSimple, shop.url);
	assert.equal(first.final.stopReason, "error");
	assert.equal(first.retries, 0);
	assert.ok(second);
	const late = await second;
	assert.equal(late.final.stopReason, "stop", late.final.errorMessage);
	assert.equal(shop.presented[0], shop.presented[1]);
	assert.equal(wallet.sends(), 1);

	// The token's bundle runs out: it is bought again, not held.
	const spent = shop.presented[0];
	const accept = shop.accept;
	shop.accept = (macaroon) => macaroon !== spent && accept(macaroon);
	const third = await ask(streamSimple, shop.url);
	assert.equal(third.final.stopReason, "stop", third.final.errorMessage);
	assert.equal(wallet.sends(), 2);
});

test("a token still streaming its first response does not hold off another call's payment", async (t) => {
	const shop = await seller(t);
	singleUse(shop);
	const wallet = bridge();
	const { streamSimple } = await session(wallet.wallet);

	// The paid retry's stream stays open while a second call is sent with
	// the same token, which the seller has used up.
	let second: Promise<{ final: AssistantMessage }> | undefined;
	shop.midStream = () => {
		if (second) {
			return undefined;
		}
		second = ask(streamSimple, shop.url);
		return second.then(() => {});
	};
	const first = await ask(streamSimple, shop.url);
	assert.ok(second);
	const late = await second;
	assert.equal(first.final.stopReason, "stop", first.final.errorMessage);
	assert.equal(late.final.stopReason, "stop", late.final.errorMessage);
	assert.equal(wallet.sends(), 2);
});

test("concurrent calls to a seller that refuses every token pay once, and the waiter is refused", async (t) => {
	const shop = await seller(t);
	shop.accept = () => false;
	const wallet = bridge();
	wallet.hold = true;
	t.after(() => wallet.settle());
	const { streamSimple } = await session(wallet.wallet);

	const calls = [ask(streamSimple, shop.url), ask(streamSimple, shop.url)];
	await untilSends(wallet, 1);
	while (shop.challenges() < 2) {
		await new Promise((resolve) => setImmediate(resolve));
	}
	wallet.settle();

	const finals = (await Promise.all(calls)).map(({ final }) => final);
	assert.equal(wallet.sends(), 1);
	const refused = finals.filter((final) => /before it accepted the credential/.test(final.errorMessage ?? ""));
	assert.equal(refused.length, 1, finals.map((final) => final.errorMessage).join(" | "));
});

test("the refusal names the minutes left in the hold, rounded up", async (t) => {
	const shop = await seller(t);
	shop.accept = () => false;
	const wallet = bridge();
	let clock = Date.parse("2026-12-01T12:00:00Z");
	const { streamSimple } = await session(wallet.wallet, undefined, () => clock);
	await ask(streamSimple, shop.url);

	clock += REFUSED_TOKEN_HOLD_MS - 61_000;
	assert.match((await ask(streamSimple, shop.url)).final.errorMessage ?? "", /for 2 more minutes\./);
	clock += 60_000;
	assert.match((await ask(streamSimple, shop.url)).final.errorMessage ?? "", /for 1 more minute\./);
	assert.equal(wallet.sends(), 1);
});

test("aborted prompts whose streams brought no chunk are paid once", async (t) => {
	const shop = await seller(t);
	shop.keepAlive = firstTime();
	shop.accept = () => false;
	const wallet = bridge();
	const { streamSimple, purchases } = await session(wallet.wallet);
	const context = { messages: [{ role: "user" as const, content: "hi", timestamp: 0 }] };

	// The paid retry gets a 200 that sends only keep-alives, and the user
	// aborts it.
	const abort = new AbortController();
	const first = streamSimple(paidModel(shop.url), context, { signal: abort.signal }).result();
	while (shop.open() < 1) {
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
	await new Promise((resolve) => setTimeout(resolve, 60));
	abort.abort();
	await first;
	assert.equal(purchases.accepted({ origin: new URL(shop.url).origin, model: MODEL }), false);

	// The next prompts send that token, and the seller asks to be paid
	// again.
	for (let i = 0; i < 2; i++) {
		const next = await streamSimple(paidModel(shop.url), context, { signal: new AbortController().signal }).result();
		assert.match(next.errorMessage ?? "", /before it accepted the credential/);
	}
	assert.equal(wallet.sends(), 1);
});

test("a 200 that closes with no event does not count as served", async (t) => {
	const shop = await seller(t);
	shop.emptyStream = firstTime();
	shop.accept = () => false;
	const wallet = bridge();
	const { streamSimple, purchases } = await session(wallet.wallet);

	await ask(streamSimple, shop.url);
	assert.equal(purchases.accepted({ origin: new URL(shop.url).origin, model: MODEL }), false);
	assertRefused(await ask(streamSimple, shop.url));
	assert.equal(wallet.sends(), 1);
});

test("a stream served to its end marks the token accepted", async (t) => {
	const shop = await seller(t);
	const wallet = bridge();
	const { streamSimple, purchases } = await session(wallet.wallet);
	const scope = { origin: new URL(shop.url).origin, model: MODEL };

	const { final } = await ask(streamSimple, shop.url);
	assert.equal(final.stopReason, "stop", final.errorMessage);
	assert.equal(purchases.accepted(scope), true);
});

for (const scheme of ["l402", "charge"] as const) {
	test(`${scheme}: a prompt stopped after its first chunk counts as served, and the next one pays`, async (t) => {
		// An honest seller whose credential serves one request, with a slow
		// stream: the rest of the response follows the first chunk later.
		const shop = await seller(t, scheme);
		singleUse(shop);
		let streaming = false;
		shop.midStream = () => {
			if (streaming) {
				return undefined;
			}
			streaming = true;
			return new Promise<void>((resolve) => setTimeout(resolve, 300));
		};
		const wallet = bridge();
		const { streamSimple, purchases } = await session(wallet.wallet);
		const context = { messages: [{ role: "user" as const, content: "hi", timestamp: 0 }] };

		const abort = new AbortController();
		const first = streamSimple(paidModel(shop.url), context, { signal: abort.signal }).result();
		while (!streaming) {
			await new Promise((resolve) => setTimeout(resolve, 5));
		}
		await new Promise((resolve) => setTimeout(resolve, 20));
		abort.abort();
		await first;
		assert.equal(purchases.accepted({ origin: new URL(shop.url).origin, model: MODEL }), true);

		const next = await ask(streamSimple, shop.url);
		assert.equal(next.final.stopReason, "stop", next.final.errorMessage);
		assert.equal(wallet.sends(), 2);
	});
}

test("a token read while a newer one is stored is credited to the purchase it came from", async (t) => {
	const shop = await seller(t);
	const wallet = bridge();
	wallet.hold = true;
	t.after(() => wallet.settle());
	const { streamSimple, tokenStore } = await session(wallet.wallet);

	// The first call buys a token, and the seller answers its paid retry
	// with a 400, so only another call can show the token is served.
	shop.badRequest = (_credential, nth) => nth === 0;
	const first = ask(streamSimple, shop.url);
	await untilSends(wallet, 1);

	// The second call's cache read starts before the token is stored and
	// returns once it is.
	let readStarted = false;
	let finishRead = (): void => {};
	const gate = new Promise<void>((resolve) => {
		finishRead = resolve;
	});
	const get = tokenStore.get.bind(tokenStore);
	tokenStore.get = async (key) => {
		tokenStore.get = get;
		readStarted = true;
		await gate;
		return get(key);
	};
	const second = ask(streamSimple, shop.url);
	while (!readStarted) {
		await new Promise((resolve) => setImmediate(resolve));
	}
	wallet.settle();
	assert.equal((await first).final.stopReason, "error");
	finishRead();
	const late = await second;
	assert.equal(late.final.stopReason, "stop", late.final.errorMessage);
	assert.equal(wallet.sends(), 1);

	// The token runs out: it was served, so it is bought again.
	const spent = shop.presented[0];
	const accept = shop.accept;
	shop.accept = (macaroon) => macaroon !== spent && accept(macaroon);
	const third = await ask(streamSimple, shop.url);
	assert.equal(third.final.stopReason, "stop", third.final.errorMessage);
	assert.equal(wallet.sends(), 2);
});

test("a response ended twice is counted once", async () => {
	const purchases = new ScopePurchases();
	const scope = { origin: "http://seller.test", model: MODEL };
	const bought = purchases.bought(scope);
	const served = purchases.serving(scope, bought);
	assert.ok(served);
	served.end(false);
	served.end(false);
	assert.equal(purchases.accepted(scope), false);
	await assert.rejects(purchases.claim(scope, 0), PurchasedMeanwhile);
	await assert.rejects(purchases.claim(scope, bought), SellerRefusedTokenError);
});

test("an older token read after a newer one is stored is not credited to the newer one", async (t) => {
	const shop = await seller(t);
	const wallet = bridge();
	const { streamSimple, tokenStore } = await session(wallet.wallet);

	// The first prompt buys a token that is served.
	const first = await ask(streamSimple, shop.url);
	assert.equal(first.final.stopReason, "stop", first.final.errorMessage);
	const old = shop.presented[0] as string;

	// The seller asks for a new payment on the old token once and serves
	// it again after that; it takes no new token.
	let refusedOld = false;
	shop.accept = (macaroon) => {
		if (macaroon !== old) {
			return false;
		}
		if (!refusedOld) {
			refusedOld = true;
			return false;
		}
		return true;
	};

	// The second prompt pays for a new token, held in the wallet.
	wallet.hold = true;
	const second = ask(streamSimple, shop.url);
	await untilSends(wallet, 1 + 1);

	// The third prompt reads the old token, and the read returns only once
	// the new token is stored, as a file read that started before the
	// write does.
	let readDone = false;
	let finishRead = (): void => {};
	const gate = new Promise<void>((resolve) => {
		finishRead = resolve;
	});
	const get = tokenStore.get.bind(tokenStore);
	tokenStore.get = async (key) => {
		tokenStore.get = get;
		const token = await get(key);
		readDone = true;
		await gate;
		return token;
	};
	const third = ask(streamSimple, shop.url);
	while (!readDone) {
		await new Promise((resolve) => setImmediate(resolve));
	}
	wallet.settle();
	assert.equal((await second).final.stopReason, "error");
	finishRead();
	const late = await third;
	assert.equal(late.final.stopReason, "stop", late.final.errorMessage);

	// The new token was never served, so it is not paid for again.
	assertRefused(await ask(streamSimple, shop.url));
	assert.equal(wallet.sends(), 2);
});

test("a 402 on an old charge credential leaves the newer one another call stored", async (t) => {
	const shop = await chargeSeller(t, { reuse: true });
	const wallet = bridge();
	const { streamSimple } = await session(wallet.wallet);

	const first = await ask(streamSimple, shop.url);
	assert.equal(first.final.stopReason, "stop", first.final.errorMessage);
	const old = shop.presented[0];
	shop.spent.add(old);

	// Both calls send the old credential. The second one's 402 is held until
	// the first call has bought and stored a new credential and is done.
	let open = (): void => {};
	const gate = new Promise<void>((resolve) => {
		open = resolve;
	});
	t.after(open);
	let sent = 0;
	shop.before = (credential) => (credential === old && ++sent === 2 ? gate : undefined);

	const calls = [ask(streamSimple, shop.url), ask(streamSimple, shop.url)];
	await Promise.race(calls);
	open();

	// The second call sends its request again with the new credential.
	for (const { final } of await Promise.all(calls)) {
		assert.equal(final.stopReason, "stop", final.errorMessage);
	}
	assert.equal(wallet.sends(), 2);
});

test("a 402 on an old charge credential leaves a newer one stored while it is being dropped", async (t) => {
	const shop = await chargeSeller(t, { reuse: true });
	const wallet = bridge();
	const { streamSimple, credentialStore } = await session(wallet.wallet);

	const first = await ask(streamSimple, shop.url);
	assert.equal(first.final.stopReason, "stop", first.final.errorMessage);
	shop.spent.add(shop.presented[0]);

	// Dropping a credential from the store is slow: the first drop takes
	// 50 ms, and any later one waits for the next credential to be written
	// (or a second). Both calls send the old credential, and both get a 402
	// while the first drop is still on.
	let written = (): void => {};
	const write = new Promise<void>((resolve) => {
		written = resolve;
	});
	const put = credentialStore.put.bind(credentialStore);
	credentialStore.put = async (key, credential) => {
		await put(key, credential);
		written();
	};
	const drop = credentialStore.delete.bind(credentialStore);
	let drops = 0;
	credentialStore.delete = async (key) => {
		const first = ++drops === 1;
		await Promise.race([
			first ? undefined : write,
			new Promise((resolve) => setTimeout(resolve, first ? 50 : 1_000)),
		]);
		await drop(key);
	};

	// One call buys a new credential, and the other sends its request again
	// with it.
	const calls = [ask(streamSimple, shop.url), ask(streamSimple, shop.url)];
	for (const { final } of await Promise.all(calls)) {
		assert.equal(final.stopReason, "stop", final.errorMessage);
	}
	assert.equal(wallet.sends(), 2);
});

test("a call whose request times out while it waits on another call's purchase ends at once and pays nothing", async (t) => {
	const shop = await seller(t);
	const wallet = bridge();
	wallet.hold = true;
	wallet.failWith = "no route";
	t.after(() => wallet.settle());
	const timeout = OpenAI.DEFAULT_TIMEOUT;
	t.after(() => {
		OpenAI.DEFAULT_TIMEOUT = timeout;
	});
	const { streamSimple } = await session(wallet.wallet);
	const context = { messages: [{ role: "user" as const, content: "hi", timestamp: 0 }] };

	const first = streamSimple(paidModel(shop.url), context).result();
	await untilSends(wallet, 1);

	// The second call's OpenAI client gives up on its request after 200 ms,
	// while the call waits on the first purchase. Pi never aborts it.
	OpenAI.DEFAULT_TIMEOUT = 200;
	const second = streamSimple(paidModel(shop.url), context).result();
	while (shop.challenges() < 2) {
		await new Promise((resolve) => setImmediate(resolve));
	}
	OpenAI.DEFAULT_TIMEOUT = timeout;

	const waited = await Promise.race([
		second,
		new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 2_000)),
	]);
	assert.ok(waited, "the call must not wait for the other purchase after its request timed out");
	assert.equal(waited.stopReason, "error");

	// The first purchase fails, and the call that timed out does not buy in
	// its place.
	wallet.settle();
	assert.equal((await first).stopReason, "error");
	await new Promise((resolve) => setTimeout(resolve, 50));
	assert.equal(wallet.sends(), 1);
});

test("after a token write fails, the next prompt pays", { timeout: 5_000 }, async (t) => {
	const shop = await seller(t);
	const wallet = bridge();
	const { streamSimple } = await session(wallet.wallet, async () => {
		throw new Error("disk full");
	});

	const first = await ask(streamSimple, shop.url);
	assert.equal(first.final.stopReason, "stop", first.final.errorMessage);
	assert.equal(wallet.sends(), 1);

	// Nothing was stored, so the next request goes out with no token, gets
	// a 402, and pays.
	const second = await ask(streamSimple, shop.url);
	assert.equal(second.final.stopReason, "stop", second.final.errorMessage);
	assert.equal(wallet.sends(), 2);
});

test("a call that finds a newer purchase each time it resends stops without paying", { timeout: 5_000 }, async (t) => {
	const shop = await seller(t);
	class Outbought extends ScopePurchases {
		override async claim(): Promise<() => void> {
			throw new PurchasedMeanwhile();
		}
	}
	const streamSimple = makeStreamSimple({
		payer: {
			payInvoice: async () => {
				throw new Error("must not pay");
			},
		},
		policy: buildBudgetPolicy({} as never),
		purchases: new Outbought(),
		wireModelId: (id) => id,
	});

	const { final, retries } = await ask(streamSimple, shop.url);
	assert.equal(final.stopReason, "error");
	assert.match(final.errorMessage ?? "", new RegExp(`stopped after ${MAX_RESENDS} resends without paying`));
	assert.equal(retries, 0);
	assert.equal(shop.challenges(), MAX_RESENDS + 1);
});

test("a call that waited on a purchase that failed does not pay the challenge it got before waiting", async (t) => {
	const shop = await chargeSeller(t, { expiresIn: 200 });
	const wallet = bridge();
	wallet.hold = true;
	wallet.failWith = "no route";
	t.after(() => wallet.settle());
	const { streamSimple } = await session(wallet.wallet);
	const context = { messages: [{ role: "user" as const, content: "hi", timestamp: 0 }] };

	const first = streamSimple(paidModel(shop.url), context).result();
	await untilSends(wallet, 1);
	const second = streamSimple(paidModel(shop.url), context).result();
	while (shop.requests() < 2) {
		await new Promise((resolve) => setImmediate(resolve));
	}

	// The second call's challenge expires while it waits, and then the
	// first purchase fails.
	await new Promise((resolve) => setTimeout(resolve, 300));
	wallet.failWith = undefined;
	wallet.settle();

	assert.equal((await first).stopReason, "error");
	const done = await second;
	assert.equal(done.stopReason, "stop", done.errorMessage);
	assert.equal(wallet.sends(), 2);
	for (const { invoice, at } of wallet.paid) {
		assert.ok(at <= (shop.expiry.get(invoice) ?? 0), `paid ${invoice} after its challenge expired`);
	}
});

test("twelve concurrent calls to a seller whose credentials serve one request all complete", async (t) => {
	const shop = await chargeSeller(t);
	const wallet = bridge();
	const { streamSimple } = await session(wallet.wallet);

	const results = await Promise.all(Array.from({ length: 12 }, () => ask(streamSimple, shop.url)));
	for (const { final } of results) {
		assert.equal(final.stopReason, "stop", final.errorMessage);
	}
	assert.equal(wallet.sends(), 12);
});

test("a call aborted while its credential drop waits behind a write that hangs ends at once", async (t) => {
	const shop = await chargeSeller(t, { reuse: true });
	const wallet = bridge();
	const { streamSimple, credentialStore } = await session(wallet.wallet);

	const first = await ask(streamSimple, shop.url);
	assert.equal(first.final.stopReason, "stop", first.final.errorMessage);
	const old = shop.presented[0];
	shop.spent.add(old);

	// The next credential write does not end until the test does.
	let writing = (): void => {};
	const write = new Promise<void>((resolve) => {
		writing = resolve;
	});
	let unblock = (): void => {};
	const blocked = new Promise<void>((resolve) => {
		unblock = resolve;
	});
	t.after(unblock);
	credentialStore.put = () => {
		writing();
		return blocked;
	};
	let open = (): void => {};
	const gate = new Promise<void>((resolve) => {
		open = resolve;
	});
	t.after(open);
	let sent = 0;
	shop.before = (credential) => (credential === old && ++sent === 2 ? gate : undefined);

	// The first call buys a credential and its write hangs. The second gets
	// its 402 on the old credential after that, and its drop waits behind
	// the write.
	const context = { messages: [{ role: "user" as const, content: "hi", timestamp: 0 }] };
	void streamSimple(paidModel(shop.url), context).result();
	const abort = new AbortController();
	const second = streamSimple(paidModel(shop.url), context, { signal: abort.signal }).result();
	await write;
	open();
	await new Promise((resolve) => setTimeout(resolve, 50));
	abort.abort();

	const ended = await Promise.race([
		second,
		new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 1_000)),
	]);
	assert.ok(ended, "the aborted call must not wait for the write");
	assert.equal(ended.stopReason, "aborted");
	assert.equal(wallet.sends(), 2);
});

test("a credential write that fails does not stop a later drop for the same key", async (t) => {
	const shop = await chargeSeller(t, { reuse: true });
	const wallet = bridge();
	const { streamSimple, credentialStore } = await session(wallet.wallet);

	const first = await ask(streamSimple, shop.url);
	assert.equal(first.final.stopReason, "stop", first.final.errorMessage);
	shop.spent.add(shop.presented[0]);

	// The next credential is written, but its write reports a failure.
	const put = credentialStore.put.bind(credentialStore);
	let failed = false;
	credentialStore.put = async (key, credential) => {
		await put(key, credential);
		if (!failed) {
			failed = true;
			throw new Error("disk full");
		}
	};
	const second = await ask(streamSimple, shop.url);
	assert.equal(second.final.stopReason, "stop", second.final.errorMessage);
	assert.equal(wallet.sends(), 2);

	// That credential runs out: the next prompt drops it and buys another.
	shop.spent.add(shop.presented[shop.presented.length - 1]);
	const third = await ask(streamSimple, shop.url);
	assert.equal(third.final.stopReason, "stop", third.final.errorMessage);
	assert.equal(wallet.sends(), 3);
});

test("a refused credential that is still stored is dropped", async (t) => {
	const shop = await chargeSeller(t, { reuse: true });
	const wallet = bridge();
	const { streamSimple } = await session(wallet.wallet);
	const context = { messages: [{ role: "user" as const, content: "hi", timestamp: 0 }] };

	const first = await ask(streamSimple, shop.url);
	assert.equal(first.final.stopReason, "stop", first.final.errorMessage);
	const old = shop.presented[0];
	shop.spent.add(old);

	// The next prompt gets a 402 on the old credential and its payment
	// fails, so nothing replaces the old credential in the store.
	wallet.failWith = "no route";
	assert.equal((await streamSimple(paidModel(shop.url), context).result()).stopReason, "error");
	wallet.failWith = undefined;

	// The prompt after it does not send the old credential again.
	const third = await ask(streamSimple, shop.url);
	assert.equal(third.final.stopReason, "stop", third.final.errorMessage);
	assert.equal(shop.presented.filter((credential) => credential === old).length, 2);
});

test("a token read before its write is over is credited to its purchase", async (t) => {
	const shop = await seller(t);
	const wallet = bridge();
	const { streamSimple, tokenStore } = await session(wallet.wallet);
	const context = { messages: [{ role: "user" as const, content: "hi", timestamp: 0 }] };

	// The store lets the new token be read before its write is over, and
	// the write ends only after another call has read it and been served.
	let published = (): void => {};
	const visible = new Promise<void>((resolve) => {
		published = resolve;
	});
	let open = (): void => {};
	const gate = new Promise<void>((resolve) => {
		open = resolve;
	});
	t.after(open);
	const put = tokenStore.put.bind(tokenStore);
	tokenStore.put = async (key, token) => {
		await put(key, token);
		published();
		await gate;
	};
	// The buyer's paid retry, the second request sent with the token, fails.
	shop.overloaded = () => shop.presented.length === 2;

	const buyer = streamSimple(paidModel(shop.url), context).result();
	await visible;
	const reader = await streamSimple(paidModel(shop.url), context).result();
	assert.equal(reader.stopReason, "stop", reader.errorMessage);
	open();
	assert.equal((await buyer).stopReason, "error");
	assert.equal(wallet.sends(), 1);

	// The token was served, so when it runs out the next prompt pays.
	const spent = shop.presented[0];
	const accept = shop.accept;
	shop.accept = (credential) => credential !== spent && accept(credential);
	const next = await ask(streamSimple, shop.url);
	assert.equal(next.final.stopReason, "stop", next.final.errorMessage);
	assert.equal(wallet.sends(), 2);
});
