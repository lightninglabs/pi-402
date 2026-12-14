import assert from "node:assert/strict";
import { test } from "node:test";
import { formatWalletStatus, parseFundAmount, parseSendInvoice, registerWalletCommands } from "../src/commands.ts";
import { EXPIRY_NOTICE_HORIZON_BLOCKS, type ExpirySnapshot, summarizeExpiry } from "../src/expiry.ts";
import { Footer } from "../src/footer.ts";

test("parseFundAmount reads a plain sat amount", () => {
	assert.equal(parseFundAmount("50000"), 50_000);
	assert.equal(parseFundAmount("  50000  "), 50_000);
	assert.equal(parseFundAmount("1"), 1);
});

test("parseFundAmount tolerates grouped digits", () => {
	assert.equal(parseFundAmount("50_000"), 50_000);
	assert.equal(parseFundAmount("50,000"), 50_000);
	assert.equal(parseFundAmount("1_000_000"), 1_000_000);
});

test("parseFundAmount rejects anything that is not a positive whole sat count", () => {
	// A missing argument is the common case: /fund with no amount.
	assert.equal(parseFundAmount(""), null);
	assert.equal(parseFundAmount("   "), null);

	// Rejecting these matters because the value is handed to a wallet: a
	// negative or fractional amount is a request the daemon cannot honour, and
	// silently coercing it would fund the wrong number.
	assert.equal(parseFundAmount("-5000"), null);
	assert.equal(parseFundAmount("0"), null);
	assert.equal(parseFundAmount("1.5"), null);
	assert.equal(parseFundAmount("5000 sats"), null);
	assert.equal(parseFundAmount("lots"), null);

	// Exponent and hex forms coerce under Number() but are not what anyone
	// means by a sat amount, so the digit check must reject them first.
	assert.equal(parseFundAmount("1e6"), null);
	assert.equal(parseFundAmount("0x10"), null);

	// Beyond the safe-integer range the value can no longer round-trip, so it
	// must not reach the wallet.
	assert.equal(parseFundAmount("9".repeat(20)), null);
});

// A real signet-shaped invoice body: the checksum is not verified here, only the
// shape, so this is just a long enough bech32 string with the right prefix.
const SAMPLE_BODY =
	"pp5c52kh56u268nk2872alv5r2ecktkglj8sdwncgqndfxdhp3as5kqdpzwp5j6dpsxgs8wctvd3jhggrxw4hxg6twvucqzpgxqrrss";

test("parseSendInvoice accepts a bolt11 invoice, with or without the lightning: scheme", () => {
	const invoice = `lnbc100u1${SAMPLE_BODY}`;
	assert.equal(parseSendInvoice(invoice), invoice);
	assert.equal(parseSendInvoice(`  ${invoice}\n`), invoice);
	assert.equal(parseSendInvoice(`lightning:${invoice}`), invoice);
	assert.equal(parseSendInvoice(invoice.toUpperCase()), invoice);
	assert.equal(parseSendInvoice(`lntbs1p${SAMPLE_BODY}`), `lntbs1p${SAMPLE_BODY}`);
});

test("parseSendInvoice rejects anything that is not an invoice", () => {
	for (const bad of ["", "   ", "50000", "bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq", "lnbc100u1short", "send me"]) {
		assert.equal(parseSendInvoice(bad), null, JSON.stringify(bad));
	}
});

const empty = {
	ready: true,
	network: "signet",
	spendableSat: 0,
	arrivingSat: 0,
	outgoingSat: 0,
	creditSat: 0,
};

test("formatWalletStatus shows an empty wallet and how to fund it", () => {
	const text = formatWalletStatus(empty);
	assert.match(text, /^pi-402 wallet \(signet\)\n {2}spendable {2}0 sat/);
	assert.match(text, /The wallet is empty\. Run \/fund <sats>/);
	assert.doesNotMatch(text, /arriving|outgoing|credit/);
});

test("formatWalletStatus never calls a wallet that is still syncing empty", () => {
	const text = formatWalletStatus({ ...empty, ready: false });
	assert.match(text, /still starting up or syncing/);
	assert.doesNotMatch(text, /The wallet is empty/);
});

