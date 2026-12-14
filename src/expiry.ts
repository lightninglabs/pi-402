import { formatSat } from "./format.ts";

// Each VTXO in the wallet sits in a batch with an expiry height. The wallet
// refreshes a VTXO into a new batch on its own, but only while it runs, and
// automatic refresh starts no earlier than the operator's free-refresh window:
// the last stretch of blocks before the batch expiry in which a refresh costs
// nothing. The wallet may start later than the window opens, at its own
// refresh target.
// The embedded wallet runs only while Pi does, so this module works out when
// someone has to have Pi open, and says so.

// EXPIRY_NOTICE_HORIZON_BLOCKS is how close to its batch expiry a VTXO has to
// be before the session-start notice names it, about three days of blocks.
// The notice also shows once the operator's free-refresh window has opened,
// whichever comes first.
export const EXPIRY_NOTICE_HORIZON_BLOCKS = 432;

// BLOCK_MINUTES is the average block interval used to turn a block count into
// a rough time. Blocks are not that regular, so every time shown from it is
// "about".
const BLOCK_MINUTES = 10;

// UNILATERAL_EXIT is the status of a VTXO already leaving on chain. Its batch
// expiry no longer calls for a refresh, so it is left out.
const UNILATERAL_EXIT = "unilateral_exit";

// ExpiringVtxo is one VTXO as the wallet's vtxos view lists it.
export interface ExpiringVtxo {
	amountSat: number;
	batchExpiry: number;
	status: string;
}

// ExpirySnapshot is what the wallet reports about expiry: the chain height it
// has seen, the operator's free-refresh window in blocks, and its VTXOs. The
// window is zero when the operator advertises none, and undefined while the
// wallet has not learned the operator's terms yet.
export interface ExpirySnapshot {
	tipHeight: number;
	freeWindowBlocks: number | undefined;
	vtxos: ExpiringVtxo[];
}

// WindowState is what is known about the free-refresh window of a batch:
// "unknown" before the wallet has learned the operator's terms, "none" when
// the operator advertises no window, "later" before it opens, and "open" once
// it has.
export type WindowState = "unknown" | "none" | "later" | "open";

// ExpirySummary describes the earliest batch expiry among the wallet's VTXOs.
export interface ExpirySummary {
	// expiryHeight is the earliest batch expiry, and expirySat the sats in
	// the VTXOs that expire at it.
	expiryHeight: number;
	expirySat: number;

	// blocksLeft is how many blocks remain until expiryHeight. It is zero or
	// less when the wallet has not yet processed a block past it.
	blocksLeft: number;

	// window is what is known about that batch's free-refresh window, and
	// windowHeight where it opens when it is "later". Once the window is open
	// no height is kept: with a window wider than the chain is tall, as on
	// regtest, it would be below zero.
	window: WindowState;
	windowHeight: number | undefined;

	// notice is true when the session-start notice should show: the window
	// has opened, or the expiry is within the notice horizon.
	notice: boolean;
}

// summarizeExpiry finds the earliest batch expiry among the snapshot's VTXOs
// and whether it calls for the session-start notice. It returns undefined
// when no VTXO has a usable expiry height.
export function summarizeExpiry(
	snapshot: ExpirySnapshot,
	horizonBlocks = EXPIRY_NOTICE_HORIZON_BLOCKS,
): ExpirySummary | undefined {
	const vtxos = snapshot.vtxos.filter(
		(v) => v.status !== UNILATERAL_EXIT && Number.isSafeInteger(v.batchExpiry) && v.batchExpiry > 0,
	);
	if (vtxos.length === 0) {
		return undefined;
	}

	const expiryHeight = Math.min(...vtxos.map((v) => v.batchExpiry));
	const expirySat = vtxos.filter((v) => v.batchExpiry === expiryHeight).reduce((sum, v) => sum + v.amountSat, 0);
	const blocksLeft = expiryHeight - snapshot.tipHeight;
	const size = snapshot.freeWindowBlocks;

	let window: WindowState;
	if (size === undefined) {
		window = "unknown";
	} else if (size <= 0) {
		window = "none";
	} else {
		window = blocksLeft <= size ? "open" : "later";
	}

	return {
		expiryHeight,
		expirySat,
		blocksLeft,
		window,
		windowHeight: window === "later" && size !== undefined ? expiryHeight - size : undefined,
		notice: window === "open" || blocksLeft <= horizonBlocks,
	};
}

