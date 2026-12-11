import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { isRetryableAssistantError } from "@earendil-works/pi-ai";
import {
	assertCanAfford,
	assertSeedIsSafeToGenerate,
	assertWasmDirIsCommonJs,
	fundsFrom,
	gatewayAccessFromEnv,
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

// useGateway points a wallet at a gateway as an accepted bootstrap would,
// without running one.
function useGateway(wallet: WalletService, url: string): void {
	(wallet as any).gateway = url;
	(wallet as any).gatewayAccess = {};
}

// gatewayStub stands in for the sidecar's HTTP/JSON gateway, recording the
// paths called so a bootstrap can be checked by the route it took, and the
// macaroon header each call sent.
function gatewayStub(routes: Record<string, () => { status: number; body: unknown }>) {
	const calls: string[] = [];
	const macaroons: Array<string | null> = [];
	const bodies: Record<string, any> = {};
	const original = globalThis.fetch;

	globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
		const path = new URL(typeof url === "string" ? url : url instanceof URL ? url.href : url.url).pathname;
		calls.push(path);
		macaroons.push(new Headers(init?.headers).get("macaroon"));
		bodies[path] = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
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
		macaroons,
		bodies,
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

// noWalletYet answers unlock the way waved does before any wallet exists.
const noWalletYet = () => ({
	status: 400,
	body: {
		code: 9,
		message: "unlock wallet: rpc error: code = FailedPrecondition desc = wallet is not locked (state=none)",
	},
});

// daemonOn answers get-info as a waved on the given network.
const daemonOn = (network: string) => () => ({
	status: 200,
	body: { version: "0.0.0-test", network, wallet_state: "WALLET_STATE_NONE" },
});

const SEED_WORDS = ["abandon", "ability", "able", "about", "above", "absent", "absorb", "abstract"];

test("startAndUnlock creates the wallet when the status probe reports none exists", async () => {
	// The first run of a fresh sidecar fails the status probe outright rather
	// than answering "not created". Treating that as fatal aborts the whole
	// session before the create path is ever reached, which is exactly the
	// state create exists to resolve.
	const env = await walletDirEnv();
	const stub = gatewayStub({
		"/v1/wallet/status": notReady,
		"/v1/wallet/unlock": noWalletYet,
		"/v1/daemon/get-info": daemonOn("regtest"),
		"/v1/wallet/create": () => ({ status: 200, body: { mnemonic: SEED_WORDS, identity_pubkey: "02aa" } }),
	});

	process.env.PI402_WALLETD_GATEWAY = "http://localhost:10041";
	try {
		await new WalletService().startAndUnlock();
		assert.deepEqual(stub.calls, [
			"/v1/wallet/status",
			"/v1/wallet/unlock",
			"/v1/daemon/get-info",
			"/v1/wallet/create",
		]);
	} finally {
		stub.restore();
		env.restore();
		delete process.env.PI402_WALLETD_GATEWAY;
	}
});

test("a sidecar create writes the generated seed beside the wallet", async () => {
	const env = await walletDirEnv();
	const stub = gatewayStub({
		"/v1/wallet/status": notReady,
		"/v1/wallet/unlock": noWalletYet,
		"/v1/daemon/get-info": daemonOn("regtest"),
		"/v1/wallet/create": () => ({ status: 200, body: { mnemonic: SEED_WORDS, identity_pubkey: "02aa" } }),
	});

	process.env.PI402_WALLETD_GATEWAY = "http://localhost:10041";
	try {
		await new WalletService().startAndUnlock();

		// Generating sends no restore fields.
		assert.deepEqual(Object.keys(stub.bodies["/v1/wallet/create"]), ["wallet_password"]);

		const seedPath = join(env.dir, "seed.txt");
		assert.equal(await readFile(seedPath, "utf8"), `${SEED_WORDS.join(" ")}\n`);
		assert.equal((await stat(seedPath)).mode & 0o777, 0o600, "the seed file must be owner-only");
	} finally {
		stub.restore();
		env.restore();
		delete process.env.PI402_WALLETD_GATEWAY;
	}
});

test("a sidecar create restores a supplied mnemonic and writes no seed file", async () => {
	const env = await walletDirEnv();
	const stub = gatewayStub({
		"/v1/wallet/status": notReady,
		"/v1/wallet/unlock": noWalletYet,
		"/v1/daemon/get-info": daemonOn("regtest"),
		// waved echoes a restored mnemonic back.
		"/v1/wallet/create": () => ({ status: 200, body: { mnemonic: ["alpha", "beta"], recovery_ran: true } }),
	});

	process.env.PI402_WALLETD_GATEWAY = "http://localhost:10041";
	try {
		await withEnv("PI402_WALLET_MNEMONIC", " alpha\tbeta ", async () => {
			await new WalletService().startAndUnlock();
		});

		const req = stub.bodies["/v1/wallet/create"];
		assert.deepEqual(req.mnemonic, ["alpha", "beta"]);
		assert.equal(req.recover_state, true);
		assert.equal(req.recovery_window, 100);
		assert.ok(!existsSync(join(env.dir, "seed.txt")), "a restore must not write a seed file");
	} finally {
		stub.restore();
		env.restore();
		delete process.env.PI402_WALLETD_GATEWAY;
	}
});

test("a sidecar create runs the seed guards before creating anything", async () => {
	const env = await walletDirEnv();
	const stub = gatewayStub({
		"/v1/wallet/status": notReady,
		"/v1/wallet/unlock": noWalletYet,
		"/v1/daemon/get-info": daemonOn("regtest"),
		"/v1/wallet/create": () => ({ status: 200, body: { mnemonic: SEED_WORDS } }),
	});

	process.env.PI402_WALLETD_GATEWAY = "http://localhost:10041";
	try {
		await writeFile(join(env.dir, "seed.txt"), "old words from an earlier wallet\n", { mode: 0o600 });
		await assert.rejects(() => new WalletService().startAndUnlock(), /seed file already exists/);

		assert.ok(!stub.calls.includes("/v1/wallet/create"), "must not have created a wallet");
	} finally {
		stub.restore();
		env.restore();
		delete process.env.PI402_WALLETD_GATEWAY;
	}
});

test("a sidecar create follows the daemon's network, not a PI402_NETWORK left unset", async () => {
	const env = await walletDirEnv();
	const stub = gatewayStub({
		"/v1/wallet/status": notReady,
		"/v1/wallet/unlock": noWalletYet,
		"/v1/daemon/get-info": daemonOn("mainnet"),
		"/v1/wallet/create": () => ({ status: 200, body: { mnemonic: SEED_WORDS } }),
	});
	const savedNetwork = process.env.PI402_NETWORK;
	delete process.env.PI402_NETWORK;

	process.env.PI402_WALLETD_GATEWAY = "http://localhost:10041";
	try {
		// The default password passes the first check, which only knows the
		// regtest default, and is refused once the daemon says mainnet.
		await assert.rejects(() => new WalletService().startAndUnlock(), /default password/);

		await withEnv("PI402_WALLET_PASSWORD", "test-only-not-a-real-password", async () => {
			await assert.rejects(() => new WalletService().startAndUnlock(), /refusing to generate a mainnet wallet seed/);
		});
		assert.ok(!stub.calls.includes("/v1/wallet/create"), "must not have created a wallet");
		assert.ok(!existsSync(join(env.dir, "seed.txt")), "no plaintext seed without the opt-in");

		// With the opt-in, the mainnet seed is generated and written.
		await withEnv("PI402_WALLET_PASSWORD", "test-only-not-a-real-password", () =>
			withEnv("PI402_ALLOW_PLAINTEXT_SEED", "1", () => new WalletService().startAndUnlock()),
		);
		assert.equal(await readFile(join(env.dir, "seed.txt"), "utf8"), `${SEED_WORDS.join(" ")}\n`);
	} finally {
		stub.restore();
		env.restore();
		delete process.env.PI402_WALLETD_GATEWAY;
		if (savedNetwork !== undefined) {
			process.env.PI402_NETWORK = savedNetwork;
		}
	}
});

test("a sidecar create refuses a network it cannot read or that disagrees with PI402_NETWORK", async () => {
	const env = await walletDirEnv();
	let info: () => { status: number; body: unknown } = daemonOn("signet");
	const stub = gatewayStub({
		"/v1/wallet/status": notReady,
		"/v1/wallet/unlock": noWalletYet,
		"/v1/daemon/get-info": () => info(),
		"/v1/wallet/create": () => ({ status: 200, body: { mnemonic: SEED_WORDS } }),
	});

	process.env.PI402_WALLETD_GATEWAY = "http://localhost:10041";
	try {
		await withEnv("PI402_NETWORK", "regtest", async () => {
			await assert.rejects(
				() => new WalletService().startAndUnlock(),
				/PI402_NETWORK is regtest but the waved behind http:\/\/localhost:10041 runs on signet/,
			);
		});

		info = () => ({ status: 200, body: { version: "0.0.0-test" } });
		await assert.rejects(() => new WalletService().startAndUnlock(), /did not report its network/);

		info = () => ({ status: 500, body: { code: 7, message: "permission denied" } });
		await assert.rejects(() => new WalletService().startAndUnlock(), /permission denied/);

		assert.ok(!stub.calls.includes("/v1/wallet/create"), "must not have created a wallet");
	} finally {
		stub.restore();
		env.restore();
		delete process.env.PI402_WALLETD_GATEWAY;
	}
});

test("a sidecar create that returns no seed words names the gateway's wallet to delete", async () => {
	const env = await walletDirEnv();
	const stub = gatewayStub({
		"/v1/wallet/status": notReady,
		"/v1/wallet/unlock": noWalletYet,
		"/v1/daemon/get-info": daemonOn("regtest"),
		"/v1/wallet/create": () => ({ status: 200, body: { mnemonic: [], identity_pubkey: "02aa" } }),
	});

	process.env.PI402_WALLETD_GATEWAY = "http://localhost:10041";
	try {
		await assert.rejects(
			() => new WalletService().startAndUnlock(),
			(err: Error) => {
				assert.match(err.message, /no seed backup/);
				assert.match(err.message, /delete the wallet of the waved behind http:\/\/localhost:10041/);
				return true;
			},
		);
		assert.ok(!existsSync(join(env.dir, "seed.txt")), "no seed file must be left behind");
	} finally {
		stub.restore();
		env.restore();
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

test("gatewayAccessFromEnv allows plain http only to this machine", async () => {
	for (const gateway of [
		"http://localhost:10031",
		"http://127.0.0.1:10031",
		"http://[::1]:10031",
		"https://wallet.example",
	]) {
		assert.deepEqual(gatewayAccessFromEnv(gateway), {}, gateway);
	}
	for (const gateway of ["http://192.0.2.10:10031", "http://wallet.example:10031", "http://localhost.example:10031"]) {
		assert.throws(() => gatewayAccessFromEnv(gateway), /refusing plain http/, gateway);
	}
	assert.throws(() => gatewayAccessFromEnv("localhost:10031"), /must be an http:\/\/ or https:\/\/ URL/);

	// A certificate can only be checked on a TLS connection, so naming one
	// for a plaintext gateway is a mistake to stop on, not to ignore.
	await withEnv("PI402_WALLETD_TLS_CERT", GATEWAY_CERT, async () => {
		assert.throws(() => gatewayAccessFromEnv("http://localhost:10031"), /PI402_WALLETD_TLS_CERT is set/);
	});
});

test("startAndUnlock refuses plain http to a gateway on another host before calling it", async () => {
	const stub = gatewayStub({ "/v1/wallet/status": () => ({ status: 200, body: { unlocked: true } }) });

	process.env.PI402_WALLETD_GATEWAY = "http://192.0.2.10:10031";
	try {
		await assert.rejects(() => new WalletService().startAndUnlock(), /refusing plain http/);
		assert.deepEqual(stub.calls, []);
	} finally {
		stub.restore();
		delete process.env.PI402_WALLETD_GATEWAY;
	}
});

test("a refused gateway is never called later, with or without its settings", async () => {
	const stub = gatewayStub({
		"/v1/wallet/status": () => ({ status: 500, body: { code: 13, message: "internal error" } }),
		"/v1/wallet/deposit": () => ({ status: 200, body: { onchain_address: "bcrt1qfake" } }),
	});
	const dir = await mkdtemp(join(tmpdir(), "pi402-macaroon-"));
	const wallet = new WalletService();

	try {
		// A gateway on another host is refused, and later calls do not go
		// there either.
		process.env.PI402_WALLETD_GATEWAY = "http://192.0.2.10:10031";
		await assert.rejects(() => wallet.startAndUnlock(), /refusing plain http/);
		await assert.rejects(() => wallet.status(), /not started/);
		await assert.rejects(() => wallet.depositAddress(), /not started/);
		assert.deepEqual(stub.calls, []);

		// A gateway accepted on one attempt is dropped when a later attempt
		// refuses its settings, so it is not called without the macaroon.
		process.env.PI402_WALLETD_GATEWAY = "http://localhost:10041";
		await assert.rejects(() => wallet.startAndUnlock(), /internal error/);
		await withEnv("PI402_WALLETD_MACAROON_PATH", join(dir, "missing.macaroon"), async () => {
			await assert.rejects(() => wallet.startAndUnlock(), /cannot read PI402_WALLETD_MACAROON_PATH/);
		});
		await assert.rejects(() => wallet.depositAddress(), /not started/);
		assert.deepEqual(stub.calls, ["/v1/wallet/status"]);

		// The gateway calls themselves refuse while no settings are accepted.
		const unchecked = new WalletService();
		(unchecked as any).gateway = "http://localhost:10041";
		await assert.rejects(() => unchecked.depositAddress(), /has not been accepted/);
		assert.deepEqual(stub.calls, ["/v1/wallet/status"]);
	} finally {
		stub.restore();
		delete process.env.PI402_WALLETD_GATEWAY;
	}
});

test("startAndUnlock refuses a macaroon path it cannot read before calling the gateway", async () => {
	const stub = gatewayStub({ "/v1/wallet/status": () => ({ status: 200, body: { unlocked: true } }) });
	const dir = await mkdtemp(join(tmpdir(), "pi402-macaroon-"));

	process.env.PI402_WALLETD_GATEWAY = "http://localhost:10041";
	try {
		await withEnv("PI402_WALLETD_MACAROON_PATH", join(dir, "missing.macaroon"), async () => {
			await assert.rejects(() => new WalletService().startAndUnlock(), /cannot read PI402_WALLETD_MACAROON_PATH/);
		});
		await writeFile(join(dir, "empty.macaroon"), "");
		await withEnv("PI402_WALLETD_MACAROON_PATH", join(dir, "empty.macaroon"), async () => {
			await assert.rejects(() => new WalletService().startAndUnlock(), /PI402_WALLETD_MACAROON_PATH .* is empty/);
		});
		assert.deepEqual(stub.calls, []);
	} finally {
		stub.restore();
		delete process.env.PI402_WALLETD_GATEWAY;
	}
});

test("the sidecar sends the configured macaroon, hex encoded, on every gateway call", async () => {
	const stub = gatewayStub({
		"/v1/wallet/status": () => ({ status: 200, body: { unlocked: false } }),
		"/v1/wallet/unlock": () => ({ status: 200, body: {} }),
		"/v1/wallet/subscribe": () => ({ status: 200, body: {} }),
	});
	const dir = await mkdtemp(join(tmpdir(), "pi402-macaroon-"));
	const macaroonPath = join(dir, "admin.macaroon");
	await writeFile(macaroonPath, Buffer.from([0x02, 0x01, 0xab, 0xff]));

	process.env.PI402_WALLETD_GATEWAY = "http://localhost:10041";
	try {
		await withEnv("PI402_WALLETD_MACAROON_PATH", macaroonPath, async () => {
			const wallet = new WalletService();
			await wallet.startAndUnlock();
			const stream = await (wallet as any).openWalletStreamRest();
			stream.close();
		});
		assert.deepEqual(stub.calls, ["/v1/wallet/status", "/v1/wallet/unlock", "/v1/wallet/subscribe"]);
		assert.deepEqual(stub.macaroons, ["0201abff", "0201abff", "0201abff"]);
	} finally {
		stub.restore();
		delete process.env.PI402_WALLETD_GATEWAY;
	}
});

// GATEWAY_CERT and GATEWAY_KEY are a self-signed pair for localhost and
// 127.0.0.1, made for these tests only.
const GATEWAY_CERT = join(import.meta.dirname, "fixtures", "gateway-tls.crt");
const GATEWAY_KEY = join(import.meta.dirname, "fixtures", "gateway-tls.key");

// tlsGateway serves the given routes over https with the test certificate,
// recording each path and the macaroon header it was called with.
async function tlsGateway(
	routes: Record<string, (res: ServerResponse) => void>,
	cert: string | string[] = GATEWAY_CERT,
	key = GATEWAY_KEY,
) {
	const seen: Array<{ path: string; macaroon: string | undefined }> = [];
	// A list of certificates is served as a chain, leaf first.
	const chain = Buffer.concat(await Promise.all([cert].flat().map((path) => readFile(path))));
	const server = createHttpsServer({ cert: chain, key: await readFile(key) }, (req, res) => {
		const path = req.url ?? "";
		const macaroon = req.headers.macaroon;
		seen.push({ path, macaroon: Array.isArray(macaroon) ? macaroon.join(",") : macaroon });
		req.resume();
		req.on("end", () => {
			const route = routes[path];
			if (!route) {
				res.writeHead(404).end();
				return;
			}
			route(res);
		});
	});
	await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
	const { port } = server.address() as AddressInfo;
	return {
		url: `https://127.0.0.1:${port}`,
		seen,
		close: () =>
			new Promise<void>((resolveClose) => {
				server.closeAllConnections();
				server.close(() => resolveClose());
			}),
	};
}

test("the sidecar trusts the configured certificate on an https gateway", async () => {
	const gateway = await tlsGateway({
		"/v1/wallet/status": (res) => {
			res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ unlocked: true }));
		},
		"/v1/wallet/subscribe": (res) => {
			// A live stream: one entry, then the connection stays open.
			res.writeHead(200, { "Content-Type": "application/json" });
			res.write(`${JSON.stringify({ result: { id: "e1" } })}\n`);
		},
	});
	const dir = await mkdtemp(join(tmpdir(), "pi402-macaroon-"));
	const macaroonPath = join(dir, "admin.macaroon");
	await writeFile(macaroonPath, Buffer.from([0xca, 0xfe]));

	process.env.PI402_WALLETD_GATEWAY = gateway.url;
	try {
		// The certificate is self-signed, so the system roots refuse it.
		await assert.rejects(() => new WalletService().startAndUnlock());

		await withEnv("PI402_WALLETD_TLS_CERT", GATEWAY_CERT, async () => {
			await withEnv("PI402_WALLETD_MACAROON_PATH", macaroonPath, async () => {
				const wallet = new WalletService();
				await wallet.startAndUnlock();

				// The stream arrives as it is written, and closing it ends
				// the request rather than waiting for the server.
				const stream = await (wallet as any).openWalletStreamRest();
				const { value } = await stream.reader.read();
				assert.match(new TextDecoder().decode(value), /"e1"/);
				stream.close();
			});
		});

		assert.deepEqual(gateway.seen.slice(-2), [
			{ path: "/v1/wallet/status", macaroon: "cafe" },
			{ path: "/v1/wallet/subscribe", macaroon: "cafe" },
		]);
	} finally {
		delete process.env.PI402_WALLETD_GATEWAY;
		await gateway.close();
	}
});

// OTHER_CERT and OTHER_KEY are a second self-signed pair for the same names,
// standing in for a gateway that is not the one pinned.
const OTHER_CERT = join(import.meta.dirname, "fixtures", "other-tls.crt");
const OTHER_KEY = join(import.meta.dirname, "fixtures", "other-tls.key");

// pinnedEnv sets a gateway pinned to the test certificate with a macaroon,
// runs fn, and clears the settings again.
async function pinnedEnv(url: string, fn: () => Promise<void>, trust = GATEWAY_CERT): Promise<void> {
	const dir = await mkdtemp(join(tmpdir(), "pi402-macaroon-"));
	const macaroonPath = join(dir, "admin.macaroon");
	await writeFile(macaroonPath, Buffer.from([0xca, 0xfe]));
	await withEnv("PI402_WALLETD_GATEWAY", url, () =>
		withEnv("PI402_WALLETD_TLS_CERT", trust, () => withEnv("PI402_WALLETD_MACAROON_PATH", macaroonPath, fn)),
	);
}

const statusUnlocked = (res: ServerResponse) => {
	res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ unlocked: true }));
};

