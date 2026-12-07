import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { isRetryableAssistantError } from "@earendil-works/pi-ai";
import {
	buildBudgetPolicy,
	dailyLimitMessage,
	maxSatPerRequest,
	mppIntents,
	paymentScheme,
	perPaymentLimitMessage,
	readSatCeiling,
} from "../src/policy.ts";

// buildBudgetPolicy takes an ExtensionAPI it never uses; a bare cast keeps the
// tests free of the Pi runtime.
const pi = {} as never;

// An assertAllowed context; host/url/routeId are unused by the budget policy.
function ctx(amountSat: number) {
	return { amountSat, host: "proxy.example", url: "https://proxy.example/v1" };
}

const ENV_KEYS = ["PI402_MAX_SAT_PER_REQUEST", "PI402_DAILY_CAP_SAT"] as const;
let saved: Record<string, string | undefined>;

beforeEach(() => {
	saved = {};
	for (const key of ENV_KEYS) {
		saved[key] = process.env[key];
		delete process.env[key];
	}
});

afterEach(() => {
	for (const key of ENV_KEYS) {
		if (saved[key] === undefined) {
			delete process.env[key];
		} else {
			process.env[key] = saved[key];
		}
	}
});

test("readSatCeiling returns the fallback when unset", () => {
	assert.equal(readSatCeiling("PI402_MAX_SAT_PER_REQUEST", 1_000), 1_000);
});

test("readSatCeiling returns the fallback for an empty value", () => {
	process.env.PI402_MAX_SAT_PER_REQUEST = "";
	assert.equal(readSatCeiling("PI402_MAX_SAT_PER_REQUEST", 1_000), 1_000);
});

test("readSatCeiling parses a numeric value", () => {
	process.env.PI402_MAX_SAT_PER_REQUEST = "250";
	assert.equal(readSatCeiling("PI402_MAX_SAT_PER_REQUEST", 1_000), 250);
});

test("readSatCeiling throws on a comma-formatted number", () => {
	process.env.PI402_MAX_SAT_PER_REQUEST = "1,000";
	assert.throws(() => readSatCeiling("PI402_MAX_SAT_PER_REQUEST", 1_000), /must be a positive whole number/);
});

test("readSatCeiling throws on non-numeric junk", () => {
	process.env.PI402_MAX_SAT_PER_REQUEST = "lots";
	assert.throws(() => readSatCeiling("PI402_MAX_SAT_PER_REQUEST", 1_000), /must be a positive whole number/);
});

test("readSatCeiling throws on zero and negatives", () => {
	process.env.PI402_MAX_SAT_PER_REQUEST = "0";
	assert.throws(() => readSatCeiling("PI402_MAX_SAT_PER_REQUEST", 1_000), /must be a positive whole number/);
	process.env.PI402_MAX_SAT_PER_REQUEST = "-5";
	assert.throws(() => readSatCeiling("PI402_MAX_SAT_PER_REQUEST", 1_000), /must be a positive whole number/);
});

test("readSatCeiling throws on a fractional value", () => {
	process.env.PI402_MAX_SAT_PER_REQUEST = "1000.5";
	assert.throws(() => readSatCeiling("PI402_MAX_SAT_PER_REQUEST", 1_000), /must be a positive whole number/);
});

test("buildBudgetPolicy throws when a ceiling env is garbage", () => {
	process.env.PI402_MAX_SAT_PER_REQUEST = "1,000";
	assert.throws(() => buildBudgetPolicy(pi), /must be a positive whole number/);
});

test("maxSatPerRequest reflects the same env the policy reads", () => {
	process.env.PI402_MAX_SAT_PER_REQUEST = "777";
	assert.equal(maxSatPerRequest(), 777);
});

test("per-request cap rejects an over-ceiling payment", async () => {
	process.env.PI402_MAX_SAT_PER_REQUEST = "100";
	process.env.PI402_DAILY_CAP_SAT = "10000";
	const policy = buildBudgetPolicy(pi);
	await policy.assertAllowed(ctx(100));
	await assert.rejects(() => policy.assertAllowed(ctx(101)), /over the 100 sat per-payment limit/);
});

test("daily cap rejects once cumulative spend would exceed it", async () => {
	process.env.PI402_MAX_SAT_PER_REQUEST = "100";
	process.env.PI402_DAILY_CAP_SAT = "150";
	const policy = buildBudgetPolicy(pi);
	await policy.assertAllowed(ctx(100));
	await assert.rejects(() => policy.assertAllowed(ctx(60)), /daily limit/);
	// A payment that still fits is allowed.
	await policy.assertAllowed(ctx(50));
});

