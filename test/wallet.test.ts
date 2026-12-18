import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { isRetryableAssistantError } from "@earendil-works/pi-ai";
import {
	assertCanAfford,
	assertSeedIsSafeToGenerate,
	assertWasmDirIsCommonJs,
	fundsFrom,
	parseWalletStatus,
	SendDeclinedError,
	WalletService,
	withFetchEnabled,
	writeSeedFile,
} from "../src/wallet.ts";

// A wallet that was never started has neither backend wired, so any call that
// reaches one fails with "wallet not started". These tests lean on that: if
// the amount guard rejects first, the backend is never consulted, which is
// exactly the property worth pinning down for a funding amount.
test("receiveInvoice rejects a non-positive or fractional amount before touching the wallet", async () => {
	const wallet = new WalletService();

	for (const bad of [0, -1, -50_000, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
		await assert.rejects(
			() => wallet.receiveInvoice(bad),
			/funding amount must be a positive whole number of sats/,
			`expected ${bad} to be refused`,
		);
	}
});

test("receiveInvoice passes a valid amount through to the backend", async () => {
	const wallet = new WalletService();

	// A well-formed amount clears the guard and reaches the backend, which is
	// absent here. Seeing the "not started" error (and not the guard's) proves
	// the guard let it through rather than silently swallowing it.
	await assert.rejects(() => wallet.receiveInvoice(50_000), /wallet not started/);
});

// gatewayStub stands in for the sidecar's HTTP/JSON gateway, recording the
// paths called so a bootstrap can be checked by the route it took.
function gatewayStub(routes: Record<string, () => { status: number; body: unknown }>) {
	const calls: string[] = [];
	const original = globalThis.fetch;

	globalThis.fetch = (async (url: string | URL | Request) => {
		const path = new URL(typeof url === "string" ? url : url instanceof URL ? url.href : url.url).pathname;
		calls.push(path);
		const handler = routes[path];
		if (!handler) {
			throw new Error(`unexpected call to ${path}`);
		}
		const { status, body } = handler();
		return new Response(JSON.stringify(body), {
			status,
			headers: { "Content-Type": "application/json" },
		});
	}) as typeof fetch;

	return {
		calls,
		restore: () => {
			globalThis.fetch = original;
		},
	};
}

// WALLET_NOT_READY is what waved answers the status probe with while no wallet
// has been created yet: a FailedPrecondition, not a description of an
// un-created wallet.
const notReady = () => ({
	status: 400,
	body: {
		code: 9,
		message: "get balance: rpc error: code = FailedPrecondition desc = wallet is not ready (create first)",
		details: [
			{
				"@type": "type.googleapis.com/google.rpc.ErrorInfo",
				reason: "WALLET_NOT_READY",
				domain: "wavelength/wallet",
			},
		],
	},
});

test("startAndUnlock creates the wallet when the status probe reports none exists", async () => {
	// The first run of a fresh sidecar fails the status probe outright rather
	// than answering "not created". Treating that as fatal aborts the whole
	// session before the create path is ever reached, which is exactly the
	// state create exists to resolve.
	const stub = gatewayStub({
		"/v1/wallet/status": notReady,
		"/v1/wallet/unlock": () => ({
			status: 400,
			body: {
				code: 9,
				message: "unlock wallet: rpc error: code = FailedPrecondition desc = wallet is not locked (state=none)",
			},
		}),
		"/v1/wallet/create": () => ({ status: 200, body: { identity_pubkey: "02aa" } }),
	});

	process.env.PI402_WALLETD_GATEWAY = "http://localhost:10041";
	try {
		await new WalletService().startAndUnlock();
		assert.deepEqual(stub.calls, ["/v1/wallet/status", "/v1/wallet/unlock", "/v1/wallet/create"]);
	} finally {
		stub.restore();
		delete process.env.PI402_WALLETD_GATEWAY;
	}
});

test("startAndUnlock surfaces a daemon fault instead of creating a wallet over it", async () => {
	// A probe that fails for any other reason means we cannot tell what state
	// the wallet is in. Creating one anyway would be the wrong move: a
	// reachable-but-faulty daemon may already hold a funded wallet.
	const stub = gatewayStub({
		"/v1/wallet/status": () => ({ status: 500, body: { code: 13, message: "internal error" } }),
	});

	process.env.PI402_WALLETD_GATEWAY = "http://localhost:10041";
	try {
		await assert.rejects(() => new WalletService().startAndUnlock(), /internal error/);
		assert.deepEqual(stub.calls, ["/v1/wallet/status"], "must not have tried to create a wallet");
	} finally {
		stub.restore();
		delete process.env.PI402_WALLETD_GATEWAY;
	}
});

test("startAndUnlock only unlocks when a wallet already exists but is locked", async () => {
	const stub = gatewayStub({
		"/v1/wallet/status": () => ({ status: 200, body: { unlocked: false } }),
		"/v1/wallet/unlock": () => ({ status: 200, body: {} }),
	});

	process.env.PI402_WALLETD_GATEWAY = "http://localhost:10041";
	try {
		await new WalletService().startAndUnlock();
		assert.deepEqual(stub.calls, ["/v1/wallet/status", "/v1/wallet/unlock"]);
	} finally {
		stub.restore();
		delete process.env.PI402_WALLETD_GATEWAY;
	}
});

// embeddedStub installs a fake wavewalletdkCall dispatcher, the global the
// WASM bridge would install. loadWavewalletdk returns an existing dispatcher
// rather than instantiating the module, so this is the seam that lets the
// embedded bootstrap run without any WASM at all. Calls are recorded so a
// test can assert on the route a bootstrap took.
function embeddedStub(handlers: Record<string, (req: any) => unknown>) {
	const calls: Array<{ method: string; req: any }> = [];
	(globalThis as any).wavewalletdkCall = async (method: string, req?: unknown) => {
		calls.push({ method, req });
		const handler = handlers[method];
		if (!handler) {
			throw new Error(`unexpected call to ${method}`);
		}
		return handler(req);
	};
	return {
		calls,
		methods: () => calls.map((call) => call.method),
		restore: () => {
			delete (globalThis as any).wavewalletdkCall;
		},
	};
}

// walletDirEnv points the embedded wallet at a throwaway directory and cleans
// the override up afterwards. Tests must never touch a real ~/.pi402/wallet.
async function walletDirEnv(): Promise<{ dir: string; restore: () => void }> {
	const dir = await mkdtemp(join(tmpdir(), "pi402-wallet-"));
	process.env.PI402_WALLET_DIR = dir;
	return {
		dir,
		restore: () => {
			delete process.env.PI402_WALLET_DIR;
		},
	};
}

test("startAndUnlock refuses to create a wallet over a stale seed file", async () => {
	const env = await walletDirEnv();
	await writeFile(join(env.dir, "seed.txt"), "old words from an earlier wallet\n", { mode: 0o600 });

	const stub = embeddedStub({
		start: () => ({}),
		unlockWallet: () => {
			throw new Error("wallet does not exist");
		},
		createWallet: () => ({ Mnemonic: ["new", "words"] }),
		status: () => ({ Ready: true }),
	});

	try {
		// The refusal must land before createWallet: once the daemon has
		// created a wallet, the stale file and the new database disagree
		// about which wallet the backup belongs to.
		await assert.rejects(() => new WalletService().startAndUnlock(), /seed file already exists/);
		assert.ok(!stub.methods().includes("createWallet"), "must not have created a wallet over the stale seed");
	} finally {
		stub.restore();
		env.restore();
	}
});

test("a create that returns no seed words says the wallet must be deleted", async () => {
	const env = await walletDirEnv();

	const stub = embeddedStub({
		start: () => ({}),
		unlockWallet: () => {
			throw new Error("wallet does not exist");
		},
		// The daemon created the wallet but handed back nothing to back it
		// up with.
		createWallet: () => ({}),
		status: () => ({ Ready: true }),
	});

	try {
		await assert.rejects(
			() => new WalletService().startAndUnlock(),
			(err: Error) => {
				// The wallet exists in the daemon's database at this point,
				// so the error has to say the created wallet has no backup
				// and that deleting the wallet directory now, while it is
				// still empty, is the recovery.
				assert.match(err.message, /no seed backup/);
				assert.ok(err.message.includes(env.dir), "the error must name the wallet directory to delete");
				assert.match(err.message, /delete the wallet directory/);
				assert.match(err.message, /still empty/);
				return true;
			},
		);
		assert.ok(!existsSync(join(env.dir, "seed.txt")), "no seed file must be left behind");
	} finally {
		stub.restore();
		env.restore();
	}
});

// gatewayPayStub answers a prepare-send quoting 800 sat and a balance with the
// given body; any later call (the settle stream, the send) is unexpected.
function gatewayPayStub(balance: unknown) {
	return gatewayStub({
		"/v1/wallet/prepare-send": () => ({
			status: 200,
			body: { send_intent_id: "intent", payment_hash: "ab", expected_total_outflow_sat: "800" },
		}),
		"/v1/wallet/balance": () => ({ status: 200, body: balance }),
	});
}

async function payViaGateway(balance: unknown): Promise<{ error: unknown; calls: string[] }> {
	const stub = gatewayPayStub(balance);
	process.env.PI402_MAX_SAT_PER_REQUEST = "1000";
	const wallet = new WalletService();
	(wallet as any).gateway = "http://localhost:10041";
	try {
		await wallet.payInvoice("lnbc800n1fake", 800);
		return { error: undefined, calls: stub.calls };
	} catch (error) {
		return { error, calls: stub.calls };
	} finally {
		stub.restore();
		delete process.env.PI402_MAX_SAT_PER_REQUEST;
	}
}

test("payInvoice refuses an unaffordable payment before dispatching it", async () => {
	for (const balance of [{ confirmed_sat: "0", credit_available_sat: "500" }, {}]) {
		const { error, calls } = await payViaGateway(balance);
		assert.match(String(error), /available balance is 0 sat, but this payment needs 800 sat/);
		assert.deepEqual(calls, ["/v1/wallet/prepare-send", "/v1/wallet/balance"]);
	}
});

test("payInvoice dispatches an affordable payment", async () => {
	// Reaching the settle stream, which this stub does not serve, shows the
	// check let the payment through.
	const { error } = await payViaGateway({ confirmed_sat: "800" });
	assert.match(String(error), /unexpected call to \/v1\/wallet\/subscribe/);
});

test("payInvoice checks the balance on the WASM bridge too", async () => {
	const verbs: string[] = [];
	const wallet = new WalletService();
	(wallet as any).call = async (verb: string) => {
		verbs.push(verb);
		if (verb === "prepareSend") {
			return { SendIntentID: "intent", PaymentHash: "ab", ExpectedTotalOutflowSat: 800 };
		}
		if (verb === "balance") {
			return { ConfirmedSat: 100, PendingInSat: 50_000 };
		}
		throw new Error(`unexpected call to ${verb}`);
	};
	process.env.PI402_MAX_SAT_PER_REQUEST = "1000";
	try {
		await assert.rejects(() => wallet.payInvoice("lnbc800n1fake", 800), /50,000 sat is still arriving/);
		assert.deepEqual(verbs, ["prepareSend", "balance"]);
	} finally {
		delete process.env.PI402_MAX_SAT_PER_REQUEST;
	}
});

test("assertCanAfford refuses a shortfall with an error Pi does not retry", () => {
	assert.doesNotThrow(() => assertCanAfford({ confirmedSat: 8_000, arrivingSat: 0 }, 8_000));

	for (const arrivingSat of [0, 50_000]) {
		let thrown: unknown;
		try {
			assertCanAfford({ confirmedSat: 0, arrivingSat }, 8_000);
		} catch (error) {
			thrown = error;
		}
		assert.ok(thrown instanceof Error);
		assert.match(thrown.message, /available balance is 0 sat, but this payment needs 8,000 sat/);
		assert.equal(isRetryableAssistantError({ stopReason: "error", errorMessage: thrown.message } as any), false);
	}
});

test("fundsFrom reads confirmed and arriving sats in either casing, not credit", () => {
	assert.deepEqual(fundsFrom({ confirmed_sat: "49745", pending_in_sat: "50000", credit_available_sat: "5" }), {
		confirmedSat: 49_745,
		arrivingSat: 50_000,
	});
	assert.deepEqual(fundsFrom({ ConfirmedSat: 100, CreditAvailableSat: 20 }), { confirmedSat: 100, arrivingSat: 0 });
	assert.deepEqual(fundsFrom({ confirmed_sat: "-5" }), { confirmedSat: 0, arrivingSat: 0 });
});

test("status reads the gateway's live status response", async () => {
	// A live signet waved response.
	const stub = gatewayStub({
		"/v1/wallet/status": () => ({
			status: 200,
			body: {
				ready: true,
				unlocked: true,
				network: "signet",
				balance: {
					confirmed_sat: "49745",
					pending_in_sat: "50000",
					pending_out_sat: "0",
					credit_available_sat: "0",
					credit_reserved_sat: "0",
				},
				pending_count: 0,
			},
		}),
	});

	process.env.PI402_WALLETD_GATEWAY = "http://localhost:10041";
	try {
		const wallet = new WalletService();
		// Skip the bootstrap.
		(wallet as any).gateway = process.env.PI402_WALLETD_GATEWAY;
		assert.deepEqual(await wallet.status(), {
			ready: true,
			network: "signet",
			spendableSat: 49_745,
			arrivingSat: 50_000,
			outgoingSat: 0,
			creditSat: 0,
		});
		assert.deepEqual(stub.calls, ["/v1/wallet/status"]);
	} finally {
		stub.restore();
		delete process.env.PI402_WALLETD_GATEWAY;
	}
});

test("parseWalletStatus reads the WASM bridge's PascalCase response", () => {
	const status = parseWalletStatus({
		Ready: false,
		Network: "regtest",
		Balance: { ConfirmedSat: 1_000, PendingInSat: 0, PendingOutSat: 300, CreditAvailableSat: 5 },
	});
	assert.deepEqual(status, {
		ready: false,
		network: "regtest",
		spendableSat: 1_000,
		arrivingSat: 0,
		outgoingSat: 300,
		creditSat: 5,
	});
});

test("parseWalletStatus defaults missing fields and shows garbage amounts as zero", () => {
	assert.deepEqual(parseWalletStatus({}), {
		ready: true,
		network: "",
		spendableSat: 0,
		arrivingSat: 0,
		outgoingSat: 0,
		creditSat: 0,
	});
	assert.equal(parseWalletStatus({ balance: { confirmed_sat: "nope" } }).spendableSat, 0);
	assert.equal(parseWalletStatus({ balance: { confirmed_sat: "-5" } }).spendableSat, 0);
});

test("startAndUnlock leaves an already-unlocked wallet alone", async () => {
	// Unlocking an unlocked wallet is an error, so a usable wallet must be
	// left untouched.
	const stub = gatewayStub({ "/v1/wallet/status": () => ({ status: 200, body: { unlocked: true } }) });

	process.env.PI402_WALLETD_GATEWAY = "http://localhost:10041";
	try {
		await new WalletService().startAndUnlock();
		assert.deepEqual(stub.calls, ["/v1/wallet/status"]);
	} finally {
		stub.restore();
		delete process.env.PI402_WALLETD_GATEWAY;
	}
});

test("startAndUnlock writes the generated seed beside the wallet", async () => {
	const env = await walletDirEnv();
	const words = ["abandon", "ability", "able", "about", "above", "absent", "absorb", "abstract"];

	const stub = embeddedStub({
		start: () => ({}),
		unlockWallet: () => {
			throw new Error("wallet does not exist");
		},
		createWallet: (req) => {
			// Generating must not carry restore fields: a fresh wallet has no
			// history for the daemon to go and scan for.
			assert.equal(req.Mnemonic, undefined);
			assert.equal(req.RecoverState, undefined);
			assert.equal(req.RecoveryWindow, undefined);
			return { Mnemonic: words };
		},
		status: () => ({ Ready: true }),
	});

	try {
		await new WalletService().startAndUnlock();

		const seedPath = join(env.dir, "seed.txt");
		assert.equal(await readFile(seedPath, "utf8"), `${words.join(" ")}\n`);
		assert.equal((await stat(seedPath)).mode & 0o777, 0o600, "the seed file must be owner-only");
	} finally {
		stub.restore();
		env.restore();
	}
});

test("startAndUnlock restores a supplied mnemonic and writes no seed file", async () => {
	const env = await walletDirEnv();
	process.env.PI402_WALLET_MNEMONIC = "  alpha   beta\tgamma\ndelta ";

	const stub = embeddedStub({
		start: () => ({}),
		unlockWallet: () => {
			throw new Error("wallet does not exist");
		},
		createWallet: (req) => {
			// The words arrive split on any whitespace, and a restore asks
			// the daemon to scan for the wallet's history, since the local
			// database knows nothing about it.
			assert.deepEqual(req.Mnemonic, ["alpha", "beta", "gamma", "delta"]);
			assert.equal(req.RecoverState, true);
			assert.equal(req.RecoveryWindow, 100);
			return {};
		},
		status: () => ({ Ready: true }),
	});

	try {
		await new WalletService().startAndUnlock();

		// The restored seed is already in the operator's hands; a second
		// copy on disk would add an exposure and no safety.
		assert.ok(!existsSync(join(env.dir, "seed.txt")), "a restore must not write a seed file");
	} finally {
		stub.restore();
		env.restore();
		delete process.env.PI402_WALLET_MNEMONIC;
	}
});

// SECRET_VARS are the two variables the wallet takes out of the environment.
const SECRET_VARS = ["PI402_WALLET_PASSWORD", "PI402_WALLET_MNEMONIC"] as const;

// secretEnv sets the wallet password and restore mnemonic the way an operator
// would, and clears them afterwards whatever the test left behind.
function secretEnv(password: string, mnemonic?: string): { restore: () => void } {
	process.env.PI402_WALLET_PASSWORD = password;
	if (mnemonic !== undefined) {
		process.env.PI402_WALLET_MNEMONIC = mnemonic;
	}
	return {
		restore: () => {
			for (const name of SECRET_VARS) {
				delete process.env[name];
			}
		},
	};
}

// childSees reports which of the two variables a process started now inherits.
function childSees(): string[] {
	const script = `process.stdout.write(JSON.stringify(${JSON.stringify(SECRET_VARS)}.filter((n) => n in process.env)))`;
	return JSON.parse(execFileSync(process.execPath, ["-e", script], { encoding: "utf8" }));
}

const b64 = (text: string) => Buffer.from(text).toString("base64");

test("startAndUnlock takes the password and mnemonic out of the environment", async () => {
	const env = await walletDirEnv();
	const secrets = secretEnv("a password of my own", "alpha beta gamma delta");

	// A child started before the bootstrap inherits both, which is what the
	// later assertion is measured against.
	assert.deepEqual(childSees(), [...SECRET_VARS]);

	const stub = embeddedStub({
		start: () => ({}),
		unlockWallet: () => {
			throw new Error("wallet does not exist");
		},
		createWallet: () => ({}),
		status: () => ({ Ready: true }),
	});

	try {
		await new WalletService().startAndUnlock();

		// Both values reached the wallet.
		const create = stub.calls.find((call) => call.method === "createWallet");
		assert.equal(create?.req.WalletPassword, b64("a password of my own"));
		assert.deepEqual(create?.req.Mnemonic, ["alpha", "beta", "gamma", "delta"]);

		for (const name of SECRET_VARS) {
			assert.equal(process.env[name], undefined, `${name} must be gone from the environment`);
		}
		assert.deepEqual(childSees(), [], "a process started after the bootstrap must not inherit either");
	} finally {
		stub.restore();
		env.restore();
		secrets.restore();
	}
});

test("a failed bootstrap clears the environment, and a retry uses the values it held", async () => {
	const env = await walletDirEnv();
	const secrets = secretEnv("a password of my own", "alpha beta gamma delta");

	let creates = 0;
	const stub = embeddedStub({
		start: () => ({}),
		unlockWallet: () => {
			throw new Error("wallet does not exist");
		},
		createWallet: () => {
			creates++;
			if (creates === 1) {
				throw new Error("daemon fault");
			}
			return {};
		},
		status: () => ({ Ready: true }),
	});

	try {
		const wallet = new WalletService();
		await assert.rejects(() => wallet.startAndUnlock(), /daemon fault/);

		for (const name of SECRET_VARS) {
			assert.equal(process.env[name], undefined, `${name} must not linger after a failed bootstrap`);
		}
		assert.deepEqual(childSees(), []);

		// The retry has no environment to read. It must still send the
		// operator's password and restore the operator's seed, not fall
		// back to the dev default and a freshly generated wallet.
		await wallet.startAndUnlock();

		const retry = stub.calls.filter((call) => call.method === "createWallet")[1];
		assert.equal(retry.req.WalletPassword, b64("a password of my own"));
		assert.deepEqual(retry.req.Mnemonic, ["alpha", "beta", "gamma", "delta"]);
		assert.ok(!existsSync(join(env.dir, "seed.txt")), "a restore must not write a seed file");
	} finally {
		stub.restore();
		env.restore();
		secrets.restore();
	}
});

test("a second unlock after a stop uses the held password, on mainnet too", async () => {
	const env = await walletDirEnv();
	const secrets = secretEnv("a password of my own");
	process.env.PI402_NETWORK = "mainnet";

	const stub = embeddedStub({
		start: () => ({}),
		unlockWallet: () => ({}),
		status: () => ({ Ready: true }),
		stop: () => ({}),
	});

	try {
		const wallet = new WalletService();
		await wallet.startAndUnlock();
		assert.equal(process.env.PI402_WALLET_PASSWORD, undefined);

		// Mainnet refuses the dev default, so a second unlock that went
		// back to the now empty environment would be refused here.
		await wallet.stop();
		await wallet.startAndUnlock();

		const unlocks = stub.calls.filter((call) => call.method === "unlockWallet");
		assert.deepEqual(
			unlocks.map((call) => call.req.WalletPassword),
			[b64("a password of my own"), b64("a password of my own")],
		);
	} finally {
		stub.restore();
		env.restore();
		secrets.restore();
		delete process.env.PI402_NETWORK;
	}
});

test("the sidecar unlock takes the password out of the environment and keeps it for a retry", async () => {
	const secrets = secretEnv("a password of my own");
	process.env.PI402_WALLETD_GATEWAY = "http://localhost:10041";

	// The gateway is a separate daemon reached over HTTP, so the password
	// travels in the request body and never through a child's environment.
	const sent: string[] = [];
	const original = globalThis.fetch;
	globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
		const path = new URL(String(url)).pathname;
		if (path === "/v1/wallet/status") {
			return Response.json({ unlocked: false });
		}
		assert.equal(path, "/v1/wallet/unlock");
		sent.push(JSON.parse(String(init?.body)).wallet_password);
		if (sent.length === 1) {
			return Response.json({ code: 13, message: "internal error" }, { status: 500 });
		}
		return Response.json({});
	}) as typeof fetch;

	try {
		const wallet = new WalletService();
		await assert.rejects(() => wallet.startAndUnlock(), /internal error/);
		assert.equal(process.env.PI402_WALLET_PASSWORD, undefined, "must not linger after a failed unlock");
		assert.deepEqual(childSees(), []);

		await wallet.startAndUnlock();
		assert.deepEqual(sent, [b64("a password of my own"), b64("a password of my own")]);
	} finally {
		globalThis.fetch = original;
		secrets.restore();
		delete process.env.PI402_WALLETD_GATEWAY;
	}
});