test("a pinned gateway with another certificate is refused and gets no macaroon", async () => {
	const gateway = await tlsGateway({ "/v1/wallet/status": statusUnlocked }, OTHER_CERT, OTHER_KEY);
	try {
		await pinnedEnv(gateway.url, async () => {
			await assert.rejects(() => new WalletService().startAndUnlock(), /self-signed|certificate/);
		});
		assert.deepEqual(gateway.seen, []);
	} finally {
		await gateway.close();
	}
});

// The chain fixtures are a test-only root CA, an intermediate CA it signed,
// and a leaf for localhost and 127.0.0.1 the intermediate signed. Only the
// leaf's key is kept.
const CHAIN_ROOT = join(import.meta.dirname, "fixtures", "chain-root.crt");
const CHAIN_INTERMEDIATE = join(import.meta.dirname, "fixtures", "chain-intermediate.crt");
const CHAIN_LEAF = join(import.meta.dirname, "fixtures", "chain-leaf.crt");
const CHAIN_LEAF_KEY = join(import.meta.dirname, "fixtures", "chain-leaf.key");

test("a pinned certificate may be the gateway's own or a CA above it", async () => {
	const gateway = await tlsGateway(
		{ "/v1/wallet/status": statusUnlocked },
		[CHAIN_LEAF, CHAIN_INTERMEDIATE],
		CHAIN_LEAF_KEY,
	);
	try {
		// The leaf and the intermediate are not self-signed, and are still
		// trusted when they are the configured certificate.
		for (const trust of [CHAIN_INTERMEDIATE, CHAIN_LEAF, CHAIN_ROOT]) {
			await pinnedEnv(gateway.url, () => new WalletService().startAndUnlock(), trust);
		}
		assert.equal(gateway.seen.length, 3);

		await pinnedEnv(
			gateway.url,
			async () => {
				await assert.rejects(() => new WalletService().startAndUnlock(), /certificate/);
			},
			OTHER_CERT,
		);

		// The host name is still checked: 0.0.0.0 reaches the same server
		// but is not one of the leaf's names.
		await pinnedEnv(
			`https://0.0.0.0:${new URL(gateway.url).port}`,
			async () => {
				await assert.rejects(() => new WalletService().startAndUnlock(), /altnames/);
			},
			CHAIN_INTERMEDIATE,
		);
		assert.equal(gateway.seen.length, 3);
	} finally {
		await gateway.close();
	}
});

