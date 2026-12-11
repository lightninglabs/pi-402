// Payments whose outcome is not known yet.
//
// A send can leave the wallet and then go quiet: the preimage wait runs out,
// the activity stream drops, or the process exits. The money may still settle
// later. While that is so, nothing pays again for the same model at the same
// seller, and the daily cap keeps counting the amount, across a restart too,
// through the receipt ledger (FileReceiptLog.spentTodaySat).
//
// PendingPayments writes a pending line to the receipt ledger before each
// send is dispatched. The buyer loop's receipt settles it; a failure the
// wallet reports ends it. A line left without either holds off new payments
// for its seller and model. Before such a payment, and when /receipts or a
// new session asks, the wallet's send history is checked: a send it shows
// settled gets the receipt the buyer loop never wrote, one it shows failed is
// ended, one it does not know is ended once it is old enough that the wallet
// would list it, and anything else keeps holding.
//
// The hold is keyed by seller origin and wire model, the same pair the paid
// token is cached under, so a stuck payment for one model leaves the others
// free.

import { createHash, randomUUID } from "node:crypto";
import type { LedgerView, OpenPayment, PaymentOutcomeRecord, PendingPaymentRecord, ReceiptRecord } from "./store.ts";
import { PREIMAGE_TIMEOUT_MS, type SendLookup } from "./wallet.ts";

// PaymentScope names what a payment buys: inference from one seller origin
// for one wire model.
export interface PaymentScope {
	origin: string;
	model: string;
}

// PaymentLedger is the part of the receipt ledger the pending records use.
export interface PaymentLedger {
	readLedger(): Promise<LedgerView>;
	firstLineFor(paymentHash: string): Promise<{ status?: unknown; attempt?: unknown } | undefined>;
	store(receipt: ReceiptRecord): Promise<void>;
	storePending(record: PendingPaymentRecord): Promise<void>;
	storeOutcome(record: PaymentOutcomeRecord): Promise<void>;
}

// PaymentAttempt names one send: the payment hash, and the attempt id of
// its pending line. The same invoice can be sent more than once, so outcomes
// are written for the attempt, not the hash.
export interface PaymentAttempt {
	paymentHash: string;
	attempt: string;
}

// SendLookupSource reports what the wallet knows about one payment.
export interface SendLookupSource {
	lookupSend(paymentHash: string): Promise<SendLookup>;
}

// PaymentPendingError refuses a new payment because an earlier one for the
// same seller and model has no known outcome. Like PaymentOutcomeUnknownError
// its message avoids every phrase Pi's retry classifier takes for a passing
// fault, and names no amount, so Pi does not restart the turn.
export class PaymentPendingError extends Error {
	readonly paymentHashes: string[];

	constructor(paymentHashes: string[]) {
		super(
			`pi-402: an earlier Lightning payment for this model (hash ${paymentHashes.join(", ")}) was sent and ` +
				"has not settled or failed, so money may be in flight. pi-402 will not pay for this model again " +
				"until the wallet reports what became of it. Run /receipts to check on it.",
		);
		this.name = "PaymentPendingError";
		this.paymentHashes = paymentHashes;
	}
}

// InvoiceReusedError refuses to pay an invoice whose payment hash is already
// in the ledger: it was sent before, from this or another session or wallet,
// whatever became of it. An honest seller sends a fresh invoice with every
// challenge, so this only stops a seller that sends one again. Like the
// other errors here, its message avoids every phrase Pi's retry classifier
// takes for a passing fault, and names no amount.
export class InvoiceReusedError extends Error {
	readonly paymentHash: string;

	constructor(paymentHash: string) {
		super(
			`pi-402: the seller sent a Lightning invoice (hash ${paymentHash}) that was already tried, so pi-402 ` +
				"did not pay it. Ask the seller for a fresh invoice.",
		);
		this.name = "InvoiceReusedError";
		this.paymentHash = paymentHash;
	}
}