test("a password set again before a retry replaces the one held", async () => {
	const secrets = secretEnv("the first password");
	process.env.PI402_WALLETD_GATEWAY = "http://localhost:10041";

	const sent: string[] = [];
	const original = globalThis.fetch;
	globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
		const path = new URL(String(url)).pathname;
		if (path === "/v1/wallet/status") {
			return Response.json({ unlocked: false });
		}
		sent.push(JSON.parse(String(init?.body)).wallet_password);
		if (sent.length === 1) {
			return Response.json({ code: 13, message: "internal error" }, { status: 500 });
		}
		return Response.json({});
	}) as typeof fetch;

	try {
		const wallet = new WalletService();
		await assert.rejects(() => wallet.startAndUnlock(), /internal error/);

		process.env.PI402_WALLET_PASSWORD = "the second password";
		await wallet.startAndUnlock();

		assert.deepEqual(sent, [b64("the first password"), b64("the second password")]);
		assert.equal(process.env.PI402_WALLET_PASSWORD, undefined);
	} finally {
		globalThis.fetch = original;
		secrets.restore();
		delete process.env.PI402_WALLETD_GATEWAY;
	}
});

test("a sidecar that is already unlocked needs no password, on mainnet too", async () => {
	// A second process on the same sidecar, such as a Pi started from the
	// first, does not inherit the password. It must still come up when the
	// daemon is unlocked, and still refuse the default when it is not.
	process.env.PI402_NETWORK = "mainnet";
	process.env.PI402_WALLETD_GATEWAY = "http://localhost:10041";

	let unlocked = true;
	const paths: string[] = [];
	const original = globalThis.fetch;
	globalThis.fetch = (async (url: string | URL | Request) => {
		paths.push(new URL(String(url)).pathname);
		return Response.json({ unlocked });
	}) as typeof fetch;

	try {
		await new WalletService().startAndUnlock();
		assert.deepEqual(paths, ["/v1/wallet/status"]);

		unlocked = false;
		await assert.rejects(() => new WalletService().startAndUnlock(), /default password/);
		assert.deepEqual(paths, ["/v1/wallet/status", "/v1/wallet/status"], "nothing is sent with the default");
	} finally {
		globalThis.fetch = original;
		delete process.env.PI402_NETWORK;
		delete process.env.PI402_WALLETD_GATEWAY;
	}
});