test("closing a pinned stream rejects a pending read", async () => {
	const gateway = await tlsGateway({
		"/v1/wallet/status": statusUnlocked,
		"/v1/wallet/subscribe": (res) => {
			// Headers only: the stream is open and nothing has arrived yet.
			res.writeHead(200, { "Content-Type": "application/json" });
			res.flushHeaders();
		},
	});
	try {
		await pinnedEnv(gateway.url, async () => {
			const wallet = new WalletService();
			await wallet.startAndUnlock();
			const stream = await (wallet as any).openWalletStreamRest();
			const pending = stream.reader.read();
			stream.close();
			const outcome = await Promise.race([
				pending.then(
					() => "resolved",
					() => "rejected",
				),
				new Promise((resolveWait) => setTimeout(() => resolveWait("still waiting"), 2_000)),
			]);
			assert.equal(outcome, "rejected");
		});
	} finally {
		await gateway.close();
	}
});

test("a pinned gateway that answers with an impossible status is an error, not a crash", async () => {
	const gateway = await tlsGateway({ "/v1/wallet/status": (res) => res.writeHead(600).end("{}") });
	try {
		await pinnedEnv(gateway.url, async () => {
			await assert.rejects(() => new WalletService().startAndUnlock(), /answered with status 600/);
		});
	} finally {
		await gateway.close();
	}
});

