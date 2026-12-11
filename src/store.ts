// Durable local state for the extension: the paid L402 token cache and the
// payment receipt ledger. Both live under the pi-402 data directory
// (PI402_DATA_DIR, defaulting to ~/.pi402), so paid bundles survive process
// restarts instead of being re-purchased, and every settled payment leaves an
// auditable record. Both files are shared by concurrent pi sessions, so every
// operation reads fresh and writes without clobbering another session's
// state.

import { randomUUID } from "node:crypto";
import { appendFile, chmod, mkdir, open, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type {
	CachedCredential,
	CachedToken,
	ClientReceipt,
	CredentialStore,
	TokenStore,
} from "@lightninglabs/aperture-client";

// dataDir resolves the directory durable state lives in. The directory is
// created lazily by the stores on first write.
export function dataDir(): string {
	return process.env.PI402_DATA_DIR ?? join(homedir(), ".pi402");
}

// tokenStoreState is the JSON serialization of the token store file.
interface TokenStoreState {
	version: 1;
	tokens: Record<string, CachedToken>;
}

// isExpired reports whether a cached token is past its expiry. An empty
// expiry means the challenge carried none, so the token does not expire; a
// non-empty expiry that fails to parse counts as expired, since an immortal
// bearer credential is the wrong failure mode for garbage input.
function isExpired(token: CachedToken): boolean {
	if (!token.expiresAt) {
		return false;
	}
	const expiresMs = new Date(token.expiresAt).getTime();
	return Number.isNaN(expiresMs) || Date.now() > expiresMs;
}

// FileTokenStore is a TokenStore backed by a JSON file. A cached token is a
// live bearer credential for the bundle's unspent balance (macaroon plus
// preimage), so the file is written with owner-only permissions and replaced
// atomically: a crash mid-write must not corrupt the previous state.
//
// The file is shared by concurrent sessions: reads are always fresh, and a
// write re-reads the file and merges before rewriting, so one session's paid
// token cannot be clobbered by another session persisting its own. The
// read-merge-write is not atomic across processes; two puts racing in the
// same instant can still lose one token, a window that is tiny and whose
// worst case is re-purchasing one bundle.
export class FileTokenStore implements TokenStore {
	private readonly path: string;

	constructor(path: string) {
		this.path = path;
	}

	// readState reads and parses the state file fresh, dropping expired
	// entries. A missing file is a fresh start. A corrupt file is set aside
	// for postmortem rather than deleted, and the read yields empty: a
	// broken cache must never block payments, the worst case is
	// re-purchasing a bundle.
	private async readState(): Promise<Map<string, CachedToken>> {
		let raw: string;
		try {
			raw = await readFile(this.path, "utf8");
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code === "ENOENT") {
				return new Map();
			}
			// Any other read failure propagates. It is tempting to treat
			// this like corruption and yield empty, but the two are not
			// alike: a corrupt file has nothing left to lose, whereas an
			// intact file that merely failed to open still holds every
			// other session's paid tokens, and put() rewrites the file
			// from whatever this returns. Yielding empty here would let
			// one transient read error replace the whole file with a
			// single token. get() absorbs the throw instead, so a
			// failed read still cannot block a payment.
			throw err;
		}

		try {
			const state = JSON.parse(raw) as TokenStoreState;
			const tokens = new Map<string, CachedToken>();
			for (const [key, token] of Object.entries(state.tokens ?? {})) {
				if (token && typeof token === "object" && !isExpired(token)) {
					tokens.set(key, token);
				}
			}
			return tokens;
		} catch {
			// Quarantining a paid-token file is worth a loud line: the
			// bounded cost is re-purchasing whatever bundles it held.
			console.warn(`pi-402: token store ${this.path} is corrupt, setting it aside`);
			try {
				await rename(this.path, `${this.path}.${Date.now()}.corrupt`);
			} catch {
				// Another session already set it aside; losing that race
				// is fine.
			}
			return new Map();
		}
	}

	async get(key: string): Promise<CachedToken | null> {
		// A read that fails here means we cannot tell whether a paid token
		// exists, which is a reason to buy one, not a reason to fail the
		// request: a broken cache must never block a payment. The worst
		// case is re-purchasing a bundle.
		let tokens: Map<string, CachedToken>;
		try {
			tokens = await this.readState();
		} catch (err) {
			console.warn(`pi-402: token store ${this.path} is unreadable, continuing without it:`, err);
			return null;
		}

		return tokens.get(key) ?? null;
	}

	async put(key: string, token: CachedToken): Promise<void> {
		// Merge on write: re-read the file so tokens persisted by other
		// sessions since our last read survive this rewrite. Expired
		// entries fall out here, so the file cannot grow without bound.
		const tokens = await this.readState();
		tokens.set(key, token);

		const state: TokenStoreState = {
			version: 1,
			tokens: Object.fromEntries(tokens),
		};
		await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });

		// The tmp name is unique per write, so concurrent sessions cannot
		// truncate each other's in-flight tmp file before the rename.
		const tmpPath = `${this.path}.${process.pid}.${randomUUID()}.tmp`;
		await writeFile(tmpPath, JSON.stringify(state, null, "\t"), { mode: 0o600 });
		await rename(tmpPath, this.path);
	}
}

