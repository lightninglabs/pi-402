// Token purchases this process makes, per seller and model.
//
// Calls for one seller and model share one cached token, so they buy one at a
// time. A call that reaches a payment while another call is buying for the
// same seller and model waits for that purchase to end, and then sends its
// request again instead of paying: with the token bought, if the purchase
// succeeded, or for a fresh challenge to pay, if it did not.
//
// This is in-process state: it is not shared with other pi processes on the
// same data directory.

import type { PaymentScope } from "./pending.ts";

// PurchasedMeanwhile tells a call that a token for its scope was bought after
// its request went out, so the 402 it got may not apply to that token, or
// that it waited on another call's purchase, so the challenge it got may have
// expired. The call sends its request again instead of paying. The provider
// catches it; it never reaches Pi.
export class PurchasedMeanwhile extends Error {
	constructor() {
		super("pi-402: a credential for this model was bought while this request was out");
		this.name = "PurchasedMeanwhile";
	}
}

// MAX_RESENDS is how many times in a row a call sends its request again after
// PurchasedMeanwhile, with no new token stored in between, before it gives
// up.
export const MAX_RESENDS = 8;

// ResendLimitError ends a call that got PurchasedMeanwhile again after
// MAX_RESENDS resends in a row. Its message avoids every phrase Pi's retry
// classifier takes for a passing fault, so Pi does not restart the turn.
export class ResendLimitError extends Error {
	constructor() {
		super(
			"pi-402: another call was paying for this model each time this request was sent, " +
				`so pi-402 stopped after ${MAX_RESENDS} resends without paying.`,
		);
		this.name = "ResendLimitError";
	}
}

// scopeKey names a scope in the maps below.
function scopeKey(scope: PaymentScope): string {
	return `${scope.origin}|${scope.model}`;
}

// abortError is the error a fetch rejects with when its signal aborts.
function abortError(): DOMException {
	return new DOMException("The operation was aborted.", "AbortError");
}

// waitFor settles as done does, or rejects with an abort error as soon as
// signal aborts.
export function waitFor<T>(done: Promise<T>, signal?: AbortSignal): Promise<T> {
	if (!signal) {
		return done;
	}
	if (signal.aborted) {
		return Promise.reject(abortError());
	}
	return new Promise((resolve, reject) => {
		const onAbort = () => reject(abortError());
		signal.addEventListener("abort", onAbort, { once: true });
		done.then(
			(value) => {
				signal.removeEventListener("abort", onAbort);
				resolve(value);
			},
			(err: unknown) => {
				signal.removeEventListener("abort", onAbort);
				reject(err);
			},
		);
	});
}

// ScopePurchases serialises the purchases for each seller and model.
export class ScopePurchases {
	// generations counts purchases across all scopes, so every purchase has
	// its own number.
	private generations = 0;

	// last holds the number of the last purchase made in each scope.
	private readonly last = new Map<string, number>();

	// cached holds, per scope, the number of the last purchase whose token
	// has been written to the token cache.
	private readonly cached = new Map<string, number>();

	// buying holds, per scope, a promise that resolves when the call buying
	// in the scope now is done with it.
	private readonly buying = new Map<string, Promise<void>>();

	// view returns the number of the purchase whose token the cache holds for
	// the scope, 0 before any. A call takes it just before the paying fetch
	// reads the cache, so it names the token the request is sent with, or an
	// older one.
	view(scope: PaymentScope): number {
		return this.cached.get(scopeKey(scope)) ?? 0;
	}

	// claim makes the calling request the only one buying in the scope. It
	// waits for a purchase under way in the scope to end first, or until
	// signal aborts, which rejects with an abort error and leaves the other
	// call's claim alone. When it waited, the challenge the request got
	// may have expired meanwhile, and when a token newer than seen has been
	// bought, the request went out without it: either way claim throws
	// PurchasedMeanwhile instead, and the request is sent again. The
	// returned function ends the claim; the caller runs it once its payment
	// and the paid retry are done, so the token is in the cache by then.
	async claim(scope: PaymentScope, seen: number, signal?: AbortSignal): Promise<() => void> {
		const key = scopeKey(scope);
		let waited = false;
		for (let running = this.buying.get(key); running; running = this.buying.get(key)) {
			waited = true;
			await waitFor(running, signal);
		}
		if (waited || (this.last.get(key) ?? 0) !== seen) {
			throw new PurchasedMeanwhile();
		}

		// No await between the checks above and this, so two calls cannot
		// both claim.
		let done = (): void => {};
		const claim = new Promise<void>((resolve) => {
			done = resolve;
		});
		this.buying.set(key, claim);
		return () => {
			if (this.buying.get(key) === claim) {
				this.buying.delete(key);
			}
			done();
		};
	}

	// bought records a purchase in the scope and returns its number.
	bought(scope: PaymentScope): number {
		this.generations++;
		this.last.set(scopeKey(scope), this.generations);
		return this.generations;
	}

	// stored records that the write of the given purchase's token to the
	// cache is over.
	stored(scope: PaymentScope, generation: number): void {
		this.cached.set(scopeKey(scope), generation);
	}
}