test("a pinned gateway that answers 205 is read as an empty reply, not a crash", async () => {
	// 205 is one of the statuses a fetch Response must hold with no body.
	const gateway = await tlsGateway({
		"/v1/wallet/status": (res) => res.writeHead(205).end(),
		"/v1/wallet/unlock": (res) => res.writeHead(205).end(),
	});
	try {
		await pinnedEnv(gateway.url, async () => {
			await new WalletService().startAndUnlock();
		});
		assert.deepEqual(
			gateway.seen.map((call) => call.path),
			["/v1/wallet/status", "/v1/wallet/unlock"],
		);
	} finally {
		await gateway.close();
	}
});

test("a pinned stream that goes silent ends with the timeout, not a bare abort", async () => {
	const gateway = await tlsGateway({
		"/v1/wallet/status": statusUnlocked,
		"/v1/wallet/subscribe": (res) => {
			res.writeHead(200, { "Content-Type": "application/json" });
			res.flushHeaders();
		},
	});
	try {
		await pinnedEnv(gateway.url, async () => {
			const wallet = new WalletService();
			(wallet as any).gatewayTimeoutMs = 100;
			await wallet.startAndUnlock();
			const stream = await (wallet as any).openWalletStreamRest();
			const outcome = await Promise.race([
				stream.reader.read().then(
					() => "resolved",
					(err: Error) => err.message,
				),
				new Promise((resolveWait) => setTimeout(() => resolveWait("still waiting"), 5_000)),
			]);
			stream.close();
			assert.match(String(outcome), /sent nothing for 0.1s/);
		});
	} finally {
		await gateway.close();
	}
});