// credentialStoreState is the JSON serialization of the credential store file.
interface CredentialStoreState {
	version: 1;
	credentials: Record<string, CachedCredential>;
}

// isCredentialExpired reports whether a cached credential is past its expiry.
// The rule matches the token store's: no expiry means the challenge carried
// none, and an expiry that fails to parse counts as expired rather than
// immortal.
function isCredentialExpired(credential: CachedCredential): boolean {
	if (!credential.expiresAt) {
		return false;
	}
	const expiresMs = Date.parse(credential.expiresAt);
	return Number.isNaN(expiresMs) || Date.now() > expiresMs;
}

// FileCredentialStore is a CredentialStore backed by a JSON file, the Payment
// scheme's counterpart to FileTokenStore.
//
// What it protects against is narrow but expensive: the paid retry throws
// after the money moved, the caller retries, and without the credential on
// disk the client fetches a fresh challenge and pays for the same thing a
// second time. A stored credential turns that into at worst one refused
// request. It holds an Authorization header for a settled payment, so the
// file gets the same owner-only permissions and atomic replacement the token
// store gets.
//
// The concurrency story also matches the token store's, and is worth
// restating here because parallel model calls make racing puts likely: the
// file is shared by concurrent sessions, reads are always fresh, and a write
// re-reads and merges before rewriting, so one session's paid credential is
// not clobbered by another persisting its own. The read-merge-write is not
// atomic, though, across processes or across concurrent puts within one, so
// two writes racing in the same instant can still lose a credential. That
// window is tiny, and its worst case is bounded: the retry the lost
// credential would have served re-purchases one request's worth.
export class FileCredentialStore implements CredentialStore {
	private readonly path: string;

	constructor(path: string) {
		this.path = path;
	}

	// readState reads and parses the state file fresh, dropping expired
	// entries. The failure handling matches FileTokenStore for the same
	// reasons: a missing file is a fresh start, a corrupt file is set aside
	// rather than deleted, and any other read failure propagates so that one
	// transient error cannot rewrite the file down to a single entry.
	private async readState(): Promise<Map<string, CachedCredential>> {
		let raw: string;
		try {
			raw = await readFile(this.path, "utf8");
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code === "ENOENT") {
				return new Map();
			}
			throw err;
		}