test("the embedded wallet refuses the default password on mainnet before the runtime loads", async () => {
	const env = await walletDirEnv();
	process.env.PI402_NETWORK = "mainnet";
	const stub = embeddedStub({});

	try {
		await assert.rejects(() => new WalletService().startAndUnlock(), /default password/);
		assert.deepEqual(stub.calls, []);
	} finally {
		stub.restore();
		env.restore();
		delete process.env.PI402_NETWORK;
	}
});

// startWithFeeCap boots the embedded wallet against a stub and returns the
// config the start call was given, or the error the bootstrap threw and the
// calls made before it.
async function startWithFeeCap(value: string | undefined): Promise<{ config?: any; error?: unknown; calls: string[] }> {
	const env = await walletDirEnv();
	const saved = process.env.PI402_MAX_OPERATOR_FEE_SAT;
	if (value === undefined) {
		delete process.env.PI402_MAX_OPERATOR_FEE_SAT;
	} else {
		process.env.PI402_MAX_OPERATOR_FEE_SAT = value;
	}

	let config: any;
	const stub = embeddedStub({
		start: (req) => {
			config = req;
			return {};
		},
		unlockWallet: () => ({}),
		status: () => ({ Ready: true }),
	});

	try {
		await new WalletService().startAndUnlock();
		return { config, calls: stub.methods() };
	} catch (error) {
		return { error, calls: stub.methods() };
	} finally {
		stub.restore();
		env.restore();
		if (saved === undefined) {
			delete process.env.PI402_MAX_OPERATOR_FEE_SAT;
		} else {
			process.env.PI402_MAX_OPERATOR_FEE_SAT = saved;
		}
	}
}