test("a pinned gateway that stays silent is dropped after the timeout", async () => {
	// The status route never answers.
	const gateway = await tlsGateway({ "/v1/wallet/status": () => {} });
	try {
		await pinnedEnv(gateway.url, async () => {
			const wallet = new WalletService();
			(wallet as any).gatewayTimeoutMs = 100;
			const outcome = await Promise.race([
				wallet.startAndUnlock().then(
					() => "resolved",
					(err: Error) => err.message,
				),
				new Promise((resolveWait) => setTimeout(() => resolveWait("still waiting"), 5_000)),
			]);
			assert.match(String(outcome), /sent nothing for 0.1s/);
		});
	} finally {
		await gateway.close();
	}
});

// redirectingGateway answers every call with a 307 to a sink on this machine,
// and reports what the sink was sent.
async function redirectingGateway(tls: boolean) {
	const sinkSaw: string[] = [];
	const sink = createHttpServer((req, res) => {
		sinkSaw.push(`${req.url} macaroon=${req.headers.macaroon}`);
		req.resume();
		res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ unlocked: false }));
	});
	await new Promise<void>((resolveListen) => sink.listen(0, "127.0.0.1", resolveListen));
	const sinkUrl = `http://127.0.0.1:${(sink.address() as AddressInfo).port}`;

	const redirect = (req: IncomingMessage, res: ServerResponse) => {
		req.resume();
		res.writeHead(307, { Location: `${sinkUrl}${req.url}` }).end();
	};
	const gateway = tls
		? createHttpsServer({ cert: await readFile(GATEWAY_CERT), key: await readFile(GATEWAY_KEY) }, redirect)
		: createHttpServer(redirect);
	await new Promise<void>((resolveListen) => gateway.listen(0, "127.0.0.1", resolveListen));
	const port = (gateway.address() as AddressInfo).port;

	return {
		url: `${tls ? "https" : "http"}://127.0.0.1:${port}`,
		sinkSaw,
		close: async () => {
			for (const server of [sink, gateway]) {
				server.closeAllConnections();
				await new Promise((resolveClose) => server.close(resolveClose));
			}
		},
	};
}