// The buyer loop checks the daily cap on the challenge's stated amount; the
// wallet's quote adds the swap fee. The quoted total is held to the cap too
// (lightninglabs/pi-402#49, item 3).
test("the daily cap is checked again on the quoted total", async () => {
	process.env.PI402_MAX_SAT_PER_REQUEST = "1000";
	process.env.PI402_DAILY_CAP_SAT = "1000";
	const policy = buildBudgetPolicy(pi);
	await policy.assertAllowed(ctx(900));
	policy.assertQuotedOutflow(900, 900);

	// 900 counted, a 100 sat challenge fits, but the 110 sat quote does not.
	await policy.assertAllowed(ctx(100));
	assert.throws(
		() => policy.assertQuotedOutflow(100, 110),
		(err: Error) => err.message === dailyLimitMessage(110, 900, 1000),
	);
});

test("a quoted total within the cap is counted in full", async () => {
	process.env.PI402_MAX_SAT_PER_REQUEST = "1000";
	process.env.PI402_DAILY_CAP_SAT = "1000";
	const policy = buildBudgetPolicy(pi);
	await policy.assertAllowed(ctx(500));
	policy.assertQuotedOutflow(500, 520);

	// 520 is counted, so 481 no longer fits and 480 does.
	await assert.rejects(() => policy.assertAllowed(ctx(481)), /daily limit/);
	await policy.assertAllowed(ctx(480));

	// A quote at or under the stated amount changes nothing.
	policy.assertQuotedOutflow(480, 0);
	await assert.rejects(() => policy.assertAllowed(ctx(1)), /daily limit/);
});

test("limit refusals say how to proceed and are never retried by Pi", async () => {
	process.env.PI402_MAX_SAT_PER_REQUEST = "9000";
	process.env.PI402_DAILY_CAP_SAT = "9500";
	const policy = buildBudgetPolicy(pi);
	await policy.assertAllowed(ctx(9_000));

	const perPayment = await policy.assertAllowed(ctx(9_001)).catch((error: Error) => error.message);
	const daily = await policy.assertAllowed(ctx(1_000)).catch((error: Error) => error.message);
	const overWholeCap = dailyLimitMessage(10_000, 0, 9_500);

	assert.match(String(perPayment), /9,001 sat, over the 9,000 sat per-payment limit \(PI402_MAX_SAT_PER_REQUEST\)/);
	assert.match(
		String(daily),
		/1,000 sat and 9,000 sat is already counted against today, over the 9,500 sat daily limit \(PI402_DAILY_CAP_SAT\)\. It resets at 00:00 UTC, or raise it/,
	);
	assert.match(overWholeCap, /more than the whole 9,500 sat daily limit/);
	assert.doesNotMatch(overWholeCap, /resets/);
	assert.match(perPaymentLimitMessage(1_200, 1_000, true), /this payment, with fees, is 1,200 sat/);

	// Pi reads the "500" in "9,500" as an HTTP 500 and retries it, unless the
	// message has a phrase from its never-retry list.
	for (const errorMessage of [perPayment, daily, overWholeCap]) {
		assert.match(String(errorMessage), /out of budget/);
		assert.equal(isRetryableAssistantError({ stopReason: "error", errorMessage } as any), false);
	}
});

test("daily cap counts the ledger's spend on every assertion", async () => {
	process.env.PI402_MAX_SAT_PER_REQUEST = "100";
	process.env.PI402_DAILY_CAP_SAT = "150";

	// The ledger says 100 sats already went out today (a prior process), so
	// only 50 remain under the cap.
	const policy = buildBudgetPolicy(pi, { spentTodaySat: async () => 100 });
	await assert.rejects(() => policy.assertAllowed(ctx(60)), /daily limit/);
	await policy.assertAllowed(ctx(50));
});

test("concurrent first assertions cannot race past the ledger", async () => {
	process.env.PI402_MAX_SAT_PER_REQUEST = "100";
	process.env.PI402_DAILY_CAP_SAT = "150";

	// A slow ledger read must not open a window where a second concurrent
	// assertion sees a stale base and slips under the cap.
	const slowLedger = {
		spentTodaySat: () => new Promise<number>((resolve) => setTimeout(() => resolve(100), 20)),
	};
	const policy = buildBudgetPolicy(pi, slowLedger);

	// The amounts are chosen so the two outcomes actually differ. With the
	// ledger at 100 and the cap at 150, exactly one 30-sat payment fits.
	// Under a check-then-update interleaving both assertions would read the
	// ledger's 100 before either incremented, both would compute 130, and
	// both would be allowed. Asserting one-of-each is what catches that; two
	// 60-sat payments would be rejected either way and prove nothing.
	const results = await Promise.allSettled([policy.assertAllowed(ctx(30)), policy.assertAllowed(ctx(30))]);
	const statuses = results.map((r) => r.status).sort();
	assert.deepEqual(statuses, ["fulfilled", "rejected"]);
});