test("the embedded wallet starts with a 2,000 sat operator fee cap by default", async () => {
	// Left out, the daemon would fall back to its own cap of 1,000,000 sat.
	const { config, error } = await startWithFeeCap(undefined);
	assert.equal(error, undefined);
	assert.equal(config.max_operator_fee_sat, 2_000);
});

test("PI402_MAX_OPERATOR_FEE_SAT sets the operator fee cap", async () => {
	const { config, error } = await startWithFeeCap("750");
	assert.equal(error, undefined);
	assert.equal(config.max_operator_fee_sat, 750);
});

test("a bad PI402_MAX_OPERATOR_FEE_SAT stops the wallet before it starts", async () => {
	for (const value of ["abc", "0", "-5", "1.5", "1,000"]) {
		const { error, calls } = await startWithFeeCap(value);
		assert.ok(error instanceof Error, `${JSON.stringify(value)} must be refused`);
		assert.match(error.message, /PI402_MAX_OPERATOR_FEE_SAT must be a positive whole number of sats/);
		assert.deepEqual(calls, [], `${JSON.stringify(value)} must not reach the daemon`);
	}
});

test("a bad PI402_MAX_OPERATOR_FEE_SAT is refused before the runtime loads", async () => {
	// No stub and an empty WASM directory: loading the runtime first would
	// fail on the missing bundle instead of naming the bad value.
	const env = await walletDirEnv();
	const wasmDir = await mkdtemp(join(tmpdir(), "pi402-nowasm-"));
	const saved = {
		wasmDir: process.env.PI402_WASM_DIR,
		feeCap: process.env.PI402_MAX_OPERATOR_FEE_SAT,
	};
	process.env.PI402_WASM_DIR = wasmDir;
	process.env.PI402_MAX_OPERATOR_FEE_SAT = "abc";

	try {
		await assert.rejects(
			() => new WalletService().startAndUnlock(),
			/PI402_MAX_OPERATOR_FEE_SAT must be a positive whole number of sats/,
		);
	} finally {
		env.restore();
		for (const [name, value] of [
			["PI402_WASM_DIR", saved.wasmDir],
			["PI402_MAX_OPERATOR_FEE_SAT", saved.feeCap],
		] as const) {
			if (value === undefined) {
				delete process.env[name];
			} else {
				process.env[name] = value;
			}
		}
	}
});