		try {
			const state = JSON.parse(raw) as CredentialStoreState;
			const credentials = new Map<string, CachedCredential>();
			for (const [key, credential] of Object.entries(state.credentials ?? {})) {
				if (
					credential &&
					typeof credential === "object" &&
					typeof credential.authorization === "string" &&
					!isCredentialExpired(credential)
				) {
					credentials.set(key, credential);
				}
			}
			return credentials;
		} catch {
			console.warn(`pi-402: credential store ${this.path} is corrupt, setting it aside`);
			try {
				await rename(this.path, `${this.path}.${Date.now()}.corrupt`);
			} catch {
				// Another session already set it aside; losing that race is
				// fine.
			}
			return new Map();
		}
	}

	// write replaces the file with the given entries, merging happening in the
	// callers so that put and delete share one atomic rewrite.
	private async write(credentials: Map<string, CachedCredential>): Promise<void> {
		const state: CredentialStoreState = {
			version: 1,
			credentials: Object.fromEntries(credentials),
		};
		await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });

		const tmpPath = `${this.path}.${process.pid}.${randomUUID()}.tmp`;
		await writeFile(tmpPath, JSON.stringify(state, null, "\t"), { mode: 0o600 });
		await rename(tmpPath, this.path);
	}

	async get(key: string): Promise<CachedCredential | null> {
		// An unreadable store is a reason to buy, not a reason to fail: the
		// worst case is re-purchasing one credential, which is exactly where
		// the caller would be with no store at all.
		try {
			return (await this.readState()).get(key) ?? null;
		} catch (err) {
			console.warn(`pi-402: credential store ${this.path} is unreadable, continuing without it:`, err);
			return null;
		}
	}

	async put(key: string, credential: CachedCredential): Promise<void> {
		const credentials = await this.readState();
		credentials.set(key, credential);
		await this.write(credentials);
	}

	async delete(key: string): Promise<void> {
		// A delete means the server refused this credential, so dropping it
		// matters more than preserving it. An unreadable store leaves nothing
		// to delete from, and throwing here would fail a request whose
		// credential is already known bad.
		let credentials: Map<string, CachedCredential>;
		try {
			credentials = await this.readState();
		} catch (err) {
			console.warn(`pi-402: credential store ${this.path} is unreadable, cannot drop ${key}:`, err);
			return;
		}

		if (!credentials.delete(key)) {
			return;
		}
		await this.write(credentials);
	}
}

// ReceiptRecord is one line of the receipt ledger: the client receipt from the
// buyer loop, stamped with the model the payment bought inference for.
export interface ReceiptRecord extends ClientReceipt {
	model?: string;
	// reconciled marks a receipt written from the wallet's send history for a
	// payment whose preimage wait gave up. Two sessions can both write one
	// for the same payment, so it counts only when no other receipt for its
	// payment hash comes first, and never next to the buyer loop's own.
	reconciled?: true;
	// attempt names the pending line a reconciled receipt settles. The buyer
	// loop's own receipt has none and settles the newest open attempt for
	// its payment hash, which is the send it just made.
	attempt?: string;
}

// PendingPaymentRecord is a ledger line written just before a payment is
// dispatched. Until a receipt or an outcome line for its attempt follows it,
// the payment has no known outcome: it may still settle. A receipt line has
// no status field, which is how the two are told apart.
export interface PendingPaymentRecord {
	status: "pending";
	paymentHash: string;
	// attempt is a random id for this send. The same invoice can be sent
	// again, so an outcome line names the attempt it ends, and a new pending
	// line is always a new attempt.
	attempt: string;
	// amountSat is the amount the seller stated; paidSat is the wallet's
	// quoted total outflow, fees included, and is what the daily cap counts.
	amountSat: number;
	paidSat: number;
	invoice: string;
	timestamp: string;
	// origin and model name the seller and the wire model the payment was
	// for. A payment without them holds off payments for every model.
	origin?: string;
	model?: string;
	// pid is the process that dispatched the payment, so another session can
	// tell a payment that is still being waited on from one left behind.
	pid: number;
	// wallet names the wallet that sent it (network and wallet directory, or
	// the gateway address), so a session on another wallet sharing the
	// ledger does not take its own empty history for this payment's outcome.
	wallet?: string;
}

// PaymentOutcomeRecord is a later line about a pending payment. "failed"
// means the wallet reported the send failed, or does not know it, so nothing
// reached the seller, and ends the payment without a receipt. "forgotten"
// means the user cleared it by hand: it no longer holds off payments, and its
// amount still counts toward its day. "abandoned" means the process that sent
// it stopped waiting for it, so other sessions need not wait either.
export interface PaymentOutcomeRecord {
	status: "failed" | "forgotten" | "abandoned";
	paymentHash: string;
	attempt: string;
	timestamp: string;
	reason?: string;
}

// OpenPayment is a pending payment with no receipt and no failure.
export interface OpenPayment {
	record: PendingPaymentRecord;
	forgotten: boolean;
	abandoned: boolean;
}

// LedgerView is the ledger read as payments: the settled receipts, oldest
// first, and the payments whose outcome is not known.
export interface LedgerView {
	receipts: ReceiptRecord[];
	open: OpenPayment[];
}