test("the sidecar follows no redirect, on either transport", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pi402-macaroon-"));
	const macaroonPath = join(dir, "admin.macaroon");
	await writeFile(macaroonPath, Buffer.from([0xca, 0xfe]));

	const plain = await redirectingGateway(false);
	try {
		await withEnv("PI402_WALLETD_GATEWAY", plain.url, () =>
			withEnv("PI402_WALLETD_MACAROON_PATH", macaroonPath, async () => {
				await assert.rejects(() => new WalletService().startAndUnlock());
			}),
		);
		assert.deepEqual(plain.sinkSaw, []);
	} finally {
		await plain.close();
	}

	const pinned = await redirectingGateway(true);
	try {
		await pinnedEnv(pinned.url, async () => {
			await assert.rejects(() => new WalletService().startAndUnlock(), /\(307\)/);
		});
		assert.deepEqual(pinned.sinkSaw, []);
	} finally {
		await pinned.close();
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
	useGateway(wallet, "http://localhost:10041");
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
		useGateway(wallet, process.env.PI402_WALLETD_GATEWAY);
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
			useGateway(wallet, "http://localhost:10041");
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
			useGateway(wallet, "http://localhost:10041");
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

// lookupSend reads the wallet's send history to learn what became of a payment
// whose preimage wait gave up. The WASM bridge pages by cursor, newest first.
// PAID_HASH is the payment hash of PAID_PREIMAGE, so a history row holding
// both proves a settle.
const PAID_PREIMAGE = "11".repeat(32);
const PAID_HASH = createHash("sha256").update(Buffer.from(PAID_PREIMAGE, "hex")).digest("hex");

test("lookupSend classifies the wallet's send history by payment hash", async () => {
	const hash = PAID_HASH;
	const requests: Record<string, any>[] = [];
	const pages: Record<string, unknown> = {
		"": {
			Activity: {
				Entries: [{ Progress: { PaymentHash: "cd".repeat(32), Preimage: "ee".repeat(32) }, Status: "complete" }],
				HasMore: true,
				NextCursor: "p2",
			},
		},
		p2: {
			Activity: {
				Entries: [{ Progress: { PaymentHash: hash.toUpperCase(), Preimage: "11".repeat(32) }, Status: "complete" }],
				HasMore: false,
			},
		},
	};
	const wallet = new WalletService();
	(wallet as any).call = async (method: string, req: any) => {
		assert.equal(method, "list");
		requests.push(req);
		return pages[req.Cursor];
	};

	assert.deepEqual(await wallet.lookupSend(hash), { state: "settled", preimageHex: "11".repeat(32) });
	assert.deepEqual(requests[0], { View: "activity", Limit: 100, Cursor: "" });
	assert.equal(requests[1]?.Cursor, "p2");

	// The whole history was read and the payment is not in it.
	assert.deepEqual(await wallet.lookupSend("99".repeat(32)), { state: "absent" });
});

test("lookupSend reads a failed or unsettled send, and a history it cannot finish, as such", async () => {
	const hash = PAID_HASH;
	const answer = (entries: unknown[], hasMore = false) => {
		const wallet = new WalletService();
		(wallet as any).call = async () => ({ Activity: { Entries: entries, HasMore: hasMore, NextCursor: "next" } });
		return wallet;
	};

	assert.deepEqual(
		await answer([{ Progress: { PaymentHash: hash }, Status: "failed", FailureReason: "no route" }]).lookupSend(hash),
		{ state: "failed", reason: "no route" },
	);
	assert.deepEqual(await answer([{ Progress: { PaymentHash: hash }, Status: "pending" }]).lookupSend(hash), {
		state: "pending",
	});

	// Ten full pages without the payment: it may be further back, so it is
	// not reported absent.
	assert.deepEqual(await answer([], true).lookupSend(hash), { state: "pending" });

	// A page that says there is more but gives no cursor to read it: the
	// history was not read to the end.
	const noCursor = new WalletService();
	(noCursor as any).call = async () => ({ Activity: { Entries: [], HasMore: true, NextCursor: "" } });
	assert.deepEqual(await noCursor.lookupSend(hash), { state: "pending" });
});

test("lookupSend on the gateway asks for the send history and reads snake_case entries", async () => {
	const hash = PAID_HASH;
	const bodies: any[] = [];
	const original = globalThis.fetch;
	globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
		assert.equal(new URL(String(url)).pathname, "/v1/wallet/list");
		bodies.push(JSON.parse(String(init?.body)));
		return new Response(
			JSON.stringify({
				activity: {
					entries: [
						{ status: "ENTRY_STATUS_FAILED", failure_reason: "expired", progress: { payment_hash: hash } },
					],
					has_more: false,
				},
			}),
			{ status: 200 },
		);
	}) as typeof fetch;

	try {
		const wallet = new WalletService();
		useGateway(wallet, "http://localhost:10041");
		assert.deepEqual(await wallet.lookupSend(hash), { state: "failed", reason: "expired" });
	} finally {
		globalThis.fetch = original;
	}
	assert.deepEqual(bodies, [{ view: "LIST_VIEW_ACTIVITY", limit: 100, cursor: "" }]);
});