test("writeSeedFile never overwrites an existing seed file", async () => {
	const env = await walletDirEnv();

	try {
		writeSeedFile(["first", "words"]);
		// The exclusive flag is what protects the words of a wallet that may
		// still hold money from a later create clobbering them.
		assert.throws(() => writeSeedFile(["second", "words"]), /EEXIST/);
		assert.equal(await readFile(join(env.dir, "seed.txt"), "utf8"), "first words\n");
	} finally {
		env.restore();
	}
});

test("writeSeedFile refuses a create that returned no seed words", async () => {
	const env = await walletDirEnv();

	try {
		for (const bad of [undefined, null, [], "not an array"]) {
			assert.throws(() => writeSeedFile(bad), /returned no seed words/);
		}
		assert.ok(!existsSync(join(env.dir, "seed.txt")));
	} finally {
		env.restore();
	}
});

test("assertSeedIsSafeToGenerate gates a plaintext mainnet seed", () => {
	const savedNetwork = process.env.PI402_NETWORK;
	const savedAllow = process.env.PI402_ALLOW_PLAINTEXT_SEED;

	try {
		// On a test network the seed file is plain recoverability, so the
		// gate stays out of the way.
		process.env.PI402_NETWORK = "regtest";
		delete process.env.PI402_ALLOW_PLAINTEXT_SEED;
		assertSeedIsSafeToGenerate();

		// On mainnet the same file is a key to real money in the clear, so
		// generating one is refused until the operator opts in explicitly.
		process.env.PI402_NETWORK = "mainnet";
		assert.throws(() => assertSeedIsSafeToGenerate(), /refusing to generate a mainnet wallet seed/);

		process.env.PI402_ALLOW_PLAINTEXT_SEED = "1";
		assertSeedIsSafeToGenerate();
	} finally {
		if (savedNetwork === undefined) {
			delete process.env.PI402_NETWORK;
		} else {
			process.env.PI402_NETWORK = savedNetwork;
		}
		if (savedAllow === undefined) {
			delete process.env.PI402_ALLOW_PLAINTEXT_SEED;
		} else {
			process.env.PI402_ALLOW_PLAINTEXT_SEED = savedAllow;
		}
	}
});

// setGlobalProcess swaps globalThis.process the same way withFetchEnabled
// does, so the tests can stand in a "real" process whose argv0 they control
// no matter how the test runner itself was invoked.
function setGlobalProcess(value: unknown): void {
	Object.defineProperty(globalThis, "process", {
		value,
		writable: true,
		configurable: true,
		enumerable: false,
	});
}

test("withFetchEnabled shadows argv0 for the run and restores on a throw", () => {
	const actual = globalThis.process;
	const fakeReal = Object.create(actual, { argv0: { value: "node", enumerable: true } });
	setGlobalProcess(fakeReal);

	let observed: NodeJS.Process | undefined;
	try {
		assert.throws(
			() =>
				withFetchEnabled(() => {
					observed = globalThis.process;
					throw new Error("boom");
				}),
			/boom/,
		);

		// The shim was in place during the run: argv0 no longer names node,
		// while everything else still resolves through the prototype to the
		// real process, environment included.
		assert.notEqual(observed, fakeReal);
		assert.equal(observed?.argv0, "pi402-embedded-wallet");
		assert.equal(observed?.pid, actual.pid);
		assert.deepEqual(observed?.env, actual.env);

		// A throw inside the run must still put the real object back.
		assert.equal(globalThis.process, fakeReal, "the real process must be restored after a throw");
	} finally {
		setGlobalProcess(actual);
	}
});

test("withFetchEnabled leaves a non-node host alone", () => {
	const actual = globalThis.process;
	const fakeReal = Object.create(actual, { argv0: { value: "bun", enumerable: true } });
	setGlobalProcess(fakeReal);

	try {
		let observed: NodeJS.Process | undefined;
		withFetchEnabled(() => {
			observed = globalThis.process;
		});

		// Go only disables fetch when argv0 names node, so any other host
		// needs no shim, and the run must see the untouched object.
		assert.equal(observed, fakeReal);
	} finally {
		setGlobalProcess(actual);
	}
});

test("awaitWalletReady gives up once its deadline passes", async () => {
	const wallet = new WalletService();
	// The daemon answers, but never becomes ready.
	(wallet as any).call = async () => ({ Ready: false });

	// Jump the clock 61 seconds per reading, so the first poll is already
	// past the 60 second deadline and the test never sleeps for real.
	const realNow = Date.now;
	let clock = 0;
	Date.now = () => {
		clock += 61_000;
		return clock;
	};

	try {
		await assert.rejects(() => (wallet as any).awaitWalletReady(), /did not become ready/);
	} finally {
		Date.now = realNow;
	}
});

test("readPreimageWasm surfaces a failed send instead of waiting out the clock", async () => {
	const wallet = new WalletService();

	// An entry for another payment first, so the hash filter is exercised,
	// then the failure for ours.
	const entries: unknown[] = [
		{ Progress: { PaymentHash: "feed" }, Status: "confirmed" },
		{ Progress: { PaymentHash: "abcd" }, Status: "failed", FailureReason: "no route" },
	];
	const handle = {
		next: async () => entries.shift() ?? null,
		close: () => {},
	};

	await assert.rejects(() => (wallet as any).readPreimageWasm(handle, "abcd"), /send failed: no route/);
});

