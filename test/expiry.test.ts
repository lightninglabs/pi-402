import assert from "node:assert/strict";
import { test } from "node:test";
import {
	EXPIRY_NOTICE_HORIZON_BLOCKS,
	ExpiryMarker,
	type ExpirySnapshot,
	expiryHint,
	formatExpiryLines,
	formatExpiryMarker,
	formatExpiryNotice,
	readExpiry,
	summarizeExpiry,
} from "../src/expiry.ts";

const NOW = new Date("2026-12-11T12:00:00Z");

// snapshot builds a wallet with one live VTXO per expiry height, each of
// 1,000 sat, at the given tip and free-refresh window.
function snapshot(tipHeight: number, freeWindowBlocks: number | undefined, ...expiries: number[]): ExpirySnapshot {
	return {
		tipHeight,
		freeWindowBlocks,
		vtxos: expiries.map((batchExpiry) => ({ amountSat: 1_000, batchExpiry, status: "live" })),
	};
}

test("summarizeExpiry picks the earliest batch and adds up the sats in it", () => {
	const summary = summarizeExpiry({
		tipHeight: 1_000,
		freeWindowBlocks: 144,
		vtxos: [
			{ amountSat: 5_000, batchExpiry: 3_000, status: "live" },
			{ amountSat: 2_000, batchExpiry: 2_000, status: "live" },
			{ amountSat: 700, batchExpiry: 2_000, status: "pending_forfeit" },
		],
	});
	assert.deepEqual(summary, {
		expiryHeight: 2_000,
		expirySat: 2_700,
		blocksLeft: 1_000,
		window: "later",
		windowHeight: 1_856,
		notice: false,
	});
});

test("summarizeExpiry has nothing to say about an empty wallet or unusable heights", () => {
	assert.equal(summarizeExpiry(snapshot(1_000, 144)), undefined);
	assert.equal(summarizeExpiry(snapshot(1_000, 144, 0, -5, Number.NaN)), undefined);
});

test("summarizeExpiry leaves out a VTXO already leaving on chain", () => {
	const summary = summarizeExpiry({
		tipHeight: 1_000,
		freeWindowBlocks: 0,
		vtxos: [
			{ amountSat: 9_000, batchExpiry: 1_010, status: "unilateral_exit" },
			{ amountSat: 1_000, batchExpiry: 5_000, status: "live" },
		],
	});
	assert.equal(summary?.expiryHeight, 5_000);
	assert.equal(summary?.notice, false);
});

test("the notice shows from the horizon when the window opens later", () => {
	const horizon = EXPIRY_NOTICE_HORIZON_BLOCKS;
	const tip = 10_000;

	const outside = summarizeExpiry(snapshot(tip, 144, tip + horizon + 1));
	assert.equal(outside?.notice, false);

	const at = summarizeExpiry(snapshot(tip, 144, tip + horizon));
	assert.equal(at?.notice, true);
	assert.equal(at?.window, "later");
});

test("the notice shows from the window when the window opens first", () => {
	const window = EXPIRY_NOTICE_HORIZON_BLOCKS + 300;
	const tip = 10_000;

	const before = summarizeExpiry(snapshot(tip, window, tip + window + 1));
	assert.equal(before?.window, "later");
	assert.equal(before?.notice, false);

	const opened = summarizeExpiry(snapshot(tip, window, tip + window));
	assert.equal(opened?.window, "open");
	assert.equal(opened?.windowHeight, undefined);
	assert.equal(opened?.notice, true);
});

test("an explicit zero window is none, and an unknown one is not taken for none", () => {
	const tip = 10_000;
	for (const [size, state] of [
		[0, "none"],
		[undefined, "unknown"],
	] as const) {
		const near = summarizeExpiry(snapshot(tip, size, tip + 10));
		assert.equal(near?.window, state);
		assert.equal(near?.windowHeight, undefined);
		assert.equal(near?.notice, true);

		const past = summarizeExpiry(snapshot(tip, size, tip - 1));
		assert.equal(past?.window, state);
		assert.equal(past?.notice, true);

		const far = summarizeExpiry(snapshot(tip, size, tip + EXPIRY_NOTICE_HORIZON_BLOCKS + 1));
		assert.equal(far?.notice, false);
	}
});