// receiptPaidSat extracts the paid amount of a receipt: the payer-reported
// outflow (paidSat, fees included) when usable, the invoice face value as
// the fallback, zero otherwise. A paidSat of zero is usable: it records a
// payment that credit already held by the swap server covered, with nothing
// leaving the wallet. Only finite, non-negative numbers count: one
// non-numeric string in a shared file would NaN-poison the day total (NaN
// loses every cap comparison, silently disabling the daily ceiling), and a
// negative value would subtract from it, eroding the cap the same way.
export function receiptPaidSat(receipt: { paidSat?: unknown; amountSat?: unknown }): number {
	const paid = satValue(receipt.paidSat);
	if (paid !== undefined && paid >= 0) {
		return paid;
	}
	const amount = satValue(receipt.amountSat);
	return amount !== undefined && amount > 0 ? amount : 0;
}

// satValue reads a sat amount written as a number or a numeric string. A
// blank string is missing, not zero.
function satValue(value: unknown): number | undefined {
	if (typeof value === "string" && value.trim() === "") {
		return undefined;
	}
	if (typeof value !== "number" && typeof value !== "string") {
		return undefined;
	}
	const sat = Number(value);
	return Number.isFinite(sat) ? sat : undefined;
}

// FileReceiptLog is an append-only newline-delimited JSON ledger of settled
// payments, and of payments that were dispatched before their outcome was
// known (PendingPaymentRecord, PaymentOutcomeRecord). Appends are single
// writes of one line, so concurrent sessions interleave whole records rather
// than corrupting each other.
export class FileReceiptLog {
	private readonly path: string;

	constructor(path: string) {
		this.path = path;
	}

	async store(receipt: ReceiptRecord): Promise<void> {
		await this.append(receipt);
	}

	// storePending records a payment that is about to be dispatched. It must
	// succeed before the send goes out.
	async storePending(record: PendingPaymentRecord): Promise<void> {
		await this.append(record);
	}

	// storeOutcome ends a pending payment without a receipt.
	async storeOutcome(record: PaymentOutcomeRecord): Promise<void> {
		await this.append(record);
	}

	private async append(line: ReceiptRecord | PendingPaymentRecord | PaymentOutcomeRecord): Promise<void> {
		await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
		// A crash mid-append leaves a last line with no newline. Appending
		// straight after it would join the two into one unreadable line and
		// lose this one too, so end the torn line first.
		const lead = (await this.endsTorn()) ? "\n" : "";
		await appendFile(this.path, `${lead}${JSON.stringify(line)}\n`, { mode: 0o600 });

		// appendFile's mode only applies when it creates the file; receipts
		// hold preimages and invoices, so tighten a pre-existing file too.
		await chmod(this.path, 0o600);
	}