test("readPreimageWasm times out when the settle never arrives", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });

	// A stream that never delivers: next() stays pending until close(),
	// which is exactly what the timeout handler calls.
	let releaseNext: ((entry: null) => void) | undefined;
	const handle = {
		next: () =>
			new Promise<null>((resolve) => {
				releaseNext = resolve;
			}),
		close: () => releaseNext?.(null),
	};

	const wallet = new WalletService();
	const pending = assert.rejects(
		() => (wallet as any).readPreimageWasm(handle, "abcd"),
		/timed out waiting for preimage of abcd/,
	);

	t.mock.timers.tick(120_000);
	await pending;
});

// The ESM trap: a bundle inside a "type": "module" package loads its CommonJS
// files as ES modules unless it carries a package.json of its own.
test("assertWasmDirIsCommonJs refuses a bundle under a type:module package", async () => {
	const pkg = await mkdtemp(join(tmpdir(), "pi402-wasm-esm-"));
	const wasmDir = join(pkg, "wasm");
	await mkdir(wasmDir);
	await writeFile(join(pkg, "package.json"), JSON.stringify({ type: "module" }));

	assert.throws(() => assertWasmDirIsCommonJs(wasmDir), /would load as ES modules.*stage-wasm\.sh/s);
});

test("assertWasmDirIsCommonJs accepts a bundle with its own commonjs package.json", async () => {
	const pkg = await mkdtemp(join(tmpdir(), "pi402-wasm-cjs-"));
	const wasmDir = join(pkg, "wasm");
	await mkdir(wasmDir);
	await writeFile(join(pkg, "package.json"), JSON.stringify({ type: "module" }));
	await writeFile(join(wasmDir, "package.json"), JSON.stringify({ type: "commonjs" }));

	assertWasmDirIsCommonJs(wasmDir);
});

test("assertWasmDirIsCommonJs names a scoping package.json it cannot parse", async () => {
	const pkg = await mkdtemp(join(tmpdir(), "pi402-wasm-bad-"));
	const wasmDir = join(pkg, "wasm");
	await mkdir(wasmDir);
	await writeFile(join(wasmDir, "package.json"), "{not json");

	assert.throws(() => assertWasmDirIsCommonJs(wasmDir), /unable to parse .*wasm\/package\.json/);
});

// A small payment is only allowed onto the credit rail when the caller sets
// explicit caps, so prepareSend must carry both, bounded by the per-request
// ceiling. Without them the wallet refuses anything under ~1,000 sat.
test("payInvoice asks for credit caps equal to the per-request ceiling", async () => {
	const saved = process.env.PI402_MAX_SAT_PER_REQUEST;
	process.env.PI402_MAX_SAT_PER_REQUEST = "2500";

	try {
		const wallet = new WalletService();
		const seen: Record<string, any>[] = [];
		(wallet as any).call = async (method: string, args: Record<string, any>) => {
			assert.equal(method, "prepareSend");
			seen.push(args);
			// Over the ceiling, so payInvoice stops after the quote.
			return { SendIntentID: "i", PaymentHash: "h", AmountSat: 3000, FeeSat: 1 };
		};

		await assert.rejects(() => wallet.payInvoice("lnbc1invoice", 20), /over the 2,500 sat per-payment limit/);
		assert.equal(seen.length, 1);
		assert.equal(seen[0].Invoice, "lnbc1invoice");
		assert.equal(seen[0].MaxCreditSat, 2500);
		assert.equal(seen[0].MaxCreditTopupSat, 2500);
	} finally {
		if (saved === undefined) {
			delete process.env.PI402_MAX_SAT_PER_REQUEST;
		} else {
			process.env.PI402_MAX_SAT_PER_REQUEST = saved;
		}
	}
});

// withEnv runs fn with one environment variable set, then restores it.
async function withEnv(name: string, value: string, fn: () => Promise<void>): Promise<void> {
	const saved = process.env[name];
	process.env[name] = value;
	try {
		await fn();
	} finally {
		if (saved === undefined) {
			delete process.env[name];
		} else {
			process.env[name] = saved;
		}
	}
}

// A /send is held to its own ceiling, not the per-request one, and the refusal
// names it so the person can tell which limit to raise.
test("sendInvoice refuses a quote over the per-send cap before asking to confirm", async () => {
	await withEnv("PI402_MAX_SAT_PER_SEND", "500", async () => {
		const wallet = new WalletService();
		const calls: string[] = [];
		(wallet as any).call = async (method: string) => {
			calls.push(method);
			return { SendIntentID: "i", PaymentHash: "h", AmountSat: 600, FeeSat: 2 };
		};

		let asked = false;
		await assert.rejects(
			() =>
				wallet.sendInvoice("lnbc1invoice", async () => {
					asked = true;
					return true;
				}),
			/over the 500 sat per-payment limit \(PI402_MAX_SAT_PER_SEND\)/,
		);
		assert.equal(asked, false);
		assert.deepEqual(calls, ["prepareSend"]);
	});
});

// Declining the confirmation must leave the wallet untouched: the quote is
// only a quote, and nothing is dispatched or subscribed to.
test("sendInvoice stops at a declined confirmation without dispatching", async () => {
	const wallet = new WalletService();
	const calls: string[] = [];
	(wallet as any).call = async (method: string) => {
		calls.push(method);
		if (method === "balance") {
			return { ConfirmedSat: 10_000 };
		}
		return { SendIntentID: "i", PaymentHash: "h", AmountSat: 300, FeeSat: 2 };
	};

	let quotedOutflow = 0;
	await assert.rejects(
		() =>
			wallet.sendInvoice("lnbc1invoice", async (outflowSat) => {
				quotedOutflow = outflowSat;
				return false;
			}),
		SendDeclinedError,
	);
	assert.equal(quotedOutflow, 302);
	assert.deepEqual(calls, ["prepareSend", "balance"]);
});

// /send goes through the same quote step as an L402 payment, so it gets the
// same refusal when the confirmed balance cannot cover the quoted outflow, and
// the person is never asked to confirm a payment that could not go out.
test("sendInvoice refuses an unaffordable payment before asking to confirm", async () => {
	const wallet = new WalletService();
	const calls: string[] = [];
	(wallet as any).call = async (method: string) => {
		calls.push(method);
		if (method === "balance") {
			return { ConfirmedSat: 100 };
		}
		return { SendIntentID: "i", PaymentHash: "h", AmountSat: 300, FeeSat: 2 };
	};

	let asked = false;
	await assert.rejects(
		() =>
			wallet.sendInvoice("lnbc1invoice", async () => {
				asked = true;
				return true;
			}),
		/available balance is 100 sat, but this payment needs 302 sat/,
	);
	assert.equal(asked, false);
	assert.deepEqual(calls, ["prepareSend", "balance"]);
});