test("a batch past its expiry height still shows the notice", () => {
	const summary = summarizeExpiry(snapshot(10_000, 144, 9_990));
	assert.equal(summary?.blocksLeft, -10);
	assert.equal(summary?.notice, true);
});

test("the horizon is a parameter", () => {
	assert.equal(summarizeExpiry(snapshot(1_000, 0, 1_100), 99)?.notice, false);
	assert.equal(summarizeExpiry(snapshot(1_000, 0, 1_100), 100)?.notice, true);
});

test("an open window wider than the expiry height shows no block number", () => {
	// Regtest heights: the window reaches back past block zero.
	const summary = summarizeExpiry(snapshot(300, 864, 500));
	assert.ok(summary);
	assert.equal(summary.window, "open");
	assert.deepEqual(formatExpiryLines(summary, NOW), [
		"  expires    1,000 sat at block 500, 2026-12-12 (in about 33 hours)",
		"  refresh    can start now, while Pi is open",
	]);
});

test("formatExpiryNotice says from about when the wallet can refresh, before the window opens", () => {
	// 288 blocks of window opens 144 blocks (a day) from now.
	const summary = summarizeExpiry(snapshot(10_000, 288, 10_432));
	assert.ok(summary);
	assert.equal(
		formatExpiryNotice(summary, NOW),
		"pi-402: 1,000 sat in your wallet reaches its batch expiry in about 3 days (block 10,432). The wallet " +
			"can refresh it on its own while Pi is running, from about 2026-12-12 (in about 24 hours). Open Pi " +
			"again then and keep it open until /wallet shows a later expiry.",
	);
});

test("formatExpiryNotice asks to keep Pi open inside the window", () => {
	const summary = summarizeExpiry(snapshot(10_000, 144, 10_036));
	assert.ok(summary);
	assert.equal(
		formatExpiryNotice(summary, NOW),
		"pi-402: 1,000 sat in your wallet reaches its batch expiry in about 6 hours (block 10,036). The wallet " +
			"can refresh it on its own while Pi is running. Leave Pi running and keep it open until /wallet " +
			"shows a later expiry.",
	);
});