test("a ledger that grows behind the process's back still counts", async () => {
	process.env.PI402_MAX_SAT_PER_REQUEST = "100";
	process.env.PI402_DAILY_CAP_SAT = "150";

	// Another session settles 120 sats between our assertions; the fresh
	// read on the next assertion must pick it up.
	let ledgerTotal = 0;
	const policy = buildBudgetPolicy(pi, { spentTodaySat: async () => ledgerTotal });

	await policy.assertAllowed(ctx(20));
	ledgerTotal = 120;
	await assert.rejects(() => policy.assertAllowed(ctx(40)), /daily limit/);
});

test("an unreadable ledger degrades to the in-memory counter", async () => {
	process.env.PI402_MAX_SAT_PER_REQUEST = "100";
	process.env.PI402_DAILY_CAP_SAT = "150";

	const policy = buildBudgetPolicy(pi, {
		spentTodaySat: async () => {
			throw new Error("ledger unreadable");
		},
	});
	// A broken ledger must not block inference; the caps still apply from
	// the in-memory counter.
	await policy.assertAllowed(ctx(100));
	await assert.rejects(() => policy.assertAllowed(ctx(60)), /daily limit/);
});

test("daily counter resets at the UTC day boundary", async () => {
	process.env.PI402_MAX_SAT_PER_REQUEST = "100";
	process.env.PI402_DAILY_CAP_SAT = "100";

	// Freeze the clock on day one, spend to the cap, then advance a day. The
	// policy derives its day key from new Date().toISOString(), so a stub that
	// feeds super() a fixed epoch is enough to drive the boundary.
	const realDate = Date;
	let fakeNow = realDate.parse("2026-07-06T12:00:00.000Z");
	class FakeDate extends realDate {
		constructor() {
			super(fakeNow);
		}
	}
	// @ts-expect-error minimal Date stub for the day-key path used by the policy.
	globalThis.Date = FakeDate;
	try {
		const policy = buildBudgetPolicy(pi);
		await policy.assertAllowed(ctx(100));
		await assert.rejects(() => policy.assertAllowed(ctx(1)), /daily limit/);

		// Roll to the next UTC day; the counter should reset and allow spend.
		fakeNow = realDate.parse("2026-07-07T00:00:01.000Z");
		await policy.assertAllowed(ctx(100));
	} finally {
		globalThis.Date = realDate;
	}
});

// A payment counted just before midnight and quoted just after must not take
// its stated amount off a payment counted on the new day.
test("a quote that straddles midnight counts against the new day in full", async () => {
	process.env.PI402_MAX_SAT_PER_REQUEST = "1000";
	process.env.PI402_DAILY_CAP_SAT = "1000";

	const realDate = Date;
	let fakeNow = realDate.parse("2026-07-06T23:59:59.000Z");
	class FakeDate extends realDate {
		constructor() {
			super(fakeNow);
		}
	}
	// @ts-expect-error minimal Date stub for the day-key path used by the policy.
	globalThis.Date = FakeDate;
	try {
		// A rolls the day itself: counted before midnight, quoted after.
		const quiet = buildBudgetPolicy(pi);
		await quiet.assertAllowed(ctx(900));
		fakeNow = realDate.parse("2026-07-07T00:00:01.000Z");
		quiet.assertQuotedOutflow(900, 900);
		await assert.rejects(() => quiet.assertAllowed(ctx(101)), /daily limit/);

		// B rolls the day before A's quote arrives.
		fakeNow = realDate.parse("2026-07-07T23:59:59.000Z");
		const busy = buildBudgetPolicy(pi);
		await busy.assertAllowed(ctx(900));
		fakeNow = realDate.parse("2026-07-08T00:00:01.000Z");
		await busy.assertAllowed(ctx(500));
		assert.throws(
			() => busy.assertQuotedOutflow(900, 900),
			(err: Error) => err.message === dailyLimitMessage(900, 500, 1000),
		);

		// With equal amounts A takes back B's stated amount, so B's own
		// quote is the one refused. The day still holds one payment.
		fakeNow = realDate.parse("2026-07-08T23:59:59.000Z");
		const same = buildBudgetPolicy(pi);
		await same.assertAllowed(ctx(900));
		fakeNow = realDate.parse("2026-07-09T00:00:01.000Z");
		await same.assertAllowed(ctx(900));
		same.assertQuotedOutflow(900, 900);
		assert.throws(
			() => same.assertQuotedOutflow(900, 900),
			(err: Error) => err.message === dailyLimitMessage(900, 900, 1000),
		);
	} finally {
		globalThis.Date = realDate;
	}
});

