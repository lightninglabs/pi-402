import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { BuyerPolicy } from "@lightninglabs/aperture-core";
import { formatSat } from "./format.ts";

// DEFAULT_MAX_SAT_PER_REQUEST caps a single L402 payment when
// PI402_MAX_SAT_PER_REQUEST is unset.
const DEFAULT_MAX_SAT_PER_REQUEST = 1_000;

// DEFAULT_DAILY_CAP_SAT caps cumulative daily spend when PI402_DAILY_CAP_SAT is
// unset.
const DEFAULT_DAILY_CAP_SAT = 100_000;

// readSatCeiling parses a positive whole-sat ceiling from an environment
// variable. A missing value yields the default. A present but non-numeric,
// fractional or non-positive value throws, so a typo like "1,000" fails loudly
// instead of silently disabling the cap (Number("1,000") is NaN, and every
// comparison with NaN is false, which would wave all spending through). The
// wallet sends part of the ceiling as max_fee_sat, which must be whole sats.
export function readSatCeiling(name: string, fallback: number): number {
	const raw = process.env[name];
	if (raw === undefined || raw === "") {
		return fallback;
	}
	const value = Number(raw);
	if (!Number.isSafeInteger(value) || value <= 0) {
		throw new Error(`${name} must be a positive whole number of sats, got ${JSON.stringify(raw)}`);
	}
	return value;
}

// maxSatPerRequest returns the per-request spend ceiling from the environment.
// The wallet payer reads the same ceiling to assert the quoted total outflow
// before dispatching a send.
export function maxSatPerRequest(): number {
	return readSatCeiling("PI402_MAX_SAT_PER_REQUEST", DEFAULT_MAX_SAT_PER_REQUEST);
}

// DEFAULT_MAX_SAT_PER_SEND caps one user-initiated /send, quoted total outflow
// including the swap fee, when PI402_MAX_SAT_PER_SEND is unset. It is separate
// from the per-request cap on purpose: a /send is a person paying someone, not
// the agent buying inference, and the two limits answer different questions.
const DEFAULT_MAX_SAT_PER_SEND = 25_000;

// maxSatPerSend returns the per-/send ceiling from the environment.
export function maxSatPerSend(): number {
	return readSatCeiling("PI402_MAX_SAT_PER_SEND", DEFAULT_MAX_SAT_PER_SEND);
}

// PaymentScheme selects which HTTP authentication schemes the buyer will
// answer a 402 with.
export type PaymentScheme = "auto" | "l402";

// paymentScheme reads the scheme preference from PI402_PAYMENT_SCHEME.
//
// The default is "auto": take a Payment (MPP) offer when the seller makes
// one, and fall back to L402 otherwise. Aperture with --enablempp offers both
// in a single merged WWW-Authenticate, so "auto" is what exercises MPP.
// Setting "l402" pins the buyer to the older scheme, which is the escape
// hatch if a seller's Payment offer turns out to be unsatisfiable.
//
// An unrecognized value throws rather than silently falling back. A typo in
// the scheme name should not quietly change which protocol the money moves
// over.
export function paymentScheme(): PaymentScheme {
	const raw = process.env.PI402_PAYMENT_SCHEME;
	if (raw === undefined || raw === "") {
		return "auto";
	}

	const value = raw.trim().toLowerCase();
	if (value === "auto" || value === "l402") {
		return value;
	}

	throw new Error(`PI402_PAYMENT_SCHEME must be "auto" or "l402", got ${JSON.stringify(raw)}`);
}

// mppIntents returns the Payment intents to accept, most wanted first.
//
// Under "l402" the list is empty, so no Payment offer matches and the buyer
// takes the L402 door. Otherwise the default is "charge" alone: a session
// holds a deposit the seller owes back, and reclaiming it needs a refund
// invoice the wallet must mint and a close the process must remember to
// send. Charge settles each request on its own and leaves nothing
// outstanding, which is the right default for a wallet running unattended
// inside an editor.
//
// PI402_MPP_INTENTS opts into more, as a comma-separated preference list
// drawn from "session" and "charge".
//
// The session intent additionally requires a return-invoice minter. A
// session's unspent deposit comes back through an amountless refund invoice
// the buyer must supply at open, and the reference server refuses an open
// without one, so a buyer with no minter would pay deposits whose opens are
// guaranteed to be refused. The swap-backed embedded wallet cannot mint
// amountless invoices (the daemon refuses a zero amount), so the extension
// has no minter today and sessions stay off there; the dev harness can wire
// one from a local lnd, which is what makes the regtest session flow
// testable. A wavelength-side amountless receive is the upstream seam that
// lifts this for the extension.
export function mppIntents(options?: { hasReturnInvoiceMinter?: boolean }): readonly string[] {
	if (paymentScheme() === "l402") {
		return [];
	}

	const raw = process.env.PI402_MPP_INTENTS;
	if (raw === undefined || raw === "") {
		return ["charge"];
	}

	const intents = raw
		.split(",")
		.map((intent) => intent.trim().toLowerCase())
		.filter((intent) => intent !== "");

	for (const intent of intents) {
		if (intent !== "charge" && intent !== "session") {
			throw new Error(`PI402_MPP_INTENTS entries must be "charge" or "session", got ${JSON.stringify(intent)}`);
		}
	}
	if (intents.length === 0) {
		throw new Error("PI402_MPP_INTENTS must name at least one intent when set");
	}

	if (intents.includes("session") && !options?.hasReturnInvoiceMinter) {
		throw new Error(
			"PI402_MPP_INTENTS includes sessions, but no return-invoice minter is available: a session's " +
				"refund needs an amountless invoice the embedded wallet cannot mint, and the server refuses " +
				"an open without one, so the deposit would be paid for a guaranteed refusal",
		);
	}

	return intents;
}