// A reply without an activity page is not an empty history: read as one, it
// would report the payment absent and clear a payment that may still settle.
test("lookupSend refuses a reply it cannot read rather than report the payment absent", async () => {
	for (const reply of [{}, null, { Activity: { Entries: "nope" } }]) {
		const wallet = new WalletService();
		(wallet as any).call = async () => reply;
		await assert.rejects(() => wallet.lookupSend("ab".repeat(32)), /activity page/, JSON.stringify(reply));
	}
});

// The wallet fills in an entry's progress when its backing subsystem reports
// one; the Lightning request that created the entry names the hash too.
test("lookupSend finds an entry by the payment hash of its request", async () => {
	const hash = PAID_HASH;
	const wasm = new WalletService();
	(wasm as any).call = async () => ({
		Activity: { Entries: [{ Status: "pending", Request: { Type: "lightning", PaymentHash: hash } }], HasMore: false },
	});
	assert.deepEqual(await wasm.lookupSend(hash), { state: "pending" });

	const original = globalThis.fetch;
	globalThis.fetch = (async () =>
		new Response(
			JSON.stringify({
				activity: {
					entries: [
						{
							status: "ENTRY_STATUS_FAILED",
							failure_reason: "x",
							request: { lightning_invoice: { payment_hash: hash } },
						},
					],
					has_more: false,
				},
			}),
			{ status: 200 },
		)) as typeof fetch;
	try {
		const gateway = new WalletService();
		useGateway(gateway, "http://localhost:10041");
		assert.deepEqual(await gateway.lookupSend(hash), { state: "failed", reason: "x" });
	} finally {
		globalThis.fetch = original;
	}
});