test("formatExpiryNotice keeps the no-refresh claim for an explicit zero window", () => {
	const none = summarizeExpiry(snapshot(10_000, 0, 10_100));
	assert.ok(none);
	assert.match(formatExpiryNotice(none, NOW), /no free-refresh window, so the wallet does not refresh it/);

	const unknown = summarizeExpiry(snapshot(10_000, undefined, 10_100));
	assert.ok(unknown);
	const text = formatExpiryNotice(unknown, NOW);
	assert.match(text, /has not learned the operator's refresh window yet/);
	assert.doesNotMatch(text, /does not refresh/);
});

test("formatExpiryNotice says now for a batch at or past its height", () => {
	const summary = summarizeExpiry(snapshot(10_000, 144, 10_000));
	assert.ok(summary);
	assert.match(formatExpiryNotice(summary, NOW), /reaches its batch expiry now \(block 10,000\)/);
});

test("a batch one or two blocks out reads as about an hour, never zero hours", () => {
	for (const blocksLeft of [1, 2]) {
		const summary = summarizeExpiry(snapshot(10_000, 144, 10_000 + blocksLeft));
		assert.ok(summary);
		const text = formatExpiryNotice(summary, NOW);
		assert.match(text, /expiry in about 1 hour \(/);
		assert.doesNotMatch(text, /0 hours/);
	}
});

test("a batch past its height shows today's date, not a past one", () => {
	const summary = summarizeExpiry(snapshot(10_000, 144, 9_000));
	assert.ok(summary);
	assert.equal(formatExpiryLines(summary, NOW)[0], "  expires    1,000 sat at block 9,000, 2026-12-11 (now)");
});

test("formatExpiryLines shows the expiry and from about when the wallet can refresh", () => {
	const summary = summarizeExpiry(snapshot(10_000, 288, 14_320));
	assert.ok(summary);
	assert.deepEqual(formatExpiryLines(summary, NOW), [
		"  expires    1,000 sat at block 14,320, 2027-01-10 (in about 30 days)",
		"  refresh    from about block 14,032, 2027-01-08 (in about 28 days), while Pi is open",
	]);
	assert.equal(
		expiryHint(summary),
		"Open Pi again from about the refresh date and keep it open until the expires line shows a later block.",
	);
});

test("formatExpiryLines covers an open, unknown and absent window", () => {
	const open = summarizeExpiry(snapshot(10_000, 288, 10_100));
	assert.ok(open);
	assert.equal(formatExpiryLines(open, NOW)[1], "  refresh    can start now, while Pi is open");
	assert.equal(expiryHint(open), "Leave Pi running and keep it open until the expires line shows a later block.");

	const unknown = summarizeExpiry(snapshot(10_000, undefined, 10_100));
	assert.ok(unknown);
	assert.equal(
		formatExpiryLines(unknown, NOW)[1],
		"  refresh    the wallet has not learned the operator's refresh window yet",
	);
	assert.match(expiryHint(unknown), /has not learned the operator's refresh window yet/);

	const none = summarizeExpiry(snapshot(10_000, 0, 10_100));
	assert.ok(none);
	assert.equal(formatExpiryLines(none, NOW).length, 1);
	assert.match(expiryHint(none), /no free-refresh window/);
});

test("formatExpiryMarker names the earliest batch's rough date only when the notice applies", () => {
	const near = summarizeExpiry(snapshot(10_000, 144, 10_000 + EXPIRY_NOTICE_HORIZON_BLOCKS));
	assert.equal(formatExpiryMarker(near, NOW), "expires ~Dec 14");

	const far = summarizeExpiry(snapshot(10_000, 144, 10_000 + EXPIRY_NOTICE_HORIZON_BLOCKS + 1));
	assert.equal(formatExpiryMarker(far, NOW), undefined);
	assert.equal(formatExpiryMarker(undefined, NOW), undefined);

	const past = summarizeExpiry(snapshot(10_000, 144, 9_000));
	assert.equal(formatExpiryMarker(past, NOW), "expires ~Dec 11");
});

test("readExpiry tells a failed or stalled read from a wallet with nothing expiring", async () => {
	assert.deepEqual(await readExpiry(async () => snapshot(10_000, 144)), { summary: undefined });
	const read = await readExpiry(async () => snapshot(10_000, 144, 10_100));
	assert.equal(read?.summary?.expiryHeight, 10_100);

	assert.equal(
		await readExpiry(async () => {
			throw new Error("wallet actor not initialized");
		}),
		undefined,
	);
	assert.equal(
		await readExpiry(() => {
			throw new Error("thrown before a promise");
		}),
		undefined,
	);
	assert.equal(await readExpiry(async () => null as any), undefined);
	assert.equal(await readExpiry(() => new Promise(() => {}), 20), undefined);
});

test("ExpiryMarker changes only on a finished read that no later read overtook", async () => {
	let changes = 0;
	const marker = new ExpiryMarker(() => changes++);
	const near = { summary: summarizeExpiry(snapshot(10_000, 144, 10_100)) };
	const far = { summary: summarizeExpiry(snapshot(10_000, 144, 20_000)) };

	await marker.update(async () => near);
	assert.match(marker.current() ?? "", /^expires ~/);
	assert.equal(changes, 1);

	// A failed read and a read that throws change nothing.
	await marker.update(async () => undefined);
	await marker.update(async () => {
		throw new Error("gone");
	});
	assert.match(marker.current() ?? "", /^expires ~/);

	// The same marker again does not redraw.
	await marker.update(async () => near);
	assert.equal(changes, 1);

	// A slow read that a later one overtook is dropped.
	let finishSlow: (read: { summary: undefined }) => void = () => {};
	const slow = marker.update(
		() =>
			new Promise((resolve) => {
				finishSlow = resolve;
			}),
	);
	await marker.update(async () => near);
	finishSlow(far);
	await slow;
	assert.match(marker.current() ?? "", /^expires ~/);

	// A finished read with nothing near clears it.
	await marker.update(async () => far);
	assert.equal(marker.current(), undefined);
	assert.equal(changes, 2);
});