test("formatWalletStatus shows a deposit that is still arriving", () => {
	const text = formatWalletStatus({ ...empty, arrivingSat: 50_000 });
	assert.match(text, / {2}arriving {3}50,000 sat/);
	assert.match(text, /Deposit on the way: spendable once it confirms/);
	assert.doesNotMatch(text, /The wallet is empty/);
});

test("formatWalletStatus shows a top-up arriving on a funded wallet", () => {
	const text = formatWalletStatus({ ...empty, spendableSat: 49_745, arrivingSat: 50_000 });
	assert.match(text, / {2}spendable {2}49,745 sat\n {2}arriving {3}50,000 sat/);
	assert.match(text, /Deposit on the way: spendable once it confirms/);
});

test("formatWalletStatus does not call a wallet with credit empty", () => {
	const text = formatWalletStatus({ ...empty, creditSat: 500 });
	assert.match(text, / {2}credit {5}500 sat/);
	assert.doesNotMatch(text, /The wallet is empty/);
});

test("formatWalletStatus shows a funded wallet without a hint", () => {
	const text = formatWalletStatus({
		...empty,
		network: "mainnet",
		spendableSat: 49_745,
		outgoingSat: 8_000,
		creditSat: 120,
	});
	assert.equal(
		text,
		["pi-402 wallet (mainnet)", "  spendable  49,745 sat", "  outgoing   8,000 sat", "  credit     120 sat"].join(
			"\n",
		),
	);
});

const NOW = new Date("2026-12-11T12:00:00Z");

// expiring is a wallet snapshot with one 1,000 sat VTXO expiring blocksLeft
// blocks past the tip, under a 144 block free-refresh window.
function expiring(blocksLeft: number, freeWindowBlocks = 144): ExpirySnapshot {
	return {
		tipHeight: 10_000,
		freeWindowBlocks,
		vtxos: [{ amountSat: 1_000, batchExpiry: 10_000 + blocksLeft, status: "live" }],
	};
}

test("formatWalletStatus shows when the earliest batch expires, without a hint while it is far off", () => {
	const funded = { ...empty, spendableSat: 1_000 };
	const text = formatWalletStatus(funded, summarizeExpiry(expiring(4_320)), NOW);
	assert.equal(
		text,
		[
			"pi-402 wallet (signet)",
			"  spendable  1,000 sat",
			"  expires    1,000 sat at block 14,320, 2027-01-10 (in about 30 days)",
			"  refresh    from about block 14,176, 2027-01-09 (in about 29 days), while Pi is open",
		].join("\n"),
	);
});

test("formatWalletStatus asks for Pi to stay open from the notice horizon on", () => {
	const funded = { ...empty, spendableSat: 1_000 };
	const far = formatWalletStatus(funded, summarizeExpiry(expiring(EXPIRY_NOTICE_HORIZON_BLOCKS + 1)), NOW);
	assert.doesNotMatch(far, /Open Pi|Leave Pi/);

	const near = formatWalletStatus(funded, summarizeExpiry(expiring(EXPIRY_NOTICE_HORIZON_BLOCKS)), NOW);
	assert.match(near, /\n\nOpen Pi again from about the refresh date and keep it open until the expires line/);

	const open = formatWalletStatus(funded, summarizeExpiry(expiring(100)), NOW);
	assert.match(open, /refresh {4}can start now, while Pi is open/);
	assert.match(open, /\n\nLeave Pi running and keep it open until the expires line shows a later block\./);
});

// walletCommand registers the wallet commands against a fake Pi and wallet,
// and returns the /wallet handler with the notices it produced.
function walletCommand(vtxoExpiry: () => Promise<ExpirySnapshot>, timeoutMs?: number) {
	const handlers = new Map<string, (args: string, ctx: any) => Promise<void>>();
	const pi = { registerCommand: (name: string, cmd: any) => handlers.set(name, cmd.handler) };
	const wallet = { status: async () => ({ ...empty, spendableSat: 1_000 }), vtxoExpiry };
	const notices: string[] = [];
	const statuses: string[] = [];
	const ctx = {
		ui: {
			setStatus: (_key: string, text: string) => statuses.push(text),
			notify: (message: string) => notices.push(message),
		},
	};
	const footer = new Footer(() => ctx.ui as any);
	registerWalletCommands(pi as any, wallet as any, footer, timeoutMs);
	return { run: () => handlers.get("wallet")?.("", ctx), notices, statuses, footer };
}

