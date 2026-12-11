import type { InvoicePayer } from "@lightninglabs/aperture-core";
import type { PaymentAttempt, PaymentScope, PendingPayments } from "./pending.ts";
import type { BudgetPolicy } from "./policy.ts";
import { SendFailedError, type WalletService } from "./wallet.ts";

// PayInvoiceInput is the L402 buyer loop's request to pay a challenge invoice.
// The provider adds scope, the seller and model the payment is for.
export interface PayInvoiceInput {
	invoice: string;
	amountSat: number;
	challengeId: string;
	scope?: PaymentScope;
}

// ScopedInvoicePayer is an InvoicePayer that is told what a payment buys.
export interface ScopedInvoicePayer extends InvoicePayer {
	payInvoice(input: PayInvoiceInput): Promise<{ preimageHex: string; amountPaidSat: number }>;
}

// PaidHook is told about each payment the wallet settles.
export type PaidHook = (paid: { amountPaidSat: number }) => void | Promise<void>;

// QuoteCheck is the part of the budget policy the payer applies to a quote.
export type QuoteCheck = Pick<BudgetPolicy, "assertQuotedOutflow">;

// MockInvoicePayer returns a fixed preimage without paying anything. It exists
// so the buyer loop can be exercised end to end with no wallet and no
// Lightning at all.
export class MockInvoicePayer implements InvoicePayer {
	async payInvoice(input: PayInvoiceInput): Promise<{ preimageHex: string; amountPaidSat: number }> {
		return { preimageHex: "00".repeat(32), amountPaidSat: input.amountSat };
	}
}

// WalletInvoicePayer pays an L402 invoice through the embedded walletdk wallet.
// walletdk hides the Ark↔Lightning swap: prepareSend quotes it (surfacing the
// swap fee for the budget check), sendPrepared dispatches it, and the preimage
// is read off the settled activity entry once the swap completes.
export class WalletInvoicePayer implements ScopedInvoicePayer {
	private readonly wallet: Pick<WalletService, "payInvoice">;
	private readonly policy: QuoteCheck;
	private readonly onPaid?: PaidHook;
	private readonly pending?: PendingPayments;

	// policy holds the daily cap to the wallet's quoted total (fees included)
	// before the payment is dispatched. The buyer loop checks only the
	// challenge's stated amount. It is required so a payer cannot be built
	// that skips the check.
	//
	// onPaid runs after each successful payment, for display only: it is not
	// awaited and a failure in it is swallowed, so it can never delay a
	// payment's preimage or turn a settled payment into an error.
	//
	// pending, when given, records each payment in the ledger just before it
	// is dispatched. The record ends when the wallet reports the send failed;
	// when the outcome is unknown it stays, and holds off new payments for
	// the same seller and model until the wallet reports what became of it.
	constructor(
		wallet: Pick<WalletService, "payInvoice">,
		policy: QuoteCheck,
		onPaid?: PaidHook,
		pending?: PendingPayments,
	) {
		this.wallet = wallet;
		this.policy = policy;
		this.onPaid = onPaid;
		this.pending = pending;
	}

	async payInvoice(input: PayInvoiceInput): Promise<{ preimageHex: string; amountPaidSat: number }> {
		const pending = this.pending;
		let dispatched: PaymentAttempt | undefined;

		let result: { preimageHex: string; amountPaidSat: number };
		try {
			result = await this.wallet.payInvoice(
				input.invoice,
				input.amountSat,
				(outflowSat) => this.policy.assertQuotedOutflow(input.amountSat, outflowSat),
				async ({ paymentHash, outflowSat }) => {
					dispatched = await pending?.begin({
						paymentHash,
						amountSat: input.amountSat,
						outflowSat,
						invoice: input.invoice,
						scope: input.scope,
					});
				},
			);
		} catch (err) {
			if (pending && dispatched !== undefined) {
				if (err instanceof SendFailedError) {
					// Nothing reached the seller.
					await pending.fail(dispatched, err.message).catch((storeErr) => {
						console.warn(`pi-402: could not record the failed payment ${dispatched?.paymentHash}:`, storeErr);
					});
				} else {
					// The outcome is unknown: the record stays and holds.
					await pending.abandon(dispatched).catch((storeErr) => {
						console.warn(`pi-402: could not record the abandoned payment ${dispatched?.paymentHash}:`, storeErr);
					});
				}
			}
			throw err;
		}

		if (pending && dispatched !== undefined) {
			pending.settled(dispatched);
		}

		if (this.onPaid) {
			const hook = this.onPaid;
			void Promise.resolve()
				.then(() => hook({ amountPaidSat: result.amountPaidSat }))
				.catch(() => {});
		}

		return result;
	}
}