// LIVE_WINDOW_MS is how long a pending line written by another running
// process is taken to be a payment that process is still waiting on: the
// preimage wait plus a margin. After it, that process has given up on the
// payment, and the line is as stuck as one from a process that exited. It is
// also how long a send the wallet does not list yet keeps holding: the
// wallet may add the row only once its pay worker is running.
const LIVE_WINDOW_MS = PREIMAGE_TIMEOUT_MS + 60_000;

// processAlive reports whether a process with this pid exists. Signal 0 checks
// without sending anything; EPERM means it exists but belongs to someone else.
function processAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		return (err as NodeJS.ErrnoException).code === "EPERM";
	}
}

// preimageMatches reports whether sha256(preimage) is the payment hash.
function preimageMatches(preimageHex: string, paymentHash: string): boolean {
	if (!/^[0-9a-f]{64}$/i.test(preimageHex)) {
		return false;
	}
	return createHash("sha256").update(Buffer.from(preimageHex, "hex")).digest("hex") === paymentHash.toLowerCase();
}

// inScope reports whether a pending payment holds off payments in scope. A
// line without a seller and model holds off every payment.
function inScope(record: PendingPaymentRecord, scope: PaymentScope): boolean {
	if (record.origin === undefined || record.model === undefined) {
		return true;
	}
	return record.origin === scope.origin && record.model === scope.model;
}

// sentFromOtherWallet reports whether a pending line names a wallet other
// than walletId. A line that names none is taken to be from this one.
export function sentFromOtherWallet(record: PendingPaymentRecord, walletId: string | undefined): boolean {
	return record.wallet !== undefined && record.wallet !== walletId;
}

export interface PendingPaymentsOptions {
	wallet?: SendLookupSource;
	// walletId names the wallet this session sends from (walletIdentity). It
	// is written on each pending line, and only a session on the same wallet
	// takes a failure, or a send its history does not list, as the outcome.
	walletId?: string;
	now?: () => number;
	isProcessAlive?: (pid: number) => boolean;
}

// PendingPayments tracks each dispatched payment from just before it is sent
// until its outcome is known.
export class PendingPayments {
	private readonly ledger: PaymentLedger;
	private readonly wallet?: SendLookupSource;
	readonly walletId?: string;
	private readonly now: () => number;
	private readonly isProcessAlive: (pid: number) => boolean;

	// ours holds the attempts this process dispatched and is still waiting
	// on. They count toward the cap but never hold off a payment, and are not
	// looked up in the wallet.
	private readonly ours = new Set<string>();

	// checking shares one wallet lookup per attempt between concurrent
	// reviews, so a late settle is written to the ledger once.
	private readonly checking = new Map<string, Promise<boolean>>();

	constructor(ledger: PaymentLedger, options: PendingPaymentsOptions = {}) {
		this.ledger = ledger;
		this.wallet = options.wallet;
		this.walletId = options.walletId;
		this.now = options.now ?? Date.now;
		this.isProcessAlive = options.isProcessAlive ?? processAlive;
	}

