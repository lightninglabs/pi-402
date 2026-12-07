import assert from "node:assert/strict";
import { test } from "node:test";
import { formatSat } from "../src/format.ts";
import { WalletInvoicePayer } from "../src/payer.ts";
import { buildBudgetPolicy } from "../src/policy.ts";

const INPUT = { invoice: "lnbc1", amountSat: 8000, challengeId: "c" };

// NO_CHECK is a policy that allows every quote, for tests about the hook.
const NO_CHECK = { assertQuotedOutflow() {} };

function fakeWallet(result: { preimageHex: string; amountPaidSat: number } | Error) {
	return {
		payInvoice: async () => {
			if (result instanceof Error) {
				throw result;
			}
			return result;
		},
	} as any;
}

test("formatSat groups digits", () => {
	assert.equal(formatSat(58_000), "58,000");
	assert.equal(formatSat(7), "7");
});

test("the paid hook runs once after a successful payment with the amount paid", async () => {
	const paid: number[] = [];
	const seen = new Promise<void>((resolve) => {
		const payer = new WalletInvoicePayer(
			fakeWallet({ preimageHex: "aa", amountPaidSat: 8000 }),
			NO_CHECK,
			({ amountPaidSat }) => {
				paid.push(amountPaidSat);
				resolve();
			},
		);
		payer.payInvoice(INPUT);
	});

	await seen;
	assert.deepEqual(paid, [8000]);
});

test("the paid hook does not run when the payment fails", async () => {
	let called = false;
	const payer = new WalletInvoicePayer(fakeWallet(new Error("no route")), NO_CHECK, () => {
		called = true;
	});

	await assert.rejects(() => payer.payInvoice(INPUT), /no route/);
	await new Promise((resolve) => setTimeout(resolve, 10));
	assert.equal(called, false);
});

test("a throwing or slow hook neither fails nor delays the payment", async () => {
	const throwing = new WalletInvoicePayer(fakeWallet({ preimageHex: "bb", amountPaidSat: 9 }), NO_CHECK, () => {
		throw new Error("ui is gone");
	});
	assert.deepEqual(await throwing.payInvoice(INPUT), { preimageHex: "bb", amountPaidSat: 9 });

	const slow = new WalletInvoicePayer(
		fakeWallet({ preimageHex: "cc", amountPaidSat: 9 }),
		NO_CHECK,
		() => new Promise<void>(() => {}),
	);
	const result = await Promise.race([
		slow.payInvoice(INPUT),
		new Promise((r) => setTimeout(() => r("timed out"), 500)),
	]);
	assert.deepEqual(result, { preimageHex: "cc", amountPaidSat: 9 });
});

// quotingWallet stands in for WalletService.payInvoice: it quotes each invoice
// at the given outflow, runs the outflow check, and pays only if it passes.
function quotingWallet(outflowSat: number) {
	const paid: number[] = [];
	const wallet = {
		payInvoice: async (_invoice: string, _amountSat: number, check: (outflowSat: number) => void) => {
			check(outflowSat);
			paid.push(outflowSat);
			return { preimageHex: "dd", amountPaidSat: outflowSat };
		},
	} as any;
	return { wallet, paid };
}

// The payer holds the daily cap to the quoted total, with the challenge's
// stated amount as the amount the buyer loop already counted
// (lightninglabs/pi-402#49, item 3).
test("the payer checks the quoted total against the daily cap", async (t) => {
	t.after(() => {
		delete process.env.PI402_MAX_SAT_PER_REQUEST;
		delete process.env.PI402_DAILY_CAP_SAT;
	});
	process.env.PI402_MAX_SAT_PER_REQUEST = "1000";
	process.env.PI402_DAILY_CAP_SAT = "1000";
	const policy = buildBudgetPolicy({} as never);
	const ctx = (amountSat: number) => ({ amountSat, host: "h", url: "u" });

	// A 100 sat challenge quoted at 105 counts 105, so exactly 895 is left.
	const { wallet, paid } = quotingWallet(105);
	await policy.assertAllowed(ctx(100));
	await new WalletInvoicePayer(wallet, policy).payInvoice({ ...INPUT, amountSat: 100 });
	await assert.rejects(() => policy.assertAllowed(ctx(896)), /daily limit/);
	await policy.assertAllowed(ctx(895));

	// With 1,000 counted, a quote above its stated amount is refused before
	// anything is paid.
	const over = quotingWallet(900);
	await assert.rejects(
		() => new WalletInvoicePayer(over.wallet, policy).payInvoice({ ...INPUT, amountSat: 895 }),
		/daily limit/,
	);
	assert.deepEqual(paid, [105]);
	assert.deepEqual(over.paid, []);
});
