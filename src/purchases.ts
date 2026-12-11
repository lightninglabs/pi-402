// Token purchases this process makes, per seller and model.
//
// Calls for one seller and model share one cached token, so they buy one at a
// time. A call that reaches a payment while another call is buying for the
// same seller and model waits for that purchase to end, and then sends its
// request again instead of paying: with the token bought, if the purchase
// succeeded, or for a fresh challenge to pay, if it did not.
//
// A token no response has been served with is not paid for again while it is
// new. A token counts as served once a response sent with it has brought at
// least one chunk and then ended, or was stopped by the user. When a request
// gets a 402 although the last token bought for its seller and model was
// never served, no response sent with it is streaming, and it was bought less
// than REFUSED_TOKEN_HOLD_MS ago, the call ends with SellerRefusedTokenError
// instead of paying.
//
// This is in-process state: it is not shared with other pi processes on the
// same data directory, and a new session or a restart of Pi starts it afresh.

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

// REFUSED_TOKEN_HOLD_MS is how long after buying a token that no response has
// been served with, pi-402 refuses to buy another for the same seller and
// model.
export const REFUSED_TOKEN_HOLD_MS = 10 * 60_000;

// SellerRefusedTokenError refuses a payment because the seller asked for one
// before it served a response with the token last bought from it for this
// model. Its message avoids every phrase Pi's retry classifier takes for a
// passing fault, and names no amount, so Pi does not restart the turn.
export class SellerRefusedTokenError extends Error {
	constructor(minutesLeft: number) {
		super(
			"pi-402: the seller asked to be paid again for this model before it accepted the credential pi-402 " +
				"last bought from it, so pi-402 did not pay. It will not buy another credential for this model " +
				`from this seller for ${minutesLeft} more minute${minutesLeft === 1 ? "" : "s"}. Starting a new ` +
				"session or restarting Pi lifts this sooner.",
		);
		this.name = "SellerRefusedTokenError";
	}
}

// Purchase is the last token bought for a scope: its number, when it was
// bought, how many responses sent with it are streaming, and whether one has
// brought a chunk and ended.
interface Purchase {
	generation: number;
	at: number;
	serving: number;
	accepted: boolean;
}

// Serving is a response sent with a bought token, from its 2xx until its
// stream ends.
export interface Serving {
	// end records how the stream ended: completed is true when it brought at
	// least one chunk and then ended or was stopped by the user. Only the
	// first call counts.
	end(completed: boolean): void;
}

export interface ScopePurchasesOptions {
	now?: () => number;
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

	// last holds the last purchase made in each scope.
	private readonly last = new Map<string, Purchase>();

	// cached holds, per scope, the number of the last purchase whose token
	// has been written to the token cache, and that token, as the
	// Authorization it is sent with.
	private readonly cached = new Map<string, { generation: number; credential?: string }>();

	// writing holds, per scope, the last purchase whose token a write to the
	// cache has started for, and that token. A store may let the token be
	// read before its write is over.
	private readonly writing = new Map<string, { generation: number; credential: string }>();

	// buying holds, per scope, a promise that resolves when the call buying
	// in the scope now is done with it.
	private readonly buying = new Map<string, Promise<void>>();

	private readonly now: () => number;

	constructor(options: ScopePurchasesOptions = {}) {
		this.now = options.now ?? Date.now;
	}

	// view returns the number of the purchase whose token the cache holds for
	// the scope, 0 before any. A call takes it just before the paying fetch
	// reads the cache, so it names the token the request is sent with, or an
	// older one.
	view(scope: PaymentScope): number {
		return this.cached.get(scopeKey(scope))?.generation ?? 0;
	}

	// claim makes the calling request the only one buying in the scope. It
	// waits for a purchase under way in the scope to end first, or until
	// signal aborts, which rejects with an abort error and leaves the other
	// call's claim alone. When it waited, the challenge the request got
	// may have expired meanwhile, and when a token newer than seen has been
	// bought, the request went out without it: either way claim throws
	// PurchasedMeanwhile instead, and the request is sent again. Otherwise
	// the request was sent with the last token bought, and when that token
	// is new and was never served and is not being served, claim throws
	// SellerRefusedTokenError. The returned function ends the claim; the
	// caller runs it once its payment and the paid retry are done, so the
	// token is in the cache by then.
	async claim(scope: PaymentScope, seen: number, signal?: AbortSignal): Promise<() => void> {
		const key = scopeKey(scope);
		let waited = false;
		for (let running = this.buying.get(key); running; running = this.buying.get(key)) {
			waited = true;
			await waitFor(running, signal);
		}
		const last = this.last.get(key);
		if (waited || (last?.generation ?? 0) !== seen) {
			throw new PurchasedMeanwhile();
		}
		if (last && !last.accepted && last.serving === 0) {
			const left = last.at + REFUSED_TOKEN_HOLD_MS - this.now();
			if (left > 0) {
				throw new SellerRefusedTokenError(Math.ceil(left / 60_000));
			}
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
		this.last.set(scopeKey(scope), { generation: this.generations, at: this.now(), serving: 0, accepted: false });
		return this.generations;
	}

	// accepted reports whether a response sent with the last token bought
	// for the scope has brought at least one chunk and ended.
	accepted(scope: PaymentScope): boolean {
		return this.last.get(scopeKey(scope))?.accepted ?? false;
	}

	// serving records a 2xx response sent with the token of the given
	// purchase. The caller ends the returned Serving when the stream ends. It
	// returns undefined, and records nothing, when a later token has been
	// bought since.
	serving(scope: PaymentScope, generation: number | undefined): Serving | undefined {
		const last = this.last.get(scopeKey(scope));
		if (!last || generation === undefined || last.generation !== generation) {
			return undefined;
		}
		last.serving++;
		let ended = false;
		return {
			end: (completed) => {
				if (ended) {
					return;
				}
				ended = true;
				last.serving--;
				if (completed) {
					last.accepted = true;
				}
			},
		};
	}

	// storing records that the write of the given purchase's token to the
	// cache starts. credential is the token, as the Authorization it is sent
	// with.
	storing(scope: PaymentScope, generation: number, credential: string): void {
		this.writing.set(scopeKey(scope), { generation, credential });
	}

	// stored records that the write of the given purchase's token to the
	// cache is over. credential is the token, as the Authorization it is sent
	// with.
	stored(scope: PaymentScope, generation: number, credential?: string): void {
		this.cached.set(scopeKey(scope), { generation, credential });
	}

	// sentWith returns the number of the purchase that bought credential, a
	// token just read from the cache, or undefined when it is neither the
	// last token stored in the scope nor the last one being written.
	sentWith(scope: PaymentScope, credential: string): number | undefined {
		const key = scopeKey(scope);
		for (const last of [this.writing.get(key), this.cached.get(key)]) {
			if (last?.credential === credential) {
				return last.generation;
			}
		}
		return undefined;
	}
}
