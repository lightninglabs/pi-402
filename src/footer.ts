import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { ExpiryMarker } from "./expiry.ts";
import { formatFooter, type Pending } from "./usd.ts";
import type { WalletStatus } from "./wallet.ts";

// FOOTER_POLL_MS is how often the footer re-reads a balance that came back as
// zero, and FOOTER_POLL_ATTEMPTS bounds how many times it does. The embedded
// wallet reports ready before its first sync finishes, so a read taken right
// after unlock can see zero for a wallet that holds funds. Thirty seconds
// covers a normal sync; a wallet that is still empty after that is empty.
export const FOOTER_POLL_MS = 2_000;
export const FOOTER_POLL_ATTEMPTS = 15;

// refreshWhileEmpty re-reads the balance until it is non-zero, calling show on
// each read, and stops after the attempt bound. A failed read counts as an
// attempt and leaves the last footer in place. The first read is the caller's
// own, so this only covers the window after it.
export async function refreshWhileEmpty(
	read: () => Promise<number>,
	show: (balanceSat: number) => void,
	pollMs = FOOTER_POLL_MS,
	attempts = FOOTER_POLL_ATTEMPTS,
): Promise<void> {
	for (let i = 0; i < attempts; i++) {
		await new Promise<void>((resolve) => setTimeout(resolve, pollMs).unref());
		try {
			const balance = await read();
			show(balance);
			if (balance > 0) {
				return;
			}
		} catch {
			// Try again on the next tick.
		}
	}
}

// Footer holds everything the footer line shows and is the only thing that
// draws it. The balance reads, /wallet, /send, the dollar rate, the bundle
// bar and the expiry marker all go through it, so a redraw for one part
// never brings back an old value of another.
//
// ui returns the session's UI, if there is one yet. rate and bar return the
// dollar rate and the bundle bar as they stand, and are read on each draw.
export class Footer {
	readonly marker = new ExpiryMarker(() => this.draw());
	private balanceSat: number | undefined;
	private pending: Pending = { outSat: 0, inSat: 0 };
	private reads = 0;
	private shownRead = 0;
	private readonly ui: () => ExtensionUIContext | undefined;
	private readonly rate: () => number | undefined;
	private readonly bar: () => string | undefined;

	constructor(
		ui: () => ExtensionUIContext | undefined,
		rate: () => number | undefined = () => undefined,
		bar: () => string | undefined = () => undefined,
	) {
		this.ui = ui;
		this.rate = rate;
		this.bar = bar;
	}

	// beginRead numbers a balance read. Call it before the read starts, and
	// hand the number to show with the status the read returns.
	beginRead(): number {
		return ++this.reads;
	}

	// show stores a wallet status, the spendable balance and what is pending,
	// and draws. A status from a read that started before the one last shown
	// is older than what the footer has, and is ignored.
	show(status: Pick<WalletStatus, "spendableSat" | "outgoingSat" | "arrivingSat">, read: number): void {
		if (read < this.shownRead) {
			return;
		}
		this.shownRead = read;
		this.balanceSat = status.spendableSat;
		this.pending = { outSat: status.outgoingSat, inSat: status.arrivingSat };
		this.draw();
	}

	// draw redraws the footer from what it holds. It draws nothing before the
	// first status.
	draw(): void {
		if (this.balanceSat === undefined) {
			return;
		}
		this.ui()?.setStatus(
			"pi-402",
			formatFooter(this.balanceSat, this.rate(), this.pending, this.bar(), this.marker.current()),
		);
	}
}