// utcDayKey returns a stable key for the current UTC calendar day, used to reset
// the daily counter at the day boundary.
function utcDayKey(now: Date): string {
	return now.toISOString().slice(0, 10);
}

// SpentTodaySource supplies the sats already spent on the current UTC day,
// typically summed from the durable receipt ledger.
export interface SpentTodaySource {
	spentTodaySat(): Promise<number>;
}

// BudgetPolicy is the buyer policy plus the second daily-cap check the wallet
// makes once it has quoted a payment.
export interface BudgetPolicy extends BuyerPolicy {
	// assertQuotedOutflow holds the daily cap to a payment's quoted total
	// outflow, fees included. assertAllowed counted the challenge's stated
	// amount just before; a quote above it is checked again on the full
	// total, and the difference is counted.
	assertQuotedOutflow(statedSat: number, outflowSat: number): void;
}

// buildBudgetPolicy constructs the buyer policy from environment ceilings. The
// policy is asserted before any wallet action, on the quoted total outflow
// (invoice principal plus swap fee), so the buyer loop never pays more than the
// ceilings for requests. The ceilings bound that loop only. They do not guard
// the wallet against anything else that runs as the same user.
//
// With a spentToday source, the ledger is read fresh on every assertion and
// combined with the in-memory counter, so neither a restart nor a concurrent
// session can reset the day's spend to zero.
export function buildBudgetPolicy(_pi: ExtensionAPI, spentTodaySource?: SpentTodaySource): BudgetPolicy {
	const perRequestCap = maxSatPerRequest();
	const dailyCapSat = readSatCeiling("PI402_DAILY_CAP_SAT", DEFAULT_DAILY_CAP_SAT);

	// spentToday tracks cumulative spend for the daily ceiling, reset at the UTC
	// day boundary.
	let spentToday = 0;
	let currentDay = utcDayKey(new Date());
	// statedToday counts the stated amounts assertAllowed added to spentToday
	// on the current day that no quote check has taken back yet, by amount.
	// A quote check subtracts its stated amount only when it is here, so a
	// payment counted before midnight cannot take another payment's amount
	// off the new day.
	let statedToday = new Map<number, number>();
	const rollOver = (day: string) => {
		currentDay = day;
		spentToday = 0;
		statedToday = new Map();
	};

	return {
		async assertAllowed(ctx: { amountSat: number; host: string; url: string; routeId?: string }): Promise<void> {
			// Read the ledger fresh on every assertion: it is the shared
			// ground truth across restarts and concurrent sessions. Payments
			// are rare and the file is small, so the read is cheap. An
			// unreadable ledger degrades to the in-memory counter alone; the
			// degradation is logged because a spend cap silently losing its
			// memory should never be invisible.
			let ledgerToday = 0;
			if (spentTodaySource) {
				try {
					ledgerToday = await spentTodaySource.spentTodaySat();
				} catch (err) {
					console.warn("pi-402: receipt ledger unreadable, daily cap using in-memory spend only:", err);
				}
			}

			// Everything below is synchronous, so concurrent assertions in
			// this process cannot interleave between the check and the
			// counter update.
			const day = utcDayKey(new Date());
			if (day !== currentDay) {
				rollOver(day);
			}

			if (ctx.amountSat > perRequestCap) {
				throw new Error(perPaymentLimitMessage(ctx.amountSat, perRequestCap));
			}

			// The in-memory counter carries in-flight amounts the ledger
			// cannot see yet (and quotes for payments that later failed);
			// the ledger carries settled spends from other sessions this
			// counter never saw. Take the max: it is conservative under
			// either gap. Units differ slightly, quoted face value in the
			// counter vs fee-inclusive paidSat in the ledger, which also
			// errs on the conservative side.
			//
			// The residual overshoot bound across sessions is the sum of
			// all in-flight (asserted, not yet settled) amounts in OTHER
			// processes, each bounded by their per-request cap; unsettled
			// spends are invisible to this process until they reach the
			// ledger.
			const effectiveSpent = Math.max(spentToday, ledgerToday);
			if (effectiveSpent + ctx.amountSat > dailyCapSat) {
				throw new Error(dailyLimitMessage(ctx.amountSat, effectiveSpent, dailyCapSat));
			}

			// NOTE: the counter is incremented here, before the wallet actually
			// pays. The paying fetch calls assertAllowed ahead of settlement and
			// exposes no post-payment callback, so a failed payment is not rolled
			// back off the daily counter. This errs conservative (a failed
			// payment still consumes budget), which is the safe direction for a
			// spend cap; a clean rollback needs a hook the library does not offer.
			spentToday = effectiveSpent + ctx.amountSat;
			statedToday.set(ctx.amountSat, (statedToday.get(ctx.amountSat) ?? 0) + 1);
		},

		// assertQuotedOutflow runs after the wallet's quote, before dispatch.
		// The buyer loop always calls assertAllowed with the stated amount
		// right before it pays, so when that happened today the counter
		// already holds the amount and what was counted before this payment
		// is the counter less it. When it was counted on a day that has since
		// ended, the whole payment counts against this one. A concurrent
		// assertion in between only raises the counter, which errs
		// conservative. Synchronous, like the tail of assertAllowed.
		assertQuotedOutflow(statedSat: number, outflowSat: number): void {
			const day = utcDayKey(new Date());
			if (day !== currentDay) {
				rollOver(day);
			}

			let countedBefore = spentToday;
			const pending = statedToday.get(statedSat) ?? 0;
			if (pending > 0) {
				countedBefore = Math.max(0, spentToday - statedSat);
				if (pending === 1) {
					statedToday.delete(statedSat);
				} else {
					statedToday.set(statedSat, pending - 1);
				}
			}

			if (countedBefore + outflowSat > dailyCapSat) {
				throw new Error(dailyLimitMessage(outflowSat, countedBefore, dailyCapSat));
			}
			spentToday = Math.max(spentToday, countedBefore + outflowSat);
		},
	};
}

