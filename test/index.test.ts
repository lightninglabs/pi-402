import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { EXPIRY_NOTICE_HORIZON_BLOCKS } from "../src/expiry.ts";
import extension from "../src/index.ts";

type Handler = (event: any, ctx: any) => Promise<void> | void;

// WALLET_KEY mirrors the globalThis key the process-wide wallet lives under.
const WALLET_KEY = Symbol.for("pi-402.walletService");

// fakeRuntime installs a stand-in for the embedded wallet runtime's dispatcher
// and records every verb the extension sends it. Like the real runtime, it
// refuses a second start.
function fakeRuntime(
	balance: () => number,
	pendingOutSat = 0,
	verbs: Record<string, (req: any) => Promise<unknown>> = {},
) {
	const calls: string[] = [];
	let started = false;
	(globalThis as any).wavewalletdkCall = async (method: string, req?: any) => {
		calls.push(method);
		const verb = verbs[method];
		if (verb) {
			return verb(req);
		}
		switch (method) {
			case "start":
				if (started) {
					throw new Error("wavewalletdk mobile already started");
				}
				started = true;
				return {};
			case "status":
				return { Ready: true, Balance: { ConfirmedSat: balance(), PendingOutSat: pendingOutSat } };
			default:
				return {};
		}
	};
	return calls;
}

// loadExtension runs the extension factory against a fake Pi, as Pi does on
// every session it creates, and returns the handlers it registered.
function loadExtension() {
	const handlers = new Map<string, Handler>();
	const pi = {
		on: (name: string, handler: Handler) => handlers.set(name, handler),
		registerProvider: () => {},
		registerCommand: () => {},
	};
	extension(pi as any);
	return handlers;
}

// fakeUi records the footer statuses it is handed.
function fakeUi() {
	const statuses: string[] = [];
	return {
		statuses,
		ctx: { ui: { setStatus: (_key: string, text: string) => statuses.push(text), notify: () => {} } },
	};
}

const saved = {
	fetch: globalThis.fetch,
	env: { ...process.env },
};

beforeEach(async () => {
	process.env.PI402_DATA_DIR = await mkdtemp(join(tmpdir(), "pi402-index-"));
	delete process.env.PI402_MOCK_PAYER;
	delete process.env.PI402_WALLETD_GATEWAY;
	delete (globalThis as any)[WALLET_KEY];
	delete (globalThis as any).wavewalletdkCall;

	// The footer's dollar rate must never reach the network.
	globalThis.fetch = (async () => {
		throw new Error("offline");
	}) as typeof fetch;
});

afterEach(() => {
	globalThis.fetch = saved.fetch;
	process.env = { ...saved.env };
	delete (globalThis as any)[WALLET_KEY];
	delete (globalThis as any).wavewalletdkCall;
});

test("re-running the factory after /new starts the runtime exactly once", async () => {
	const calls = fakeRuntime(() => 1_000);

	// Pi's first session, then the session replaced by /new: the factory
	// runs again and session_start fires on the new instance.
	await loadExtension().get("session_start")?.({}, fakeUi().ctx);
	await loadExtension().get("session_start")?.({}, fakeUi().ctx);

	assert.equal(calls.filter((c) => c === "start").length, 1);
});

test("the footer follows the new session's UI after /new", async () => {
	let balance = 1_000;
	fakeRuntime(() => balance);

	const first = fakeUi();
	await loadExtension().get("session_start")?.({}, first.ctx);
	assert.equal(first.statuses.length, 1);

	balance = 2_500;
	const second = fakeUi();
	await loadExtension().get("session_start")?.({}, second.ctx);

	// The new handle gets the balance, and the old one is left alone.
	assert.equal(second.statuses.length, 1);
	assert.match(second.statuses[0], /2,500 sat/);
	assert.equal(first.statuses.length, 1);
});

test("a replaced session's shutdown leaves the wallet running, a quit stops it", async () => {
	const calls = fakeRuntime(() => 1_000);

	const first = loadExtension();
	await first.get("session_start")?.({}, fakeUi().ctx);
	await first.get("session_shutdown")?.({ reason: "new" }, {});
	assert.ok(!calls.includes("stop"));

	const second = loadExtension();
	await second.get("session_start")?.({}, fakeUi().ctx);
	await second.get("session_shutdown")?.({ reason: "quit" }, {});
	assert.ok(calls.includes("stop"));
});

