import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtemp } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { type AssistantMessage, retryAssistantCall } from "@earendil-works/pi-ai";
import { encodeRequestObject, formatChallengeHeader } from "@lightninglabs/aperture-core/mpp";
import OpenAI from "openai";
import { MockInvoicePayer, WalletInvoicePayer } from "../src/payer.ts";
import { PendingPayments } from "../src/pending.ts";
import { buildBudgetPolicy } from "../src/policy.ts";
import { makeStreamSimple } from "../src/provider.ts";
import { MAX_RESENDS, PurchasedMeanwhile, ScopePurchases } from "../src/purchases.ts";
import { FileCredentialStore, FileReceiptLog, FileTokenStore } from "../src/store.ts";
import { WalletService } from "../src/wallet.ts";

const MODEL = "moonshotai/Kimi-K3";

// Each send pays its own invoice, so each has its own preimage and hash.
const preimage = (n: number) => n.toString(16).padStart(2, "0").repeat(32);
const hashOf = (preimageHex: string) => createHash("sha256").update(Buffer.from(preimageHex, "hex")).digest("hex");

// Seller plays aperture with prepaid bundles: a request with no credential,
// or with one it does not take, gets a fresh L402 challenge with a new
// macaroon; a request with a macaroon it takes gets a short streamed
// completion. accept decides which macaroons it takes; by default, every one
// it issued. presented lists the macaroon of every request that sent one.
interface Seller {
	url: string;
	challenges: () => number;
	presented: string[];
	accept: (macaroon: string) => boolean;
}

async function seller(t: TestContext): Promise<Seller> {
	const issued = new Set<string>();
	let challenges = 0;
	const state: Seller = {
		url: "",
		challenges: () => challenges,
		presented: [],
		accept: (macaroon) => issued.has(macaroon),
	};
	const server = createServer((req, res) => {
		req.resume();
		req.on("end", () => {
			const auth = req.headers.authorization ?? "";
			const macaroon = auth.startsWith("L402 ") ? auth.slice(5).split(":")[0] : undefined;
			if (macaroon !== undefined) {
				state.presented.push(macaroon);
			}
			if (macaroon !== undefined && state.accept(macaroon)) {
				res.writeHead(200, { "content-type": "text/event-stream" });
				res.write(`data: ${JSON.stringify({ id: "1", choices: [{ index: 0, delta: { content: "hi" } }] })}\n\n`);
				res.write(
					`data: ${JSON.stringify({ id: "1", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`,
				);
				res.end("data: [DONE]\n\n");
				return;
			}
			challenges++;
			const minted = Buffer.from(`bundle-${challenges}`).toString("base64");
			issued.add(minted);
			res.writeHead(402, { "Content-Type": "application/json" });
			res.end(
				JSON.stringify({
					macaroon: minted,
					invoice: `lnbcrt5u1fresh${"q".repeat(challenges)}`,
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
async function session(wallet: WalletService, beforePut?: () => Promise<void>) {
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
	const credentialStore = new FileCredentialStore(join(dir, "credentials.json"));
	const streamSimple = makeStreamSimple({
		payer: new WalletInvoicePayer(wallet, policy, undefined, pending),
		policy,
		pending,
		tokenStore,
		credentialStore,
		receiptLog: ledger,
		wireModelId: (id) => id,
	});
	return { ledger, streamSimple, credentialStore };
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
	// Each token serves one request, as a single-use credential does.
	const used = new Set<string>();
	const accept = shop.accept;
	shop.accept = (macaroon) => {
		if (used.has(macaroon) || !accept(macaroon)) {
			return false;
		}
		used.add(macaroon);
		return true;
	};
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