// OUT_OF_BUDGET opens every limit refusal. Pi never retries "out of budget";
// without it, an amount such as "9,500" reads to Pi as an HTTP 500 and the
// refusal is retried.
const OUT_OF_BUDGET = "pi-402: out of budget:";

// perPaymentLimitMessage explains a payment above the per-payment limit.
// withFees marks an amount that includes the swap fee.
export function perPaymentLimitMessage(
	amountSat: number,
	capSat: number,
	withFees = false,
	envName = "PI402_MAX_SAT_PER_REQUEST",
): string {
	const payment = withFees ? "this payment, with fees," : "this payment";
	return (
		`${OUT_OF_BUDGET} ${payment} is ${formatSat(amountSat)} sat, over the ${formatSat(capSat)} sat ` +
		`per-payment limit (${envName}). Raise it and restart Pi to allow it.`
	);
}

// unknownFeeLimitMessage explains an invoice that leaves no room under the
// per-payment limit for a swap fee the swap server would not quote.
export function unknownFeeLimitMessage(
	amountSat: number,
	capSat: number,
	envName = "PI402_MAX_SAT_PER_REQUEST",
): string {
	return (
		`${OUT_OF_BUDGET} this payment is ${formatSat(amountSat)} sat before fees, and the swap server did not ` +
		`quote its fee, so the ${formatSat(capSat)} sat per-payment limit (${envName}) leaves nothing to pay one. ` +
		`Raise it and restart Pi to allow it.`
	);
}

// dailyLimitMessage explains a payment that would take today's spend past the
// daily limit. The counted amount includes payments that later failed.
export function dailyLimitMessage(amountSat: number, countedSat: number, capSat: number): string {
	const limit = `${formatSat(capSat)} sat daily limit (PI402_DAILY_CAP_SAT)`;
	if (amountSat > capSat) {
		return `${OUT_OF_BUDGET} this payment is ${formatSat(amountSat)} sat, more than the whole ${limit}. Raise it and restart Pi to allow it.`;
	}
	return (
		`${OUT_OF_BUDGET} this payment is ${formatSat(amountSat)} sat and ${formatSat(countedSat)} sat is already ` +
		`counted against today, over the ${limit}. It resets at 00:00 UTC, or raise it and restart Pi.`
	);
}