// installFakeBridge swaps globalThis.sqliteBridge for one that counts its
// shutdown calls, and returns the counter plus a restore function.
function installFakeBridge(shutdown: () => Promise<unknown>) {
	const g = globalThis as any;
	const saved = g.sqliteBridge;
	const state = { shutdowns: 0 };
	g.sqliteBridge = {
		shutdown: async () => {
			state.shutdowns++;
			return shutdown();
		},
	};

	return {
		state,
		restore: () => {
			g.sqliteBridge = saved;
		},
	};
}

test("stop halts the runtime and the sqlite worker exactly once, however often it is called", async () => {
	const wallet = new WalletService();
	const methods: string[] = [];
	(wallet as any).call = async (method: string) => {
		methods.push(method);
	};
	const bridge = installFakeBridge(async () => ({ ok: true }));

	try {
		await wallet.stop();
		await wallet.stop();
		assert.deepEqual(methods, ["stop"]);
		assert.equal(bridge.state.shutdowns, 1);
		// A stopped wallet is no longer ready for use.
		assert.equal((wallet as any).ready, false);
	} finally {
		bridge.restore();
	}
});

test("stop is a no-op when the wallet never started", async () => {
	const wallet = new WalletService();
	const bridge = installFakeBridge(async () => ({ ok: true }));

	try {
		await wallet.stop();
		assert.equal(bridge.state.shutdowns, 0);
	} finally {
		bridge.restore();
	}
});

test("stop swallows a runtime error and still terminates the sqlite worker", async () => {
	const wallet = new WalletService();
	(wallet as any).call = async () => {
		throw new Error("stop blew up");
	};
	const bridge = installFakeBridge(async () => ({ ok: true }));

	const realError = console.error;
	console.error = () => {};
	try {
		await wallet.stop();
		assert.equal(bridge.state.shutdowns, 1);
	} finally {
		console.error = realError;
		bridge.restore();
	}
});

test("stop gives up on a wedged runtime instead of hanging the exit", async () => {
	const wallet = new WalletService();
	(wallet as any).call = () => new Promise(() => {});
	const bridge = installFakeBridge(async () => ({ ok: true }));

	const realError = console.error;
	console.error = () => {};
	try {
		await wallet.stop(20);
		assert.equal(bridge.state.shutdowns, 1);
	} finally {
		console.error = realError;
		bridge.restore();
	}
});

// wasmPayStub answers prepareSend with the given quotes in turn, a balance, a
// settle stream that yields the preimage at once, and sendPrepared. It records
// every call with its arguments.
function wasmPayStub(quotes: Record<string, unknown>[], balance: Record<string, unknown> = { ConfirmedSat: 10_000 }) {
	const calls: { method: string; args: Record<string, any> }[] = [];
	let quote = 0;
	const call = async (method: string, args: Record<string, any> = {}) => {
		calls.push({ method, args });
		switch (method) {
			case "prepareSend":
				return quotes[quote++];
			case "balance":
				return balance;
			case "subscribe":
				return {
					next: async () => ({ Status: "succeeded", Progress: { PaymentHash: "h", Preimage: "cc".repeat(32) } }),
					close: () => {},
				};
			case "sendPrepared":
				return {};
			default:
				throw new Error(`unexpected call to ${method}`);
		}
	};
	return { call, calls };
}

// A swap server that predates the quote RPC leaves the fee unknown until the
// send starts. The send is prepared again with max_fee_sat set to Wavelength's
// default fee cap, cut to what the invoice leaves under the ceiling, and the
// limits use that bound (lightninglabs/pi-402#49, item 2).
test("payInvoice bounds an unquoted fee by the daemon's default cap", async () => {
	await withEnv("PI402_MAX_SAT_PER_REQUEST", "1000", async () => {
		const unquoted = { PaymentHash: "h", AmountSat: 900, ExpectedTotalOutflowSat: 900, TotalOutflowKnown: false };
		const stub = wasmPayStub([
			{ ...unquoted, SendIntentID: "first" },
			{ ...unquoted, SendIntentID: "bounded" },
		]);
		const wallet = new WalletService();
		(wallet as any).call = stub.call;

		const checked: number[] = [];
		const result = await wallet.payInvoice("lnbc9u1fake", 900, (outflowSat) => {
			checked.push(outflowSat);
		});

		const prepares = stub.calls.filter((c) => c.method === "prepareSend");
		assert.equal(prepares.length, 2);
		assert.equal(prepares[0].args.MaxFeeSat, undefined);
		assert.equal(prepares[1].args.MaxFeeSat, 10);
		assert.deepEqual(
			stub.calls.filter((c) => c.method === "sendPrepared").map((c) => c.args.SendIntentID),
			["bounded"],
		);
		assert.deepEqual(checked, [910]);
		assert.equal(result.amountPaidSat, 910);
	});
});

// Setting max_fee_sat replaces the daemon's 1% (at least 10 sat) cap, so the
// bound is that cap, or the room under the ceiling when that is smaller.
test("payInvoice sets max_fee_sat to the smaller of the daemon's cap and the room", async () => {
	const cases = [
		{ ceiling: "1000", invoice: 10, maxFee: 10 },
		{ ceiling: "1000", invoice: 995, maxFee: 5 },
		{ ceiling: "100000", invoice: 50_000, maxFee: 500 },
		{ ceiling: "100000", invoice: 1_099, maxFee: 10 },
	];
	for (const { ceiling, invoice, maxFee } of cases) {
		await withEnv("PI402_MAX_SAT_PER_REQUEST", ceiling, async () => {
			const unquoted = { PaymentHash: "h", AmountSat: invoice, TotalOutflowKnown: false };
			const stub = wasmPayStub(
				[
					{ ...unquoted, SendIntentID: "first" },
					{ ...unquoted, SendIntentID: "bounded" },
				],
				{ ConfirmedSat: 100_000 },
			);
			const wallet = new WalletService();
			(wallet as any).call = stub.call;

			const result = await wallet.payInvoice("lnbcfake", invoice);
			const prepares = stub.calls.filter((c) => c.method === "prepareSend");
			assert.equal(prepares[1].args.MaxFeeSat, maxFee, `invoice ${invoice}`);
			assert.equal(result.amountPaidSat, invoice + maxFee, `invoice ${invoice}`);
		});
	}
});

// /send has a 25,000 sat ceiling, so the room under it must not become the fee
// cap of a small invoice.
test("sendInvoice bounds an unquoted fee by the daemon's default cap", async () => {
	await withEnv("PI402_MAX_SAT_PER_SEND", "25000", async () => {
		const unquoted = { PaymentHash: "h", AmountSat: 1000, TotalOutflowKnown: false };
		const stub = wasmPayStub([
			{ ...unquoted, SendIntentID: "first" },
			{ ...unquoted, SendIntentID: "bounded" },
		]);
		const wallet = new WalletService();
		(wallet as any).call = stub.call;

		const confirmed: number[] = [];
		const result = await wallet.sendInvoice("lnbc10u1fake", async (outflowSat) => {
			confirmed.push(outflowSat);
			return true;
		});
		const prepares = stub.calls.filter((c) => c.method === "prepareSend");
		assert.equal(prepares[1].args.MaxFeeSat, 10);
		assert.deepEqual(confirmed, [1010]);
		assert.equal(result.amountPaidSat, 1010);
	});
});

