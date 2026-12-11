import { join } from "node:path";
import type { ExtensionAPI, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import {
	BundleTracker,
	type Colorizer,
	FileBundleStore,
	formatBar,
	MemoryBundleStore,
	StreamProjection,
	throttle,
} from "./bundle.ts";
import { CatalogCache, type CatalogModel, fetchCatalog, toProviderModels } from "./catalog.ts";
import { registerReceiptCommands, registerWalletCommands } from "./commands.ts";
import { refreshWhileEmpty } from "./footer.ts";
import { formatSat } from "./format.ts";
import { MockInvoicePayer, WalletInvoicePayer } from "./payer.ts";
import { PendingPayments } from "./pending.ts";
import { buildBudgetPolicy } from "./policy.ts";
import { makeStreamSimple, wireModelId } from "./provider.ts";
import { dataDir, FileCredentialStore, FileReceiptLog, FileTokenStore } from "./store.ts";
import { formatFooter, type Pending, SpotRate } from "./usd.ts";
import { sharedWalletService, walletIdentity } from "./wallet.ts";

// PROVIDER_ID is the model provider this extension registers. Users select it
// with `/model pi402/<model>`.
const PROVIDER_ID = "pi402";

// DEFAULT_PROXY_URL is the local L402 proxy used when L402_PROXY_URL is unset.
const DEFAULT_PROXY_URL = "http://localhost:8402";

// BUILT_IN_MODELS is the menu until the seller publishes its own in its rate
// file, and for a seller that never does (see catalog.ts).
const BUILT_IN_MODELS: CatalogModel[] = [
	{
		// Sent as-is: this is Venice's own id, for a seller whose
		// upstream is Venice (api.venice.ai/api/v1) rather than
		// Baseten. Point L402_PROXY_URL at the seller's /api/v1.
		id: "deepseek-v4-1-flash",
		wireId: wireModelId("deepseek-v4-1-flash"),
		name: "DeepSeek V4.1 Flash (L402)",
		input: ["text", "image"],
		reasoning: true,
		contextWindow: 1_000_000,
		maxTokens: 32_768,
	},
	{
		// Maps to deepseek-ai/DeepSeek-V4-Flash-0731 on the wire.
		// The budget option: one of the cheapest bundles, so it is
		// also the cheapest way to exercise the paid path end to end.
		id: "deepseek-v4-flash",
		wireId: wireModelId("deepseek-v4-flash"),
		name: "DeepSeek V4 Flash (L402)",
		input: ["text"],
		reasoning: true,
		contextWindow: 1_000_000,
		maxTokens: 32_768,
	},
	{
		// Maps to zai-org/GLM-5.2 on the wire.
		id: "glm-5.2",
		wireId: wireModelId("glm-5.2"),
		name: "GLM 5.2 (L402)",
		input: ["text"],
		reasoning: true,
		contextWindow: 200_000,
		maxTokens: 8_192,
	},
	{
		// Maps to zai-org/GLM-5.3 on the wire. Same upstream list
		// price as GLM 5.2 on Baseten, 1M-token context.
		id: "glm-5.3",
		wireId: wireModelId("glm-5.3"),
		name: "GLM 5.3 (L402)",
		input: ["text"],
		reasoning: true,
		contextWindow: 1_048_576,
		maxTokens: 32_768,
	},
	{
		// Maps to zai-org/GLM-5.3-Flash on the wire. A budget model
		// in the same price range as DeepSeek V4 Flash.
		id: "glm-5.3-flash",
		wireId: wireModelId("glm-5.3-flash"),
		name: "GLM 5.3 Flash (L402)",
		input: ["text"],
		reasoning: true,
		contextWindow: 1_048_576,
		maxTokens: 32_768,
	},
	{
		// Maps to moonshotai/Kimi-K3 on the wire. Natively
		// multimodal with a 1M-token context.
		id: "kimi-k3",
		wireId: wireModelId("kimi-k3"),
		name: "Kimi K3 (L402)",
		input: ["text", "image"],
		reasoning: true,
		contextWindow: 1_048_576,
		maxTokens: 32_768,
	},
	{
		// Maps to moonshotai/Kimi-K3.1-Pro on the wire. 1M-token
		// context, priced below Kimi K3 upstream.
		id: "kimi-k3.1-pro",
		wireId: wireModelId("kimi-k3.1-pro"),
		name: "Kimi K3.1 Pro (L402)",
		input: ["text"],
		reasoning: true,
		contextWindow: 1_000_000,
		maxTokens: 32_768,
	},
];

// The extension entry point. Pi calls this with the ExtensionAPI when the
// extension is loaded. Everything the extension does is registered here; Pi core
// is never modified.
export default function (pi: ExtensionAPI): void {
	const proxyUrl = process.env.L402_PROXY_URL ?? DEFAULT_PROXY_URL;

	// The wallet holds the embedded walletdk instance. Pi runs this factory
	// again whenever it replaces the session, and the runtime is process-wide,
	// so every run shares one service instead of starting a second runtime.
	const wallet = sharedWalletService();

	// The footer status shows the wallet balance, and a one-line notice marks
	// each payment, so an agent that spends on its own never does it silently.
	// The UI handle arrives with session_start; it is a convenience only, so a
	// failure here (no UI, a stale session, a balance read that errors) is
	// swallowed and never reaches a payment.
	let ui: ExtensionUIContext | undefined;

	// The footer also shows the balance's dollar value. The rate is fetched in
	// the background and cached, so it never delays startup or a payment; the
	// footer redraws with the last balance when a rate first arrives.
	let lastBalance: number | undefined;
	let pending: Pending = { outSat: 0, inSat: 0 };
	const drawBalance = (sat: number): void => {
		lastBalance = sat;
		ui?.setStatus("pi-402", formatFooter(sat, spot.rate(), pending, bundleBar()));
	};

	// The bundle bar is drawn from the tracker's last estimate. Colors come
	// from Pi's theme when the UI has one, and the bar is plain text
	// otherwise.
	//
	// While responses stream, the bar shows the persisted remainder less what
	// they are expected to cost so far. The projection is display state only:
	// the persisted estimate changes when a response ends.
	let bundle: { remaining: number; total: number; inputUsdPerMtok: number; outputUsdPerMtok: number } | undefined;
	const live = new StreamProjection();
	const bundleBar = (): string | undefined => {
		if (!bundle) {
			return undefined;
		}
		let colorize: Colorizer | undefined;
		try {
			const theme = ui?.theme;
			if (theme) {
				colorize = (color, text) => theme.fg(color, text);
			}
		} catch {
			// A stale session's theme is not worth failing the draw.
		}
		const remaining = currentModel ? live.project(bundle, currentModel) : bundle.remaining;
		return formatBar(remaining, bundle.total, colorize);
	};

	// refreshBundle re-reads the estimate for the model in use and redraws.
	let currentModel: string | undefined;
	const refreshBundle = async (): Promise<void> => {
		if (!tracker || !currentModel) {
			return;
		}
		const state = await tracker.current(currentModel);
		bundle = state && {
			remaining: state.remaining,
			total: state.bundleTokens,
			inputUsdPerMtok: state.inputUsdPerMtok,
			outputUsdPerMtok: state.outputUsdPerMtok,
		};
		if (lastBalance !== undefined) {
			drawBalance(lastBalance);
		}
	};

	// redrawLive repaints the footer while a response streams, at most about
	// four times a second. A failed draw is swallowed by the throttle.
	const redrawLive = throttle(() => {
		if (lastBalance !== undefined) {
			drawBalance(lastBalance);
		}
	});

	// settle persists a response's debit, then drops its projection and
	// redraws from the persisted estimate. Dropping only after the debit
	// lands keeps the bar from counting the response twice or not at all.
	const settle = (
		stream: object,
		model: string,
		promptTokens: number,
		completionTokens: number,
		cachedTokens = 0,
	): void => {
		const done = (): void => {
			live.drop(stream);
			void refreshBundle().catch(() => {});
		};
		if (!tracker) {
			done();
			return;
		}
		void tracker.debit(model, promptTokens, completionTokens, cachedTokens).then(done, done);
	};

	// readBalance reads the spendable balance and remembers what is pending,
	// so a draw shows the in-flight amounts beside it.
	const readBalance = async (): Promise<number> => {
		const status = await wallet.status();
		pending = { outSat: status.outgoingSat, inSat: status.arrivingSat };
		return status.spendableSat;
	};
	const spot = new SpotRate(fetch, () => {
		if (lastBalance !== undefined) {
			drawBalance(lastBalance);
		}
	});
	const showBalance = async (paidSat?: number): Promise<number | undefined> => {
		const target = ui;
		if (!target) {
			return undefined;
		}

		try {
			const balance = await readBalance();
			drawBalance(balance);
			if (paidSat !== undefined) {
				target.notify(`pi-402 paid ${formatSat(paidSat)} sat (${formatSat(balance)} sat left)`, "info");
			}
			return balance;
		} catch {
			// Leave the last status in place.
			return undefined;
		}
	};

	const mockMode = process.env.PI402_MOCK_PAYER === "1";

	// Durable state: paid tokens and the receipt ledger live under the data
	// dir, so a paid bundle survives a restart instead of being re-purchased
	// and every spend leaves an auditable record. Mock mode stays in-memory,
	// keeping fake spends out of the real ledger.
	const stateDir = dataDir();
	const tokenStore = mockMode ? undefined : new FileTokenStore(join(stateDir, "tokens.json"));
	const credentialStore = mockMode ? undefined : new FileCredentialStore(join(stateDir, "credentials.json"));
	const receiptLog = mockMode ? undefined : new FileReceiptLog(join(stateDir, "receipts.ndjson"));

	// The model menu starts from the seller's last published menu, or the
	// built-in list, and follows the seller's rate file from then on. The wire
	// id of each model comes from the same menu. Mock mode keeps no cache.
	let origin: string | undefined;
	try {
		origin = new URL(proxyUrl).origin;
	} catch {
		// No menu refresh without a parseable proxy URL.
	}
	const catalogCache = mockMode ? undefined : new CatalogCache(join(stateDir, "catalog.json"));
	let catalog: CatalogModel[] = BUILT_IN_MODELS;
	// Every Pi id seen this session keeps its wire id, so a model the seller
	// drops mid-session still sends its real slug, not its Pi id.
	const wireIds = new Map<string, string>();
	const setCatalog = (models: CatalogModel[]): void => {
		catalog = models;
		for (const model of models) {
			wireIds.set(model.id, model.wireId);
		}
	};
	setCatalog((origin && catalogCache?.read(origin, BUILT_IN_MODELS)) || BUILT_IN_MODELS);
	const wire = (id: string): string => wireIds.get(id) ?? wireModelId(id);

	// The bundle tracker keeps the estimate of what is left of the paid
	// bundle, per seller origin and model. An unparseable proxy URL just
	// means no bar.
	let tracker: BundleTracker | undefined;
	try {
		tracker = new BundleTracker(
			new URL(proxyUrl).origin,
			mockMode ? new MemoryBundleStore() : new FileBundleStore(join(stateDir, "bundles.json")),
		);
	} catch {
		// No bar.
	}

	// The daily cap is seeded from the ledger, so a restart mid-day cannot
	// reset the day's spend to zero.
	const policy = buildBudgetPolicy(pi, receiptLog);

	// Each payment is written to the ledger before it is sent. One whose
	// outcome is unknown holds off new payments for its seller and model
	// until the wallet reports what became of it, and keeps counting toward
	// the daily cap meanwhile.
	const pendingPayments = receiptLog
		? new PendingPayments(receiptLog, { wallet, walletId: walletIdentity() })
		: undefined;

	// The mock payer exercises the buyer loop end to end against a mock proxy
	// with no Lightning at all; the real payer settles through walletdk.
	const payer = mockMode
		? new MockInvoicePayer()
		: new WalletInvoicePayer(
				wallet,
				policy,
				async ({ amountPaidSat }) => {
					await showBalance(amountPaidSat);

					// A payment bought a new bundle for the model in use.
					// This runs detached: the rate fetch must never hold up
					// the paid retry.
					const model = currentModel;
					if (tracker && model) {
						void tracker.start(model).then(refreshBundle, () => {});
					}
				},
				pendingPayments,
			);

	// Bootstrap the wallet once per session. In mock mode there is no wallet
	// to load, so the session starts without touching the WASM at all.
	if (!mockMode) {
		pi.on("session_start", async (_event, ctx) => {
			await wallet.startAndUnlock();
			ui = ctx.ui;

			// Show the persisted bundle estimate for the selected model, so
			// a restart does not blank the bar until the first request.
			if (ctx.model?.provider === PROVIDER_ID) {
				currentModel = wire(ctx.model.id);
			}
			await refreshBundle();
			const balance = await showBalance();

			// The wallet reports ready before its first sync completes, so a
			// zero here may be a read that beat the sync. Keep refreshing the
			// footer for a bounded time rather than leave it stale until the
			// first payment. This runs detached so startup is not delayed.
			if (!balance) {
				void refreshWhileEmpty(readBalance, drawBalance);
			}

			// Say so when an earlier run left payments without an outcome,
			// since they hold off payments for their models. Detached, like
			// the refresh: the wallet lookups must not delay startup.
			void warnAboutPendingPayments(pendingPayments, ctx.ui);
		});

		pi.on("model_select", async (event) => {
			currentModel = event.model.provider === PROVIDER_ID ? wire(event.model.id) : undefined;
			await refreshBundle();
		});

		// Release the wallet when Pi tears the extension down. Without this
		// the WASM runtime and its SQLite worker thread keep Node's event
		// loop alive, and a non-interactive `pi -p` never exits.
		//
		// Only a quit stops it. Pi also emits session_shutdown when it replaces
		// the session (reload, new, resume, fork) and keeps running, and the
		// next session needs the wallet the SQLite bridge belongs to.
		pi.on("session_shutdown", async (event) => {
			if (event.reason === "quit") {
				await wallet.stop();
			}
		});
	}

	// Register the paid model provider. Its streamSimple owns the request path,
	// so the paying fetch is injected without any change to Pi core.
	pi.registerProvider(PROVIDER_ID, {
		api: "l402-openai",
		baseUrl: proxyUrl,
		// The proxy holds the real model credential; Pi sends no API key.
		apiKey: "unused",
		models: toProviderModels(catalog),
		// Pi refreshes the menu at startup and whenever the model picker opens.
		// Offline phases get the cached menu; a network phase reads the
		// seller's file, and anything short of a usable menu keeps the last one.
		refreshModels: async (context) => {
			if (context.allowNetwork && origin) {
				const fresh = await fetchCatalog(origin, BUILT_IN_MODELS, fetch, context.signal);
				if (fresh) {
					setCatalog(fresh.models);
					try {
						catalogCache?.write(origin, fresh.body);
					} catch {
						// The cache only speeds up the next start.
					}
				}
			}
			return toProviderModels(catalog);
		},
		streamSimple: makeStreamSimple({
			payer,
			wireModelId: wire,
			policy,
			pending: pendingPayments,
			tokenStore,
			credentialStore,
			receiptLog,
			onRequest: (model) => {
				const first = currentModel === undefined;
				currentModel = model;
				if (first) {
					void refreshBundle();
				}
			},
			onProgress: (model, promptEstimate, completionEstimate, stream) => {
				live.update(stream, model, promptEstimate, completionEstimate);
				redrawLive.call();
			},
			// The exact usage replaces the projection: the bar lands on the
			// real figure, which may differ a little from the last estimate.
			onUsage: (model, promptTokens, completionTokens, stream, cachedTokens) => {
				settle(stream, model, promptTokens, completionTokens, cachedTokens);
			},
			onStreamEnd: (model, stream, outcome) => {
				// A response that was never accepted debits nothing. One that
				// was accepted and then ended without usage is settled at its
				// estimate, which mirrors the seller: it debits an abandoned
				// stream at prompt plus completion estimates too. The clamp
				// at zero is applyUsage's.
				const estimate = outcome === "no-usage" ? live.get(stream) : undefined;
				if (estimate) {
					settle(stream, model, estimate.prompt, estimate.completion);
				} else {
					live.drop(stream);
					void refreshBundle().catch(() => {});
				}
			},
		}),
	});

	registerWalletCommands(pi, wallet);
	if (receiptLog) {
		registerReceiptCommands(pi, receiptLog, pendingPayments);
	}
}

// warnAboutPendingPayments checks the payments sent without a known outcome
// against the wallet, and says so if any are still open. Like the balance it
// is a convenience: a failure is swallowed, and a payment is refused either
// way while one is open.
async function warnAboutPendingPayments(pending: PendingPayments | undefined, ui: ExtensionUIContext): Promise<void> {
	if (!pending) {
		return;
	}
	try {
		const open = await pending.review();
		if (open.length > 0) {
			ui.notify(
				`pi-402: ${open.length} earlier payment(s) were sent and have not settled or failed. pi-402 will not ` +
					"pay again for the same model until the wallet reports what became of them. See /receipts.",
				"warning",
			);
		}
	} catch {
		// The check before each payment runs the same review.
	}
}