	// endsTorn reports whether the ledger's last byte is something other than
	// a newline. A missing or empty file is not torn.
	private async endsTorn(): Promise<boolean> {
		let file: Awaited<ReturnType<typeof open>>;
		try {
			file = await open(this.path, "r");
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code === "ENOENT") {
				return false;
			}
			throw err;
		}
		try {
			const { size } = await file.stat();
			if (size === 0) {
				return false;
			}
			const last = Buffer.alloc(1);
			await file.read(last, 0, 1, size - 1);
			return last[0] !== 0x0a;
		} finally {
			await file.close();
		}
	}

	// readAll returns every settled receipt in the ledger, oldest first.
	async readAll(): Promise<ReceiptRecord[]> {
		return (await this.readLedger()).receipts;
	}

	// firstLineFor returns the oldest line of any kind (pending, outcome or
	// receipt) with this payment hash, or undefined when there is none. The
	// payer uses it to send each invoice at most once.
	async firstLineFor(paymentHash: string): Promise<{ status?: unknown; attempt?: unknown } | undefined> {
		const wanted = paymentHash.toLowerCase();
		return (await this.readLines()).find((line) => line.paymentHash.toLowerCase() === wanted);
	}

	// readLedger reads the ledger as payments. Each pending line is an
	// attempt, open until a receipt or failure for it follows; a "forgotten"
	// or "abandoned" line for it leaves it open but marked. An outcome line
	// names its attempt and touches no other, so a resend of the same invoice
	// is a payment of its own. A repeat of a pending line already seen is
	// skipped. A line with no attempt (the buyer loop's receipt) applies to
	// the newest attempt for its payment hash open at that point. A
	// reconciled receipt is dropped when another receipt for its payment hash
	// is kept, so a payment is counted once.
	async readLedger(): Promise<LedgerView> {
		const lines = await this.readLines();
		const buyerReceipts = new Set<string>();
		for (const line of lines) {
			const status = (line as { status?: unknown }).status;
			if (status === undefined && (line as ReceiptRecord).reconciled !== true) {
				buyerReceipts.add(line.paymentHash);
			}
		}

		const receipts: ReceiptRecord[] = [];
		const reconciled = new Set<string>();
		// open holds the attempts open at this point, oldest first; seen holds
		// every attempt read so far, ended or not.
		const open = new Map<string, OpenPayment>();
		const seen = new Set<string>();
		const attemptOf = (line: { paymentHash: string; attempt?: unknown }): string | undefined => {
			if (typeof line.attempt === "string") {
				return line.attempt;
			}
			let newest: string | undefined;
			for (const [attempt, payment] of open) {
				if (payment.record.paymentHash === line.paymentHash) {
					newest = attempt;
				}
			}
			return newest;
		};

		for (const [index, line] of lines.entries()) {
			const status = (line as { status?: unknown }).status;
			if (status === "pending") {
				// A pending line without an id has none to repeat, so its
				// place in the ledger serves as one.
				const id = (line as { attempt?: unknown }).attempt;
				const attempt = typeof id === "string" ? id : `line ${index}`;
				if (!seen.has(attempt)) {
					seen.add(attempt);
					open.set(attempt, { record: line as PendingPaymentRecord, forgotten: false, abandoned: false });
				}
				continue;
			}
			const attempt = attemptOf(line);
			const current = attempt === undefined ? undefined : open.get(attempt);
			if (status === undefined) {
				if (attempt !== undefined) {
					open.delete(attempt);
				}
				if ((line as ReceiptRecord).reconciled === true) {
					if (buyerReceipts.has(line.paymentHash) || reconciled.has(line.paymentHash)) {
						continue;
					}
					reconciled.add(line.paymentHash);
				}
				receipts.push(line as ReceiptRecord);
			} else if (status === "failed" && attempt !== undefined) {
				open.delete(attempt);
			} else if (status === "forgotten" && current) {
				current.forgotten = true;
			} else if (status === "abandoned" && current) {
				current.abandoned = true;
			}
			// A status this version does not know is skipped.
		}

		return { receipts, open: [...open.values()] };
	}

	// readLines returns every well-formed line in the ledger, oldest first. A
	// trailing partial line (a crash mid-append) and any line that parses to
	// something other than a receipt-shaped object are skipped rather than
	// poisoning the whole read; a spend total must never be derailed by one
	// bad line.
	private async readLines(): Promise<Array<ReceiptRecord | PendingPaymentRecord | PaymentOutcomeRecord>> {
		let raw: string;
		try {
			raw = await readFile(this.path, "utf8");
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code === "ENOENT") {
				return [];
			}
			throw err;
		}

		const records: Array<ReceiptRecord | PendingPaymentRecord | PaymentOutcomeRecord> = [];
		for (const line of raw.split("\n")) {
			if (!line.trim()) {
				continue;
			}
			try {
				const parsed = JSON.parse(line) as unknown;
				if (
					parsed !== null &&
					typeof parsed === "object" &&
					typeof (parsed as ReceiptRecord).paymentHash === "string" &&
					// The timestamp must be a string, not merely present.
					// Every reader slices it to get the day, and optional
					// chaining does not guard a non-nullish non-string:
					// (123)?.slice(0, 10) throws. One such line would make
					// spentTodaySat throw on every assertion, degrading the
					// daily cap to the in-memory counter for the rest of the
					// process.
					typeof (parsed as ReceiptRecord).timestamp === "string"
				) {
					records.push(parsed as ReceiptRecord);
				}
			} catch {
				// Skip unparseable lines; the ledger stays readable.
			}
		}
		return records;
	}

	// spentTodaySat sums the paid amounts of receipts recorded on the current
	// UTC calendar day, and of payments dispatched that day whose outcome is
	// not known, since they may still settle. The budget policy reads this on
	// every assertion, so concurrent sessions, and a restart, see each other's
	// spends.
	async spentTodaySat(now: Date = new Date()): Promise<number> {
		const day = now.toISOString().slice(0, 10);
		const { receipts, open } = await this.readLedger();

		let total = 0;
		for (const receipt of [...receipts, ...open.map((payment) => payment.record)]) {
			if (receipt.timestamp?.slice(0, 10) === day) {
				total += receiptPaidSat(receipt);
			}
		}
		return total;
	}
}