// formatExpiryNotice is the session-start notice for a summary whose notice
// flag is set. The window opening is the earliest the wallet may start a
// refresh, not a promise that it starts then, so the notice points at the
// visible sign of a refresh instead: a later expiry on /wallet.
export function formatExpiryNotice(summary: ExpirySummary, now = new Date()): string {
	const what =
		`pi-402: ${formatSat(summary.expirySat)} sat in your wallet reaches its batch expiry ` +
		`${aboutIn(summary.blocksLeft)} (block ${formatSat(summary.expiryHeight)}).`;
	const keepOpen = "keep it open until /wallet shows a later expiry.";

	switch (summary.window) {
		case "none":
			return (
				`${what} The operator advertises no free-refresh window, so the wallet does not refresh it on ` +
				"its own. /wallet shows the date."
			);
		case "unknown":
			return `${what} The wallet has not learned the operator's refresh window yet. Open Pi often and ${keepOpen}`;
		case "open":
			return `${what} The wallet can refresh it on its own while Pi is running. Leave Pi running and ${keepOpen}`;
		case "later": {
			const opens = (summary.windowHeight ?? 0) - (summary.expiryHeight - summary.blocksLeft);
			return (
				`${what} The wallet can refresh it on its own while Pi is running, from about ` +
				`${dateIn(opens, now)}. Open Pi again then and ${keepOpen}`
			);
		}
	}
}

// formatExpiryLines is the expiry part of the /wallet report: when the
// earliest batch expires and what is known about when the wallet can refresh
// it. A refresh shows as a later block on the expires line.
export function formatExpiryLines(summary: ExpirySummary, now = new Date()): string[] {
	const tip = summary.expiryHeight - summary.blocksLeft;
	const lines = [
		`  expires    ${formatSat(summary.expirySat)} sat at block ${formatSat(summary.expiryHeight)}, ` +
			dateIn(summary.blocksLeft, now),
	];
	switch (summary.window) {
		case "unknown":
			lines.push("  refresh    the wallet has not learned the operator's refresh window yet");
			break;
		case "open":
			lines.push("  refresh    can start now, while Pi is open");
			break;
		case "later": {
			const at = summary.windowHeight ?? 0;
			lines.push(`  refresh    from about block ${formatSat(at)}, ${dateIn(at - tip, now)}, while Pi is open`);
			break;
		}
	}
	return lines;
}

// expiryHint is the advice the /wallet report ends with when the summary
// calls for the notice.
export function expiryHint(summary: ExpirySummary): string {
	const until = "keep it open until the expires line shows a later block.";
	switch (summary.window) {
		case "none":
			return "The operator advertises no free-refresh window, so the wallet does not refresh these funds on its own.";
		case "unknown":
			return `The wallet has not learned the operator's refresh window yet. Open Pi often and ${until}`;
		case "open":
			return `Leave Pi running and ${until}`;
		case "later":
			return `Open Pi again from about the refresh date and ${until}`;
	}
}

// formatExpiryMarker is the footer's short expiry marker, with the rough date
// of the earliest batch expiry, for a summary that calls for the notice. It
// is undefined otherwise, which clears the marker.
export function formatExpiryMarker(summary: ExpirySummary | undefined, now = new Date()): string | undefined {
	if (!summary?.notice) {
		return undefined;
	}
	const at = new Date(now.getTime() + Math.max(0, summary.blocksLeft) * BLOCK_MINUTES * 60_000);
	const day = at.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
	return `expires ~${day}`;
}

// EXPIRY_MARKER_POLL_MS is how often the footer marker is read again while
// Pi runs, besides each time the footer reads the balance. A block comes
// about every ten minutes, so a refresh shows within one or two polls.
export const EXPIRY_MARKER_POLL_MS = 10 * 60_000;

// EXPIRY_READ_TIMEOUT_MS bounds each expiry read for /wallet and the footer
// marker, which answer without it rather than wait.
export const EXPIRY_READ_TIMEOUT_MS = 3_000;

// ExpiryRead is a finished expiry read: the summary, or undefined when the
// wallet lists no VTXO with an expiry.
export interface ExpiryRead {
	summary: ExpirySummary | undefined;
}

// readExpiry reads and summarizes the wallet's expiry. It resolves undefined
// when the read fails or takes longer than timeoutMs, so a caller can tell a
// failed read, which says nothing, from a wallet with nothing expiring. It
// never throws.
export async function readExpiry(
	read: () => Promise<ExpirySnapshot>,
	timeoutMs = EXPIRY_READ_TIMEOUT_MS,
): Promise<ExpiryRead | undefined> {
	let timer: NodeJS.Timeout | undefined;
	const timeout = new Promise<undefined>((resolve) => {
		timer = setTimeout(() => resolve(undefined), timeoutMs);
	});
	try {
		const done = Promise.resolve()
			.then(read)
			.then((snapshot): ExpiryRead => ({ summary: summarizeExpiry(snapshot) }))
			.catch((err) => {
				logDebug("skipped an expiry read", err);
				return undefined;
			});
		return await Promise.race([done, timeout]);
	} finally {
		clearTimeout(timer);
	}
}

// ExpiryMarker is the footer's expiry marker, shared by every reader: the
// poller, /wallet and /send. Only a finished read sets or clears it, so a read
// that fails or stalls leaves it as it was. Reads are numbered, and a read
// that a later one has started after changes nothing when it finishes.
// onChange runs whenever the marker changes, to redraw the footer.
export class ExpiryMarker {
	private value: string | undefined;
	private reads = 0;
	private readonly onChange: () => void;

	constructor(onChange: () => void = () => {}) {
		this.onChange = onChange;
	}

	// current is the marker as last set, undefined for none.
	current(): string | undefined {
		return this.value;
	}