test("the footer shows the spendable balance and the pending outbound amount apart", async () => {
	// Right after a payment the wallet reports nothing spendable and the sats
	// in flight as outgoing; the footer must not present those as available.
	fakeRuntime(() => 0, 7_000);

	const ui = fakeUi();
	await loadExtension().get("session_start")?.({}, ui.ctx);

	assert.equal(ui.statuses[0], "⚡ 0 sat · 7,000 pending");
});

test("the footer shows the persisted bundle bar, colored by the theme, after a restart", async () => {
	fakeRuntime(() => 10_000);
	delete process.env.L402_PROXY_URL;

	const { mkdir, writeFile } = await import("node:fs/promises");
	const dir = process.env.PI402_DATA_DIR as string;
	await mkdir(dir, { recursive: true });
	const bundle = {
		model: "deepseek-v4-1-flash",
		bundleTokens: 500_000,
		remaining: 310_000,
		startedAt: Date.now(),
		validDays: 30,
		inputUsdPerMtok: 0.375,
		outputUsdPerMtok: 1.5,
	};
	await writeFile(
		join(dir, "bundles.json"),
		JSON.stringify({ version: 1, bundles: { "http://localhost:8402|deepseek-v4-1-flash": bundle } }),
	);

	const ui = fakeUi();
	const ctx = {
		ui: { ...ui.ctx.ui, theme: { fg: (color: string, text: string) => `[${color}]${text}` } },
		model: { provider: "pi402", id: "deepseek-v4-1-flash" },
	};
	await loadExtension().get("session_start")?.({}, ctx);

	assert.equal(ui.statuses[0], "⚡ 10,000 sat · [success]▰▰▰▱▱ ~310k/500k tok");
});

// loadProvider runs the extension factory and returns the provider config it
// registered.
function loadProvider() {
	let config: any;
	const pi = {
		on: () => {},
		registerProvider: (_name: string, value: unknown) => {
			config = value;
		},
		registerCommand: () => {},
	};
	extension(pi as any);
	return config;
}

test("the model menu follows the seller's rate file and is cached for the next start", async () => {
	fakeRuntime(() => 0);
	process.env.L402_PROXY_URL = "https://s.example/v1";
	const urls: string[] = [];
	globalThis.fetch = (async (url: string) => {
		urls.push(String(url));
		const file = {
			version: 1,
			bundleValidDays: 30,
			models: {
				"zai-org/GLM-5.3-Flash": {
					bundleTokens: 1,
					inputUsdPerMtok: 1,
					outputUsdPerMtok: 1,
					name: "GLM 5.3 Flash",
				},
				"deepseek-ai/DeepSeek-V4-Flash-0731": { bundleTokens: 1, inputUsdPerMtok: 1, outputUsdPerMtok: 1 },
			},
		};
		return new Response(JSON.stringify(file), { status: 200 });
	}) as unknown as typeof fetch;

	// Until the seller answers, the menu is the built-in list.
	const first = loadProvider();
	assert.ok(first.models.some((m: { id: string }) => m.id === "kimi-k3"));

	// An offline refresh does not touch the network.
	const offline = await first.refreshModels({ allowNetwork: false, signal: new AbortController().signal });
	assert.deepEqual(offline, first.models);
	assert.deepEqual(urls, []);

	// A network refresh replaces the menu with the seller's.
	const refreshed = await first.refreshModels({ allowNetwork: true, signal: new AbortController().signal });
	assert.deepEqual(
		refreshed.map((m: { id: string }) => m.id),
		["glm-5.3-flash", "deepseek-v4-flash"],
	);
	assert.deepEqual(urls, ["https://s.example/pi402.json"]);

	// The next start shows the cached menu before any fetch.
	globalThis.fetch = (async () => {
		throw new Error("offline");
	}) as typeof fetch;
	const second = loadProvider();
	assert.deepEqual(
		second.models.map((m: { id: string }) => m.id),
		["glm-5.3-flash", "deepseek-v4-flash"],
	);

	// A failed refresh keeps the last menu.
	const kept = await second.refreshModels({ allowNetwork: true, signal: new AbortController().signal });
	assert.deepEqual(kept, second.models);
});