	// begin records a payment that is about to be dispatched, as a new
	// attempt. It must succeed before the send goes out: when it throws, the
	// caller does not send.
	//
	// Each invoice is sent at most once. A payment hash that already has a
	// line in the ledger, of any kind and from any session or wallet, is
	// refused with InvoiceReusedError. Two sessions can both pass that check
	// at once, so after writing its line begin reads the ledger again and
	// goes ahead only if its line is the first for the hash; otherwise it
	// ends its own line as not sent and refuses.
	async begin(payment: {
		paymentHash: string;
		amountSat: number;
		outflowSat: number;
		invoice: string;
		scope?: PaymentScope;
	}): Promise<PaymentAttempt> {
		if (await this.ledger.firstLineFor(payment.paymentHash)) {
			throw new InvoiceReusedError(payment.paymentHash);
		}
		const attempt = randomUUID();
		this.ours.add(attempt);
		try {
			await this.ledger.storePending({
				status: "pending",
				paymentHash: payment.paymentHash,
				attempt,
				amountSat: payment.amountSat,
				paidSat: payment.outflowSat,
				invoice: payment.invoice,
				timestamp: new Date(this.now()).toISOString(),
				...(payment.scope ? { origin: payment.scope.origin, model: payment.scope.model } : {}),
				pid: process.pid,
				...(this.walletId ? { wallet: this.walletId } : {}),
			});
		} catch (err) {
			this.ours.delete(attempt);
			throw err;
		}

		const sent = { paymentHash: payment.paymentHash, attempt };
		const notSent = async (reason: string) => {
			await this.fail(sent, `not sent: ${reason}`).catch((err) => {
				console.warn(`pi-402: could not record that payment ${payment.paymentHash} was not sent:`, err);
			});
		};
		let first: { status?: unknown; attempt?: unknown } | undefined;
		try {
			first = await this.ledger.firstLineFor(payment.paymentHash);
		} catch (err) {
			await notSent("the ledger could not be read back");
			throw err;
		}
		if (first?.status !== "pending" || first.attempt !== attempt) {
			await notSent("the invoice was already tried");
			throw new InvoiceReusedError(payment.paymentHash);
		}
		return sent;
	}

	// fail ends a payment the wallet reported failed: nothing reached the
	// seller, so it neither holds off payments nor counts toward the cap.
	async fail({ paymentHash, attempt }: PaymentAttempt, reason: string): Promise<void> {
		this.ours.delete(attempt);
		await this.ledger.storeOutcome({
			status: "failed",
			paymentHash,
			attempt,
			timestamp: new Date(this.now()).toISOString(),
			reason,
		});
	}

	// settled stops waiting on a payment that settled. The buyer loop writes
	// its receipt next; if that write fails, the line is no longer live here,
	// so the next review finds the payment settled in the wallet and writes
	// the receipt itself.
	settled({ attempt }: PaymentAttempt): void {
		this.ours.delete(attempt);
	}

	// abandon stops waiting on a payment whose outcome is unknown. Its pending
	// line stays, so it holds off new payments for its scope until the wallet
	// reports what became of it. An "abandoned" line tells other sessions
	// this process stopped waiting, so they check the wallet at once instead
	// of taking the payment for one still in flight.
	async abandon({ paymentHash, attempt }: PaymentAttempt): Promise<void> {
		this.ours.delete(attempt);
		await this.ledger.storeOutcome({
			status: "abandoned",
			paymentHash,
			attempt,
			timestamp: new Date(this.now()).toISOString(),
		});
	}

	// review checks every pending payment in scope (all of them without one)
	// that no process is waiting on against the wallet, and returns those
	// still without an outcome, oldest first. Forgotten ones are left out.
	async review(scope?: PaymentScope): Promise<PendingPaymentRecord[]> {
		const { open } = await this.ledger.readLedger();
		const blocking: PendingPaymentRecord[] = [];
		for (const payment of open) {
			const { record } = payment;
			if (payment.forgotten || (scope && !inScope(record, scope)) || this.isLive(payment)) {
				continue;
			}
			if (await this.resolveOnce(record)) {
				continue;
			}
			blocking.push(record);
		}
		return blocking;
	}

	// assertNoneOpen refuses a payment in scope while an earlier one in the
	// same scope has no known outcome.
	async assertNoneOpen(scope: PaymentScope): Promise<void> {
		const blocking = await this.review(scope);
		if (blocking.length > 0) {
			throw new PaymentPendingError(blocking.map((record) => record.paymentHash));
		}
	}

	// forget clears a pending payment by hand, for a user who has checked the
	// wallet. It stops holding off payments; its amount still counts toward
	// the day it was sent. Every open send with the hash that /receipts would
	// list is cleared; one a running process is still waiting on is not. It
	// reports whether there was such a payment.
	async forget(paymentHash: string): Promise<boolean> {
		const wanted = paymentHash.trim().toLowerCase();
		const { open } = await this.ledger.readLedger();
		const found = open.filter(
			(payment) =>
				!payment.forgotten && payment.record.paymentHash.toLowerCase() === wanted && !this.isLive(payment),
		);
		for (const { record } of found) {
			await this.ledger.storeOutcome({
				status: "forgotten",
				paymentHash: record.paymentHash,
				attempt: record.attempt,
				timestamp: new Date(this.now()).toISOString(),
			});
		}
		return found.length > 0;
	}