// Two payments of the same amount on the same day each take back their own
// stated amount, no more.
test("each quote takes back only its own stated amount", async () => {
	process.env.PI402_MAX_SAT_PER_REQUEST = "1000";
	process.env.PI402_DAILY_CAP_SAT = "1000";
	const policy = buildBudgetPolicy(pi);
	await policy.assertAllowed(ctx(300));
	await policy.assertAllowed(ctx(300));
	policy.assertQuotedOutflow(300, 310);
	policy.assertQuotedOutflow(300, 310);
	// 620 counted. A third quote of 300 was never asserted, so nothing is
	// taken back and it counts in full.
	assert.throws(() => policy.assertQuotedOutflow(300, 400), /daily limit/);
	policy.assertQuotedOutflow(300, 380);
	await assert.rejects(() => policy.assertAllowed(ctx(1)), /daily limit/);
});

test("paymentScheme defaults to auto so a Payment offer is taken", async (t) => {
	t.after(() => {
		process.env.PI402_PAYMENT_SCHEME = undefined;
		delete process.env.PI402_PAYMENT_SCHEME;
	});

	delete process.env.PI402_PAYMENT_SCHEME;
	assert.equal(paymentScheme(), "auto");
	assert.deepEqual(mppIntents(), ["charge"]);
});

test("paymentScheme accepts l402 and empties the intent list", async (t) => {
	t.after(() => {
		delete process.env.PI402_PAYMENT_SCHEME;
	});

	process.env.PI402_PAYMENT_SCHEME = "l402";
	assert.equal(paymentScheme(), "l402");

	// An empty intent list is how the buyer declines every Payment offer and
	// falls back to the L402 door.
	assert.deepEqual(mppIntents(), []);
});

test("paymentScheme ignores case and surrounding whitespace", async (t) => {
	t.after(() => {
		delete process.env.PI402_PAYMENT_SCHEME;
	});

	process.env.PI402_PAYMENT_SCHEME = "  L402  ";
	assert.equal(paymentScheme(), "l402");
});

test("paymentScheme rejects an unrecognized scheme rather than guessing", async (t) => {
	t.after(() => {
		delete process.env.PI402_PAYMENT_SCHEME;
	});

	// A typo must not quietly change which protocol the money moves over.
	process.env.PI402_PAYMENT_SCHEME = "mpp";
	assert.throws(() => paymentScheme(), /must be "auto" or "l402"/);
});

test("mppIntents never offers session, which would strand a deposit", async (t) => {
	t.after(() => {
		delete process.env.PI402_PAYMENT_SCHEME;
	});

	// No return-invoice minter is wired, so a session's unspent deposit could
	// not be reclaimed. Charge settles each request and leaves nothing owed.
	delete process.env.PI402_PAYMENT_SCHEME;
	assert.ok(!mppIntents().includes("session"));
});

test("mppIntents reads a preference list from PI402_MPP_INTENTS", async (t) => {
	t.after(() => {
		delete process.env.PI402_MPP_INTENTS;
	});

	process.env.PI402_MPP_INTENTS = "session, charge";
	assert.deepEqual(mppIntents({ hasReturnInvoiceMinter: true }), ["session", "charge"]);
});

test("mppIntents refuses sessions without a return-invoice minter", async (t) => {
	t.after(() => {
		delete process.env.PI402_MPP_INTENTS;
	});

	// A session's open must carry an amountless refund invoice and the
	// server refuses an open without one, so opting into sessions with no
	// way to mint that invoice would pay deposits for guaranteed refusals.
	process.env.PI402_MPP_INTENTS = "session,charge";
	assert.throws(() => mppIntents(), /guaranteed refusal/);
	assert.throws(() => mppIntents({ hasReturnInvoiceMinter: false }), /guaranteed refusal/);
});

test("mppIntents rejects an unknown intent name", async (t) => {
	t.after(() => {
		delete process.env.PI402_MPP_INTENTS;
	});

	process.env.PI402_MPP_INTENTS = "charge,bearer";
	assert.throws(() => mppIntents(), /must be "charge" or "session"/);
});

test("mppIntents rejects a list that names nothing", async (t) => {
	t.after(() => {
		delete process.env.PI402_MPP_INTENTS;
	});

	process.env.PI402_MPP_INTENTS = " , ";
	assert.throws(() => mppIntents(), /at least one intent/);
});

test("the l402 pin still empties the list regardless of intents", async (t) => {
	t.after(() => {
		delete process.env.PI402_PAYMENT_SCHEME;
		delete process.env.PI402_MPP_INTENTS;
	});

	process.env.PI402_PAYMENT_SCHEME = "l402";
	process.env.PI402_MPP_INTENTS = "session,charge";
	assert.deepEqual(mppIntents({ hasReturnInvoiceMinter: true }), []);
});