test("payInvoice refuses an unquoted fee when the invoice leaves no room under the ceiling", async () => {
	await withEnv("PI402_MAX_SAT_PER_REQUEST", "1000", async () => {
		const stub = wasmPayStub([
			{
				SendIntentID: "i",
				PaymentHash: "h",
				AmountSat: 1000,
				ExpectedTotalOutflowSat: 1000,
				TotalOutflowKnown: false,
			},
		]);
		const wallet = new WalletService();
		(wallet as any).call = stub.call;

		await assert.rejects(() => wallet.payInvoice("lnbc10u1fake", 1000), /did not quote its fee/);
		assert.deepEqual(
			stub.calls.map((c) => c.method),
			["prepareSend"],
		);
	});
});

test("payInvoice sends max_fee_sat to the gateway when the fee is unquoted", async () => {
	const bodies: Record<string, any>[] = [];
	const original = globalThis.fetch;
	globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
		const path = new URL(String(url)).pathname;
		if (path === "/v1/wallet/prepare-send") {
			const body = JSON.parse(String(init?.body));
			bodies.push(body);
			const known = body.max_fee_sat !== undefined;
			return new Response(
				JSON.stringify({
					send_intent_id: known ? "bounded" : "first",
					payment_hash: "h",
					amount_sat: "800",
					expected_total_outflow_sat: known ? "805" : "800",
					total_outflow_known: known,
				}),
				{ status: 200 },
			);
		}
		if (path === "/v1/wallet/balance") {
			return new Response(JSON.stringify({ confirmed_sat: "0" }), { status: 200 });
		}
		throw new Error(`unexpected call to ${path}`);
	}) as typeof fetch;

	try {
		await withEnv("PI402_MAX_SAT_PER_REQUEST", "1000", async () => {
			const wallet = new WalletService();
			(wallet as any).gateway = "http://localhost:10041";
			// The bounded quote comes back complete at 805 sat; the empty
			// wallet then stops the payment before dispatch.
			await assert.rejects(() => wallet.payInvoice("lnbc8u1fake", 800), /this payment needs 805 sat/);
		});
	} finally {
		globalThis.fetch = original;
	}
	assert.equal(bodies.length, 2);
	assert.equal(bodies[0].max_fee_sat, undefined);
	assert.equal(bodies[1].max_fee_sat, 10);
});

test("payInvoice on the gateway stops when the outflow check refuses the quoted total", async () => {
	const paths: string[] = [];
	const original = globalThis.fetch;
	globalThis.fetch = (async (url: string | URL | Request) => {
		const path = new URL(String(url)).pathname;
		paths.push(path);
		if (path === "/v1/wallet/prepare-send") {
			return new Response(
				JSON.stringify({
					send_intent_id: "i",
					payment_hash: "h",
					amount_sat: "100",
					expected_total_outflow_sat: "110",
					total_outflow_known: true,
				}),
				{ status: 200 },
			);
		}
		throw new Error(`unexpected call to ${path}`);
	}) as typeof fetch;

	try {
		await withEnv("PI402_MAX_SAT_PER_REQUEST", "1000", async () => {
			const wallet = new WalletService();
			(wallet as any).gateway = "http://localhost:10041";
			await assert.rejects(
				() =>
					wallet.payInvoice("lnbc1u1fake", 100, (outflowSat) => {
						throw new Error(`daily cap refused ${outflowSat}`);
					}),
				/daily cap refused 110/,
			);
		});
	} finally {
		globalThis.fetch = original;
	}
	assert.deepEqual(paths, ["/v1/wallet/prepare-send"]);
});

// The bounded quote is checked like the first: a total above the ceiling, or
// an invoice amount that changed between the two quotes, stops the payment.
test("payInvoice checks the bounded quote before dispatch", async () => {
	const cases = [
		{
			name: "total above the ceiling",
			bounded: { AmountSat: 900, ExpectedTotalOutflowSat: 1001, TotalOutflowKnown: true },
			error: /per-payment limit/,
		},
		{
			name: "invoice amount changed",
			bounded: { AmountSat: 901, TotalOutflowKnown: false },
			error: /quoted 901 sat for an invoice it first quoted at 900 sat/,
		},
	];
	for (const { name, bounded, error } of cases) {
		await withEnv("PI402_MAX_SAT_PER_REQUEST", "1000", async () => {
			const stub = wasmPayStub([
				{ SendIntentID: "first", PaymentHash: "h", AmountSat: 900, TotalOutflowKnown: false },
				{ SendIntentID: "bounded", PaymentHash: "h", ...bounded },
			]);
			const wallet = new WalletService();
			(wallet as any).call = stub.call;

			await assert.rejects(() => wallet.payInvoice("lnbc9u1fake", 900), error, name);
			assert.ok(!stub.calls.some((c) => c.method === "sendPrepared"), name);
		});
	}
});

// When credit already held by the swap server covers the invoice, the quote
// states a total of zero and nothing leaves the wallet. That zero is a real
// total, so the payment goes ahead with an empty wallet and records 0 sat
// paid (lightninglabs/pi-402#49, item 5).
test("payInvoice takes a known zero total at its word", async () => {
	await withEnv("PI402_MAX_SAT_PER_REQUEST", "1000", async () => {
		const stub = wasmPayStub(
			[{ SendIntentID: "i", PaymentHash: "h", AmountSat: 100, ExpectedTotalOutflowSat: 0, TotalOutflowKnown: true }],
			{ ConfirmedSat: 0 },
		);
		const wallet = new WalletService();
		(wallet as any).call = stub.call;

		const result = await wallet.payInvoice("lnbc1u1fake", 100);
		assert.equal(result.amountPaidSat, 0);
		assert.ok(stub.calls.some((c) => c.method === "sendPrepared"));
	});
});

test("payInvoice still refuses a zero total the backend did not state", async () => {
	await withEnv("PI402_MAX_SAT_PER_REQUEST", "1000", async () => {
		const stub = wasmPayStub([{ SendIntentID: "i", PaymentHash: "h" }]);
		const wallet = new WalletService();
		(wallet as any).call = stub.call;

		await assert.rejects(() => wallet.payInvoice("lnbc1u1fake", 100), /unusable quote/);
	});
});

// The daily cap sees the quoted total before anything is dispatched, and a
// refusal there stops the payment (lightninglabs/pi-402#49, item 3).
test("payInvoice stops when the outflow check refuses the quoted total", async () => {
	await withEnv("PI402_MAX_SAT_PER_REQUEST", "1000", async () => {
		const stub = wasmPayStub([
			{ SendIntentID: "i", PaymentHash: "h", AmountSat: 100, ExpectedTotalOutflowSat: 110, TotalOutflowKnown: true },
		]);
		const wallet = new WalletService();
		(wallet as any).call = stub.call;

		await assert.rejects(
			() =>
				wallet.payInvoice("lnbc1u1fake", 100, (outflowSat) => {
					throw new Error(`daily cap refused ${outflowSat}`);
				}),
			/daily cap refused 110/,
		);
		assert.deepEqual(
			stub.calls.map((c) => c.method),
			["prepareSend"],
		);
	});
});