	// update runs one expiry read, records what it found, and resolves the
	// read for the caller's own use. It never throws.
	async update(read: () => Promise<ExpiryRead | undefined>): Promise<ExpiryRead | undefined> {
		const n = ++this.reads;
		const result = await read().catch(() => undefined);
		if (result === undefined || n !== this.reads) {
			return result;
		}
		const marker = formatExpiryMarker(result.summary);
		if (marker !== this.value) {
			this.value = marker;
			try {
				this.onChange();
			} catch {
				// A stale session's footer is not worth failing over.
			}
		}
		return result;
	}
}

// noticeExpiry shows the session-start notice when the wallet's earliest
// batch expiry calls for it, and resolves true when the wallet listed VTXOs
// with an expiry to check. It is a convenience: it never throws, and a read
// that fails is logged at debug level and resolves false.
export async function noticeExpiry(
	read: () => Promise<ExpirySnapshot>,
	notify: (message: string, type: "warning") => void,
): Promise<boolean> {
	try {
		const summary = summarizeExpiry(await read());
		if (summary?.notice) {
			notify(formatExpiryNotice(summary), "warning");
		}
		return summary !== undefined;
	} catch (err) {
		logDebug("skipped the expiry check", err);
		return false;
	}
}

// logDebug writes to stderr only when PI402_DEBUG_LEVEL asks for debug or
// trace output, since anything written under Pi draws over its TUI.
function logDebug(message: string, err: unknown): void {
	if (/\b(debug|trace)\b/i.test(process.env.PI402_DEBUG_LEVEL ?? "")) {
		console.error(`[pi-402] ${message}:`, err);
	}
}

// parseTip reads the chain height and the operator's free-refresh window from
// a getInfo response: PascalCase from the WASM bridge, snake_case from the
// daemon gateway. The daemon sends no server info until it has learned the
// operator's terms, so the window is then undefined, not zero: zero means the
// operator advertises none. A missing or zero height throws, since nothing
// can be worked out without it.
export function parseTip(raw: any): { tipHeight: number; freeWindowBlocks: number | undefined } {
	const tipHeight = Number(raw?.BlockHeight ?? raw?.block_height ?? 0);
	if (!Number.isSafeInteger(tipHeight) || tipHeight <= 0) {
		throw new Error("the wallet reported no chain height yet");
	}
	const server = raw?.ServerInfo ?? raw?.server_info;
	if (server === null || typeof server !== "object") {
		return { tipHeight, freeWindowBlocks: undefined };
	}
	const window = Number(server.FreeRefreshWindowBlocks ?? server.free_refresh_window_blocks ?? 0);
	return {
		tipHeight,
		freeWindowBlocks: Number.isSafeInteger(window) && window >= 0 ? window : undefined,
	};
}

// parseVtxoList reads the list verb's vtxos view, in either casing, and the
// inventory's total. The gateway sends amounts as strings. A VTXO listed
// twice under one outpoint is kept once.
export function parseVtxoList(raw: any): { vtxos: ExpiringVtxo[]; total: number } {
	const inventory = raw?.VTXOs ?? raw?.vtxos;
	if (inventory === null || typeof inventory !== "object") {
		throw new Error("wallet list returned no vtxos view");
	}
	const rows = inventory.VTXOs ?? inventory.vtxos ?? [];
	if (!Array.isArray(rows)) {
		throw new Error("wallet list returned an unreadable vtxos view");
	}
	const seen = new Set<string>();
	const vtxos: ExpiringVtxo[] = [];
	for (const row of rows) {
		const outpoint = String(row?.Outpoint ?? row?.outpoint ?? "");
		if (outpoint !== "") {
			if (seen.has(outpoint)) {
				continue;
			}
			seen.add(outpoint);
		}
		vtxos.push({
			amountSat: Math.max(0, Number(row?.AmountSat ?? row?.amount_sat ?? 0)) || 0,
			batchExpiry: Number(row?.BatchExpiry ?? row?.batch_expiry ?? 0) || 0,
			status: String(row?.Status ?? row?.status ?? ""),
		});
	}
	const total = Number(inventory.Total ?? inventory.total ?? vtxos.length);
	return { vtxos, total: Number.isSafeInteger(total) && total >= 0 ? total : vtxos.length };
}

// aboutIn renders a block count as a rough time from now.
function aboutIn(blocks: number): string {
	if (blocks <= 0) {
		return "now";
	}
	const hours = (blocks * BLOCK_MINUTES) / 60;
	if (hours < 48) {
		const rounded = Math.max(1, Math.round(hours));
		return `in about ${rounded} hour${rounded === 1 ? "" : "s"}`;
	}
	return `in about ${Math.round(hours / 24)} days`;
}

// dateIn renders a block count as a rough calendar date, with the time from
// now beside it.
function dateIn(blocks: number, now: Date): string {
	const at = new Date(now.getTime() + Math.max(0, blocks) * BLOCK_MINUTES * 60_000);
	return `${at.toISOString().slice(0, 10)} (${aboutIn(blocks)})`;
}