	// isLive reports whether some process is still waiting on this payment.
	private isLive({ record, abandoned }: OpenPayment): boolean {
		if (record.pid === process.pid) {
			return this.ours.has(record.attempt);
		}
		return !abandoned && this.age(record) < LIVE_WINDOW_MS && this.isProcessAlive(record.pid);
	}

	// age is how long ago a pending line was written. An unreadable timestamp
	// counts as new: a send the wallet does not list is not ended for it, and
	// a running process that wrote it is taken to be still waiting on it.
	private age(record: PendingPaymentRecord): number {
		const age = this.now() - Date.parse(record.timestamp);
		return Number.isNaN(age) ? 0 : age;
	}

	// sameWallet reports whether this session's wallet is the one that sent
	// the payment, so its failures and its history speak for the payment. A
	// settle needs no such check: the preimage proves it whoever reports it.
	// A line with no wallet was written by a session that named none, and is
	// taken to be this one; holding it for good would leave the user only
	// /receipts forget to clear it.
	private sameWallet(record: PendingPaymentRecord): boolean {
		return !sentFromOtherWallet(record, this.walletId);
	}

	// resolveOnce runs resolve for an attempt, sharing a lookup already under
	// way for it.
	private resolveOnce(record: PendingPaymentRecord): Promise<boolean> {
		const running = this.checking.get(record.attempt);
		if (running) {
			return running;
		}
		const check = this.resolve(record).finally(() => this.checking.delete(record.attempt));
		this.checking.set(record.attempt, check);
		return check;
	}

	// resolve asks the wallet what became of a payment, and writes the outcome
	// to the ledger when it is final, for the attempt it looked up: another
	// session may already have ended it and sent the invoice again, and the
	// outcome must not end that newer send. It returns whether the payment is
	// ended.
	private async resolve(record: PendingPaymentRecord): Promise<boolean> {
		if (!this.wallet) {
			return false;
		}

		let found: SendLookup;
		try {
			found = await this.wallet.lookupSend(record.paymentHash);
		} catch (err) {
			console.warn(`pi-402: could not look up payment ${record.paymentHash}:`, err);
			return false;
		}

		try {
			switch (found.state) {
				case "settled":
					// A receipt is proof of payment, and a preimage that
					// does not hash to the payment is not proof of anything.
					if (!preimageMatches(found.preimageHex, record.paymentHash)) {
						return false;
					}
					// Dated when it was sent, so it counts toward that day
					// like the pending line did. Another session may write
					// the same receipt at the same moment; the ledger counts
					// a reconciled receipt once.
					await this.ledger.store({
						paymentHash: record.paymentHash,
						amountSat: record.amountSat,
						paidSat: record.paidSat,
						invoice: record.invoice,
						preimageHex: found.preimageHex,
						url: record.origin ?? "",
						timestamp: record.timestamp,
						...(record.model ? { model: record.model } : {}),
						reconciled: true,
						attempt: record.attempt,
					});
					return true;
				case "failed":
					if (!this.sameWallet(record)) {
						return false;
					}
					await this.fail(record, found.reason);
					return true;
				case "absent":
					if (!this.sameWallet(record)) {
						return false;
					}
					// The wallet may list a send only once its pay worker
					// has started, so a send it does not know yet is not
					// proof that nothing was sent until the line is old.
					if (this.age(record) < LIVE_WINDOW_MS) {
						return false;
					}
					await this.fail(record, "the wallet has no record of this send");
					return true;
				default:
					return false;
			}
		} catch (err) {
			console.warn(`pi-402: could not record the outcome of payment ${record.paymentHash}:`, err);
			return false;
		}
	}
}