test("a model from the seller's menu is requested by its wire id", async () => {
	fakeRuntime(() => 0);
	const { createServer } = await import("node:http");
	const bodies: { model?: string }[] = [];
	const server = createServer((req, res) => {
		if (req.url === "/pi402.json") {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ version: 1, models: { "zai-org/GLM-5.3-Flash": { contextTokens: 1_048_576 } } }));
			return;
		}
		let raw = "";
		req.on("data", (chunk) => {
			raw += chunk;
		});
		req.on("end", () => {
			bodies.push(JSON.parse(raw));
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.write(`data: ${JSON.stringify({ id: "1", choices: [{ index: 0, delta: { content: "ok" } }] })}\n\n`);
			res.end("data: [DONE]\n\n");
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
	process.env.L402_PROXY_URL = `${base}/v1`;
	globalThis.fetch = saved.fetch;

	try {
		const provider = loadProvider();
		const models = await provider.refreshModels({ allowNetwork: true, signal: new AbortController().signal });
		const model = models.find((m: { id: string }) => m.id === "glm-5.3-flash");
		assert.ok(model);
		const stream = provider.streamSimple(
			{ ...model, api: "l402-openai", provider: "pi402", baseUrl: `${base}/v1` },
			{ messages: [] },
		);
		for await (const _event of stream) {
			// Drain.
		}
	} finally {
		server.close();
	}
	assert.deepEqual(
		bodies.map((b) => b.model),
		["zai-org/GLM-5.3-Flash"],
	);
});

// writeMenuAndBundle seeds the data dir with a cached seller menu holding a
// model the built-in list does not know (wire id acme/new-model-1, Pi id
// new-model-1) and a persisted bundle for it under its wire id.
async function writeMenuAndBundle(): Promise<void> {
	const { mkdir, writeFile } = await import("node:fs/promises");
	const dir = process.env.PI402_DATA_DIR as string;
	await mkdir(dir, { recursive: true });
	const origin = "http://localhost:8402";
	const menu = { version: 1, models: { "acme/new-model-1": { name: "New Model" } } };
	await writeFile(join(dir, "catalog.json"), JSON.stringify({ version: 1, sellers: { [origin]: menu } }));
	const bundle = {
		model: "acme/new-model-1",
		bundleTokens: 500_000,
		remaining: 310_000,
		startedAt: Date.now(),
		validDays: 30,
		inputUsdPerMtok: 0.375,
		outputUsdPerMtok: 1.5,
	};
	await writeFile(
		join(dir, "bundles.json"),
		JSON.stringify({ version: 1, bundles: { [`${origin}|acme/new-model-1`]: bundle } }),
	);
}

test("session_start finds a menu model's bundle under its wire id", async () => {
	fakeRuntime(() => 10_000);
	delete process.env.L402_PROXY_URL;
	await writeMenuAndBundle();

	const ui = fakeUi();
	await loadExtension().get("session_start")?.({}, { ...ui.ctx, model: { provider: "pi402", id: "new-model-1" } });

	// wireModelId("new-model-1") would look for a bundle that does not exist.
	assert.match(ui.statuses[0] ?? "", /~310k\/500k tok/);
});

test("model_select finds a menu model's bundle under its wire id", async () => {
	fakeRuntime(() => 10_000);
	delete process.env.L402_PROXY_URL;
	await writeMenuAndBundle();

	const handlers = loadExtension();
	const ui = fakeUi();
	await handlers.get("session_start")?.({}, ui.ctx);
	assert.doesNotMatch(ui.statuses.at(-1) ?? "", /tok/);

	await handlers.get("model_select")?.({ model: { provider: "pi402", id: "new-model-1" } }, ui.ctx);
	assert.match(ui.statuses.at(-1) ?? "", /~310k\/500k tok/);
});

test("a response with cached usage reaches the bundle bar through onUsage", async () => {
	fakeRuntime(() => 10_000);
	const { createServer } = await import("node:http");
	const { mkdir, readFile, writeFile } = await import("node:fs/promises");

	// The seller answers one SSE response: 1,000 prompt tokens, all cached.
	const server = createServer((req, res) => {
		req.resume();
		req.on("end", () => {
			const usage = {
				prompt_tokens: 1_000,
				completion_tokens: 0,
				total_tokens: 1_000,
				prompt_tokens_details: { cached_tokens: 1_000 },
			};
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.write(`data: ${JSON.stringify({ id: "1", choices: [{ index: 0, delta: { content: "hi" } }] })}\n\n`);
			res.write(`data: ${JSON.stringify({ id: "1", choices: [], usage })}\n\n`);
			res.end("data: [DONE]\n\n");
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
	process.env.L402_PROXY_URL = `${origin}/api/v1`;

	// Requests to the seller reach the local server; anything else stays
	// offline, the footer's dollar rate included.
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = input instanceof Request ? input.url : String(input);
		if (url.startsWith(origin)) {
			return saved.fetch(input, init);
		}
		throw new Error("offline");
	}) as typeof fetch;

	const dir = process.env.PI402_DATA_DIR as string;
	await mkdir(dir, { recursive: true });
	const path = join(dir, "bundles.json");
	const key = `${origin}|deepseek-v4-1-flash`;
	const bundle = {
		model: "deepseek-v4-1-flash",
		bundleTokens: 500_000,
		remaining: 310_000,
		startedAt: Date.now(),
		validDays: 30,
		inputUsdPerMtok: 0.375,
		outputUsdPerMtok: 1.5,
		cachedInputPermille: 100,
	};
	await writeFile(path, JSON.stringify({ version: 1, bundles: { [key]: bundle } }));

	const provider = loadProvider();

	try {
		const model = {
			id: "deepseek-v4-1-flash",
			api: "l402-openai",
			provider: "pi402",
			baseUrl: `${origin}/api/v1`,
			maxTokens: 3_000,
		};
		for await (const _event of provider.streamSimple(model, { messages: [] }, {})) {
			// Drain.
		}

		// The debit lands in the background after the stream ends.
		let remaining = bundle.remaining;
		for (let i = 0; i < 100 && remaining === bundle.remaining; i++) {
			await new Promise((resolve) => setTimeout(resolve, 20));
			remaining = JSON.parse(await readFile(path, "utf8")).bundles[key].remaining;
		}

		// 1,000 cached tokens at 100 permille of 0.375, against a 1.875 rate
		// sum: ceil(2 * 1,000 * 0.0375 / 1.875) = 40, not the 400 a fresh
		// prompt would cost.
		assert.equal(remaining, 309_960);
	} finally {
		server.close();
	}
});

// expiryRuntime serves getInfo and the vtxos view as the WASM bridge does,
// with one 1,000 sat VTXO expiring the given number of blocks past the tip.
function expiryRuntime(blocksLeft: number, freeWindowBlocks: number) {
	const tip = 250_000;
	return fakeRuntime(() => 1_000, 0, {
		getInfo: async () => ({ BlockHeight: tip, ServerInfo: { FreeRefreshWindowBlocks: freeWindowBlocks } }),
		list: async () => ({
			View: "vtxos",
			VTXOs: {
				VTXOs: [{ Outpoint: "aa:0", AmountSat: 1_000, Status: "live", BatchExpiry: tip + blocksLeft }],
				Total: 1,
			},
		}),
	});
}

// noticeUi records the notices it is handed.
function noticeUi() {
	const notices: { message: string; type: string }[] = [];
	return {
		notices,
		ctx: {
			ui: {
				setStatus: () => {},
				notify: (message: string, type: string) => notices.push({ message, type }),
			},
		},
	};
}

// settle lets the detached checks that session_start starts run to the end.
async function settle(): Promise<void> {
	for (let i = 0; i < 10; i++) {
		await new Promise((resolve) => setImmediate(resolve));
	}
}

test("session_start warns when funds reach the notice horizon, and not a block before", async () => {
	for (const [blocksLeft, shown] of [
		[EXPIRY_NOTICE_HORIZON_BLOCKS, true],
		[EXPIRY_NOTICE_HORIZON_BLOCKS + 1, false],
	] as const) {
		delete (globalThis as any)[WALLET_KEY];
		expiryRuntime(blocksLeft, 0);
		const ui = noticeUi();
		await loadExtension().get("session_start")?.({}, ui.ctx);
		await settle();

		const expiry = ui.notices.filter((n) => /batch expiry/.test(n.message));
		assert.equal(expiry.length, shown ? 1 : 0, `${blocksLeft} blocks left`);
		if (shown) {
			assert.equal(expiry[0].type, "warning");
			assert.match(expiry[0].message, /1,000 sat in your wallet reaches its batch expiry/);
		}
	}
});

test("session_start warns once the free-refresh window opens, before the horizon", async () => {
	const window = EXPIRY_NOTICE_HORIZON_BLOCKS + 300;
	for (const [blocksLeft, shown] of [
		[window, true],
		[window + 1, false],
	] as const) {
		delete (globalThis as any)[WALLET_KEY];
		expiryRuntime(blocksLeft, window);
		const ui = noticeUi();
		await loadExtension().get("session_start")?.({}, ui.ctx);
		await settle();

		const expiry = ui.notices.filter((n) => /batch expiry/.test(n.message));
		assert.equal(expiry.length, shown ? 1 : 0, `${blocksLeft} blocks left`);
		if (shown) {
			assert.match(expiry[0].message, /can refresh it on its own while Pi is running\. Leave Pi running/);
		}
	}
});

test("session_start does not wait for the expiry check, and a failed read stays quiet", async () => {
	// A getInfo that never answers must not hold up startup.
	fakeRuntime(() => 1_000, 0, { getInfo: () => new Promise(() => {}) });
	const stalled = noticeUi();
	let timer: NodeJS.Timeout | undefined;
	const started = await Promise.race([
		Promise.resolve(loadExtension().get("session_start")?.({}, stalled.ctx)).then(() => true),
		new Promise<boolean>((resolve) => {
			timer = setTimeout(() => resolve(false), 2_000);
		}),
	]);
	clearTimeout(timer);
	assert.equal(started, true);
	assert.deepEqual(stalled.notices, []);

	// A read that fails is swallowed, not left as an unhandled rejection.
	const unhandled: unknown[] = [];
	const onUnhandled = (err: unknown) => unhandled.push(err);
	process.on("unhandledRejection", onUnhandled);
	try {
		delete (globalThis as any)[WALLET_KEY];
		fakeRuntime(() => 1_000, 0, {
			getInfo: async () => {
				throw new Error("wallet actor not initialized");
			},
		});
		const failed = noticeUi();
		await loadExtension().get("session_start")?.({}, failed.ctx);
		await settle();
		assert.deepEqual(failed.notices, []);
		assert.deepEqual(unhandled, []);
	} finally {
		process.off("unhandledRejection", onUnhandled);
	}
});

// waitFor polls until done() holds or the deadline passes. The follow-up
// expiry check waits on the footer's balance poll, which ticks every two
// seconds.
async function waitFor(done: () => boolean, ms = 5_000): Promise<void> {
	const deadline = Date.now() + ms;
	while (!done() && Date.now() < deadline) {
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
}

// syncingRuntime is a wallet whose first status and list calls see nothing
// yet, as during a seed restore, and whose later ones see a 1,000 sat VTXO
// expiring blocksLeft blocks past the tip. It counts the list calls.
function syncingRuntime(blocksLeft: number, firstListEmpty: boolean) {
	const tip = 250_000;
	let statuses = 0;
	const counts = { list: 0 };
	fakeRuntime(() => 1_000, 0, {
		status: async () => ({ Ready: true, Balance: { ConfirmedSat: statuses++ < 2 ? 0 : 1_000 } }),
		getInfo: async () => ({ BlockHeight: tip, ServerInfo: { FreeRefreshWindowBlocks: 0 } }),
		list: async () => {
			counts.list++;
			const rows =
				firstListEmpty && counts.list === 1
					? []
					: [{ Outpoint: "aa:0", AmountSat: 1_000, Status: "live", BatchExpiry: tip + blocksLeft }];
			return { View: "vtxos", VTXOs: { VTXOs: rows, Total: rows.length } };
		},
	});
	return counts;
}

test("session_start checks the expiry once more after the first sync when the first check found nothing", async () => {
	const counts = syncingRuntime(10, true);
	const ui = noticeUi();
	await loadExtension().get("session_start")?.({}, ui.ctx);
	await settle();
	assert.equal(counts.list, 1);
	assert.deepEqual(ui.notices, []);

	await waitFor(() => ui.notices.length > 0);
	assert.equal(counts.list, 2);
	assert.equal(ui.notices.length, 1);
	assert.match(ui.notices[0].message, /reaches its batch expiry/);
});

test("session_start does not check again when the first check found the VTXOs", async () => {
	const counts = syncingRuntime(10, false);
	const ui = noticeUi();
	await loadExtension().get("session_start")?.({}, ui.ctx);
	await settle();
	assert.equal(ui.notices.length, 1);

	// Past the first footer poll, by which the balance has synced.
	await new Promise((resolve) => setTimeout(resolve, 2_500));
	await settle();
	assert.equal(counts.list, 1);
	assert.equal(ui.notices.length, 1);
});