test("/wallet shows the expiry it reads from the wallet", async () => {
	const command = walletCommand(async () => expiring(100));
	await command.run();
	assert.match(command.notices[0], /expires {4}1,000 sat at block 10,100/);
});

test("/wallet still answers when the expiry read fails", async () => {
	const command = walletCommand(async () => {
		throw new Error("the wallet reported no chain height yet");
	});
	await command.run();
	assert.equal(command.notices.length, 1);
	assert.match(command.notices[0], /spendable {2}1,000 sat/);
	assert.doesNotMatch(command.notices[0], /expires/);
});

test("/wallet answers without the expiry lines when the read stalls", async () => {
	const command = walletCommand(() => new Promise(() => {}), 50);
	let timer: NodeJS.Timeout | undefined;
	const answered = await Promise.race([
		Promise.resolve(command.run()).then(() => true),
		new Promise<boolean>((resolve) => {
			timer = setTimeout(() => resolve(false), 2_000);
		}),
	]);
	clearTimeout(timer);
	assert.equal(answered, true);
	assert.equal(command.notices.length, 1);
	assert.match(command.notices[0], /spendable {2}1,000 sat/);
	assert.doesNotMatch(command.notices[0], /expires/);
});

test("/wallet waits for an expiry read that answers within the bound", async () => {
	const command = walletCommand(() => new Promise((resolve) => setTimeout(() => resolve(expiring(100)), 20)), 1_000);
	await command.run();
	assert.match(command.notices[0], /expires {4}1,000 sat at block 10,100/);
});

test("/wallet shows today's date, not a past one, for a batch past its height", () => {
	const text = formatWalletStatus({ ...empty, spendableSat: 1_000 }, summarizeExpiry(expiring(-500)), NOW);
	assert.match(text, /expires {4}1,000 sat at block 9,500, 2026-12-11 \(now\)/);
});

test("/wallet keeps the footer's expiry marker in step with what it shows", async () => {
	const near = walletCommand(async () => expiring(100));
	await near.run();
	assert.match(near.statuses.at(-1) ?? "", /^⚡ 1,000 sat · expires ~[A-Z][a-z]{2} \d{1,2}$/);

	const far = walletCommand(async () => expiring(4_320));
	await far.run();
	assert.equal(far.statuses.at(-1), "⚡ 1,000 sat");
});

test("a payment while /wallet waits on its expiry read keeps the newer balance", async () => {
	let answer: ((snapshot: ExpirySnapshot) => void) | undefined;
	const command = walletCommand(
		() =>
			new Promise((resolve) => {
				answer = resolve;
			}),
		1_000,
	);
	const done = command.run();
	while (!answer) {
		await new Promise((resolve) => setImmediate(resolve));
	}
	assert.equal(command.statuses.at(-1), "⚡ 1,000 sat");

	// A payment lands while the expiry read hangs, and the payment hook
	// draws the balance it reads after it, as readBalance does.
	const read = command.footer.beginRead();
	command.footer.show({ ...empty, spendableSat: 600 }, read);
	answer(expiring(100));
	await done;
	assert.match(command.statuses.at(-1) ?? "", /^⚡ 600 sat · expires/);
});

test("/send keeps the footer's expiry marker", async () => {
	const handlers = new Map<string, (args: string, ctx: any) => Promise<void>>();
	const pi = { registerCommand: (name: string, cmd: any) => handlers.set(name, cmd.handler) };
	const wallet = {
		sendInvoice: async () => ({ amountPaidSat: 100, preimageHex: "ab".repeat(32) }),
		status: async () => ({ ...empty, spendableSat: 1_000 }),
	};
	const statuses: string[] = [];
	const ctx = { ui: { setStatus: (_key: string, text: string) => statuses.push(text), notify: () => {} } };
	const footer = new Footer(() => ctx.ui as any);
	await footer.marker.update(async () => ({ summary: summarizeExpiry(expiring(100)) }));
	registerWalletCommands(pi as any, wallet as any, footer);
	await handlers.get("send")?.(`lnbc100u1${SAMPLE_BODY}`, ctx);
	assert.deepEqual(statuses, [`⚡ 1,000 sat · ${footer.marker.current()}`]);
	assert.match(statuses[0], /expires ~[A-Z][a-z]{2} \d{1,2}$/);
});