// A receive for the same hash has a preimage too; it is not the send.
test("lookupSend skips rows known not to be sends, and keeps rows with no kind yet", async () => {
	const hash = PAID_HASH;
	const preimage = "11".repeat(32);
	for (const kind of ["receive", "deposit", "exit"]) {
		const wallet = new WalletService();
		(wallet as any).call = async () => ({
			Activity: {
				Entries: [{ Kind: kind, Status: "complete", Progress: { PaymentHash: hash, Preimage: preimage } }],
				HasMore: false,
			},
		});
		assert.deepEqual(await wallet.lookupSend(hash), { state: "absent" }, kind);
	}

	const unclassified = new WalletService();
	(unclassified as any).call = async () => ({
		Activity: { Entries: [{ Status: "pending", Progress: { PaymentHash: hash } }], HasMore: false },
	});
	assert.deepEqual(await unclassified.lookupSend(hash), { state: "pending" });

	const original = globalThis.fetch;
	globalThis.fetch = (async () =>
		new Response(
			JSON.stringify({
				activity: {
					entries: [
						...["ENTRY_KIND_RECV", "ENTRY_KIND_DEPOSIT", "ENTRY_KIND_EXIT"].map((kind) => ({
							kind,
							status: "ENTRY_STATUS_COMPLETE",
							progress: { payment_hash: hash, preimage },
						})),
						{
							kind: "ENTRY_KIND_SEND",
							status: "ENTRY_STATUS_FAILED",
							failure_reason: "x",
							progress: { payment_hash: hash },
						},
					],
					has_more: false,
				},
			}),
			{ status: 200 },
		)) as typeof fetch;
	try {
		const gateway = new WalletService();
		useGateway(gateway, "http://localhost:10041");
		assert.deepEqual(await gateway.lookupSend(hash), { state: "failed", reason: "x" });
	} finally {
		globalThis.fetch = original;
	}
});

// The same invoice can be sent more than once, and a credit top-up row has
// the payment's hash too. Every row for the hash counts, not just the first.
test("lookupSend combines every row for the hash across the whole history", async () => {
	const hash = PAID_HASH;
	const pages = (...pages: unknown[][]) => {
		const wallet = new WalletService();
		(wallet as any).call = async (_method: string, req: any) => {
			const at = req.Cursor === "" ? 0 : Number(req.Cursor);
			const more = at + 1 < pages.length;
			return { Activity: { Entries: pages[at], HasMore: more, NextCursor: more ? String(at + 1) : "" } };
		};
		return wallet;
	};
	const failed = { Progress: { PaymentHash: hash }, Status: "failed", FailureReason: "no route" };
	const paying = { Progress: { PaymentHash: hash }, Status: "pending" };
	const paid = { Progress: { PaymentHash: hash, Preimage: PAID_PREIMAGE }, Status: "complete" };

	// A newer failed send does not speak for an older one still paying.
	assert.deepEqual(await pages([failed, paying]).lookupSend(hash), { state: "pending" });
	assert.deepEqual(await pages([failed], [paying]).lookupSend(hash), { state: "pending" });
	// A settle further back is found behind newer rows.
	assert.deepEqual(await pages([failed, paying], [paid]).lookupSend(hash), {
		state: "settled",
		preimageHex: PAID_PREIMAGE,
	});
	// Failed only when every row failed and the history was read to the end.
	assert.deepEqual(await pages([failed], [failed]).lookupSend(hash), { state: "failed", reason: "no route" });
	const unfinished = new WalletService();
	(unfinished as any).call = async () => ({ Activity: { Entries: [failed], HasMore: true, NextCursor: "" } });
	assert.deepEqual(await unfinished.lookupSend(hash), { state: "pending" });

	// A settle is returned before a later page that fails can hide it.
	const flaky = new WalletService();
	(flaky as any).call = async (_method: string, req: any) => {
		if (req.Cursor !== "") {
			throw new Error("page unavailable");
		}
		return { Activity: { Entries: [paid], HasMore: true, NextCursor: "1" } };
	};
	assert.deepEqual(await flaky.lookupSend(hash), { state: "settled", preimageHex: PAID_PREIMAGE });

	// A preimage that does not hash to the payment proves nothing.
	const wrong = { Progress: { PaymentHash: hash, Preimage: "22".repeat(32) }, Status: "complete" };
	assert.deepEqual(await pages([wrong]).lookupSend(hash), { state: "pending" });

	// A credit top-up row is not the payment.
	const topup = { Progress: { PaymentHash: hash, PhaseLabel: "credit_topup" }, Status: "pending" };
	assert.deepEqual(await pages([topup, failed]).lookupSend(hash), { state: "failed", reason: "no route" });

	const original = globalThis.fetch;
	globalThis.fetch = (async () =>
		new Response(
			JSON.stringify({
				activity: {
					entries: [
						{ status: "ENTRY_STATUS_PENDING", progress: { payment_hash: hash, phase_label: "credit_topup" } },
						{ status: "ENTRY_STATUS_FAILED", failure_reason: "x", progress: { payment_hash: hash } },
					],
					has_more: false,
				},
			}),
			{ status: 200 },
		)) as typeof fetch;
	try {
		const gateway = new WalletService();
		useGateway(gateway, "http://localhost:10041");
		assert.deepEqual(await gateway.lookupSend(hash), { state: "failed", reason: "x" });
	} finally {
		globalThis.fetch = original;
	}
});
