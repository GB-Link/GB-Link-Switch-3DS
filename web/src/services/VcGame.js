/**
 * A Game Boy Pokémon game's own link routines, as the clocking side of the cable runs them (Gen 1 and 2 share them). The ESP32
 * board's 3DS wire stands in for the 3DS's game as the other Game Boy and expects the bytes, counts and pace of a real game here:
 * the trade and battle code reaches the 3DS through these, and a phase that runs them differently loses the 3DS.
 *
 * The cable's lag is kept: a game sets the byte for its next transfer, and the serial interrupt loads it into the shift register
 * once the transfer before has finished, so every byte goes out one transfer after it was set.
 */

import { sleep, setTimer, clearTimer } from './Timers.js?v=153';

const FRAME_MS = 1000 * 70224 / 4194304;
// After its blocks a game draws the trade screen or starts the battle before it syncs again; the board takes such a pause for the
// end of the blocks
const AFTER_BLOCKS_MS = 1000;
// The other game's side of a sync outlasts ours: a Virtual Console game goes on sending its value for 26 frames after it has ours
// (WaitLinkTransfer), and takes any value in the range that comes meanwhile as the last word of this sync. Ours stops 10 frames after
// it has theirs. The next sync, or a look at the other game's next value, waits until those frames are over.
const SYNC_TAIL_MS = 26 * FRAME_MS;
// What tells that the other game's side of a sync is over (afterSync): it answers this many exchanges, over this long, with something
// else than its value; nothing of it comes for a while; or its value goes on past any sync's end, as the next one's
const TAIL_OTHERS = 3;
const TAIL_OTHERS_MS = 100;
const TAIL_QUIET_MS = 250;
const TAIL_VALUES = 30;
const TAIL_BUSY_MS = 2500;
const NO_DATA = 0xFE;
const PREAMBLE = 0xFD;
// How often the board is asked for the other game's waiting unit: once it has answered one, the next comes at the other game's pace
const PEEK_MS = 50;
const PEEK_AGAIN_MS = 5;
// How often the board is asked for the other game's block, and, while this end's is not there yet, that the block is still on: the
// board takes 400 ms with nothing for its end
const AHEAD_MS = 15;
const HOLD_MS = 100;
// A game waits 0.68 s for a byte of a block. Then it takes the last one it received again, and from there on it reads this end's units
// one later, at every table that follows (Serial_ExchangeByte, wLinkByteTimeout). Ahead of a block's FD it skips such a byte, unless the
// last one was an FD itself. So a block that waits has these ahead of it, which the games skip. In turn, and the FE first: the board takes
// a repeated byte for a retry, and the block before ends in 00.
const FILLERS = [NO_DATA, 0x00];
// How long the other game gets to begin its block before a filler more goes out, and how many more there is room for
const FILL_MS = 250;
const FILL_SPARE = 2;
// A mail block has no FD to wait for: units of its opening run keep it waiting, and as many go from the empty end of its patch set
const MAIL_KEEP_MS = 450;
const MAIL_KEEPS = 90;
// The last units of a block that the other game sends only once it has this end's: padding (uds-wire.c UDS_WIRE_BURST_SLACK)
const BURST_SLACK = 3;
// Past every block: a request that only keeps the block waiting
const NO_UNITS = 0xFFFF;
// What the board found (VcWire.js PEEK, uds-wire.h enum UDSWirePeek)
const LEFT = 0;
const ANSWERED = 1;
const WAITING = 2;
const BUSY = 4;
// No sync's range: the board answers a unit of any value
const NO_RANGE = 0x10;

export class VcGame {
    /**
     * exchange(byte) => Promise<reply>: one transfer on the cable.
     * stopped() => true once the session is over: every routine then returns at its next transfer.
     * look(high, answer) => Promise<{result, unit}>: the board's look at the other game's next unit (VcBoard.peek).
     * ahead(from, hold) => Promise<units>: the board's look at the other game's next block (VcBoard.ahead); null without one.
     * atBlocks() => true once the board takes the transfers for the blocks (VcConnection.atBlocks).
     */
    constructor(exchange, { stopped = () => false, look = null, ahead = null, atBlocks = () => true } = {}) {
        this.exchange = exchange;
        this.stopped = stopped;
        this.lookUnit = look;
        this.aheadUnits = ahead;
        this.atBlocks = atBlocks;
        this.holdTimer = null;
        this.held = false;
        this.run = null;           // the replies to a mail block's opening run, once it has gone out
        this.mailStarter = null;   // the opening run's byte, while this end's mail block is waited for
        this.kept = 0;             // units more in that run, to keep the other game waiting
        this.keeping = null;
        this.shift = NO_DATA;      // what the next transfer shifts out (rSB)
        this.received = 0x00;      // the last byte received (hSerialReceive)
        this.lastAt = 0;
        this.syncEndAt = 0;
        this.syncHigh = null;      // the last sync's range, until the other game's side of it is known to be over
        this.afterBlocks = false;
    }

    _check() {
        if (this.stopped()) throw Object.assign(new Error('Stopped'), { isStop: true });
    }

    /** One transfer: the byte set before goes out now, `next` goes out with the next one. */
    async transfer(next) {
        this._check();
        const reply = await this.exchange(this.shift);
        this.shift = next & 0xFF;
        this.received = reply;
        this.lastAt = performance.now();
        return reply;
    }

    /** Waits for the next frame (DelayFrame): a game's syncs and menus send at most one byte a frame. */
    async frame() {
        const wait = this.lastAt + FRAME_MS - performance.now();
        if (wait > 0) await sleep(wait);
        this._check();
    }

    async frames(n) {
        for (let i = 0; i < n; i++) await this.frame();
    }

    /**
     * Waits until the other game's side of the last sync is over, and answers its units meanwhile. This end's value can reach it late,
     * and its own then still comes once this end's sync and SYNC_TAIL_MS are over: left on the board it would pass for the game's next
     * value. A next value taken here is not lost: the game repeats it until it has this end's.
     */
    async afterSync() {
        const high = this.syncHigh;
        this.syncHigh = null;
        const due = this.syncEndAt + SYNC_TAIL_MS;
        if (high === null || !this.lookUnit) {
            const wait = due - performance.now();
            if (wait > 0) await sleep(wait);
            this._check();
            return;
        }
        let zero = false;
        let others = 0;
        let values = 0;
        let firstValueAt = 0;
        let lastValueAt = performance.now();
        let lastUnitAt = lastValueAt;
        for (;;) {
            this._check();
            const { result, unit } = await this.lookUnit(NO_RANGE, true);
            const now = performance.now();
            if (result === LEFT) return; // a block's FD
            if (result === ANSWERED || result === BUSY) lastUnitAt = now;
            if (result === ANSWERED) {
                if ((unit & 0xF0) === high) {
                    if (values++ === 0) firstValueAt = now;
                    lastValueAt = now;
                    others = 0;
                } else {
                    others++;
                    zero ||= unit === 0x00;
                }
            }
            if (now >= due) {
                // Its 00s follow its value (LinkDataReceived)
                if (zero || (others >= TAIL_OTHERS && now - lastValueAt >= TAIL_OTHERS_MS)) return;
                if (values >= TAIL_VALUES && now - firstValueAt >= TAIL_VALUES * FRAME_MS) return;
                if (now - lastUnitAt >= TAIL_QUIET_MS || now - due >= TAIL_BUSY_MS) return;
            }
            await sleep(result === ANSWERED ? PEEK_AGAIN_MS : FRAME_MS);
        }
    }

    /** No transfers for `ms` since the last one: a game's screen changes and its player's walks, which the board goes by. */
    async pause(ms) {
        const wait = this.lastAt + ms - performance.now();
        if (wait > 0) await sleep(wait);
        this._check();
    }

    /** Serial_ExchangeByte with other interrupts on (menus): an FE reply means no data, and the same byte goes again a frame later. */
    async exchangeByte(byte) {
        for (;;) {
            const reply = await this.transfer(byte);
            if (reply !== NO_DATA) return reply;
            await this.frame();
        }
    }

    /**
     * The receptionist's "connecting": the clocking side offers 01 every frame until the other side's 02 comes back. The wire
     * answers FF until the 3DS's session is up. Then the bytes that follow the handshake.
     */
    async role() {
        // These go to the shift register directly, without the lag
        for (;;) {
            this.shift = 0x01;
            const reply = await this.transfer(0x01);
            if (reply === 0x02) break;
            await this.frame();
        }
        this.shift = 0x00;
        for (let i = 0; i < 3; i++) {
            await this.frame();
            await this.transfer(0x00);
        }
    }

    /**
     * Serial_SyncAndExchangeNybble (LinkTransfer and LinkDataReceived): `high | ours` every frame until a reply in `high`'s range
     * has been seen (in the transfer after it), ten more, then ten 00. Returns the other side's nybble.
     */
    async syncNybble(high, ours) {
        if (this.afterBlocks) {
            this.afterBlocks = false;
            await this.pause(AFTER_BLOCKS_MS);
        }
        await this.afterSync();
        const value = high | (ours & 0x0F);
        let theirs = null;
        const look = () => {
            if ((this.received & 0xF0) === high) {
                theirs = this.received & 0x0F;
                this.received = 0x00;
            }
        };
        this.received = 0x00;
        for (;;) {
            look();
            await this.transfer(value);
            look();
            if (theirs !== null) break;
            await this.frame();
        }
        for (let i = 0; i < 10; i++) {
            await this.frame();
            look();
            await this.transfer(value);
            look();
        }
        for (let i = 0; i < 10; i++) {
            await this.frame();
            await this.transfer(0x00);
        }
        this.syncEndAt = performance.now();
        this.syncHigh = high;
        return theirs;
    }

    /**
     * The other game's value in a sync of `high`'s range, before this end sends its own: what its player chose in a menu or a battle.
     * The other game sends its unit of each exchange first, so its sync's first unit is on the board before this end has sent
     * anything; its other exchanges meanwhile (screens, a battle's menus) are answered so that it goes on. Resolves with the unit,
     * which stays on the board for the sync that follows, or with a block's FD when the other game has gone on to the table's blocks.
     * `values`: the only nybbles the other game can send here; another one is left from an earlier sync and only answered.
     */
    async peek(high, values = null) {
        await this.afterSync();
        for (;;) {
            this._check();
            const { result, unit } = await this.lookUnit(high, true);
            if (result === LEFT) {
                if (unit === PREAMBLE || !values || values.includes(unit & 0x0F)) return unit;
                await this.lookUnit(NO_RANGE, true);
            }
            await sleep(result === ANSWERED || result === LEFT ? PEEK_AGAIN_MS : PEEK_MS);
        }
    }

    /**
     * The other game's next unit without answering it, for up to `timeoutMs`: null when none came. A unit in `high`'s range or a
     * block's FD stays for what takes it; so does any other, which the other game waits on.
     */
    async look(high, timeoutMs) {
        await this.afterSync();
        const end = performance.now() + timeoutMs;
        for (;;) {
            this._check();
            const { result, unit } = await this.lookUnit(high, false);
            if (result === LEFT || result === WAITING) return unit;
            if (performance.now() >= end) return null;
            await sleep(PEEK_MS);
        }
    }

    /**
     * Gen 2's Link_EnsureSync (Serial_ExchangeSyncBytes): D0 | ours twice and the 00 after the buffer, a frame apart, the first reply
     * ignored, until a reply in the D range. Returns the other side's nybble.
     */
    async ensureSync(ours) {
        this.syncHigh = null;
        const value = 0xD0 | (ours & 0x0F);
        for (;;) {
            const replies = [];
            for (const byte of [value, value, 0x00]) {
                await this.frame();
                replies.push(await this.exchangeByte(byte));
            }
            for (const reply of replies.slice(1)) {
                if ((reply & 0xF0) === 0xD0) return reply & 0x0F;
            }
        }
    }

    /**
     * Gen 1's link menu (Serial_ExchangeLinkMenuSelection): `pick()` (D0 | cursor, plus 04 with A pressed), or nothing pressed here
     * (D0) while it gives null, twice and a 00, a frame apart. Resolves with the selection both games go with: the other game's when
     * its player pressed first, else ours. When ours pressed first, one extra choice transfer after the normal three-byte call covers
     * a 3DS whose own call is offset in the stream, without requiring the 3DS to echo the choice after it has left the menu.
     */
    async followLinkMenu(pick) {
        this.syncHigh = null;
        for (;;) {
            const ours = pick() ?? 0xD0;
            const replies = [];
            for (const byte of [ours, ours, 0x00]) {
                await this.frame();
                replies.push(ours & 0x0C ? await this.transfer(byte) : await this.exchangeByte(byte));
            }
            const theirs = replies.slice(1).find((reply) => (reply & 0xF0) === 0xD0);
            if (theirs === undefined || !((theirs | ours) & 0x0C)) continue;
            if (ours & 0x0C) {
                // transfer() has one byte of cable lag: this sets the skip byte,
                // and the final transfer below shifts out one more copy of ours.
                await this.frame();
                await this.transfer(ours);
            }
            await this.frames(2);
            await this.transfer(NO_DATA);
            return (ours & 0x0C) ? ours : theirs;
        }
    }

    /**
     * A block's opening byte, repeated as a game repeats it until the board is at the blocks. The other game's side of the last sync
     * outlasts ours, and until it is over the board can hold no block; an FD that comes back by then opens none.
     */
    async toBlocks() {
        this.syncHigh = null;
        do {
            await this.frame();
            await this.transfer(PREAMBLE);
        } while (!this.atBlocks());
    }

    /** At the table, its syncs done: the other game waits there until this end exchanges its first block, however long that takes. */
    async waitAtTable() {
        if (!this.aheadUnits) return;
        await this.toBlocks();
        this.hold();
    }

    /**
     * Serial_ExchangeBytes, with only the serial interrupt on (the blocks at the table): `data` goes out from its first byte, which
     * is sent again until an FD comes back; from then on every reply is stored, FE included. Returns data.length replies.
     */
    async exchangeBytes(data, onProgress = null) {
        this.syncHigh = null;
        await this.release();
        if (!this.atBlocks()) await this.toBlocks();
        const received = new Uint8Array(data.length);
        let ignoring = true;
        let at = 0;
        while (at < data.length) {
            const reply = await this.transfer(data[at]);
            if (ignoring) {
                if (reply === PREAMBLE) ignoring = false;
                continue;
            }
            received[at++] = reply;
            if (onProgress && (at & 0x1F) === 0) onProgress(at, data.length);
        }
        this.afterBlocks = true;
        return received;
    }

    /** Gen 2's mail block: every byte goes out and every reply is stored, from the first. `preamble`: the length of its opening run. */
    async exchangeAll(data, onProgress = null, preamble = 0) {
        this.syncHigh = null;
        await this.release();
        const begun = this.run;
        this.run = null;
        const received = begun ?? [];
        let end = data.length;
        for (; this.kept > 0 && data[end - 1] === 0x00; this.kept--) end--;
        this.kept = 0;
        for (let at = begun ? preamble : 0; at < end; at++) {
            received.push(await this.transfer(data[at]));
            if (onProgress && ((at + 1) & 0x1F) === 0) onProgress(at + 1, data.length);
        }
        this.afterBlocks = true;
        return Uint8Array.from(received);
    }

    /** Keeps the other game's block waiting on the board until this end exchanges its own. */
    hold() {
        if (!this.aheadUnits || this.holdTimer) return;
        this.held = true;
        this.holdTimer = setTimer(() => {
            if (this.stopped()) this._endHold();
            else if (this.mailStarter !== null && this._mailIsDue()) this.keeping ??= this._keepMail().catch(() => {}).finally(() => { this.keeping = null; });
            else if (performance.now() - this.lastAt >= HOLD_MS) this.aheadUnits(NO_UNITS, true).catch(() => {});
        }, HOLD_MS, { repeat: true });
    }

    _mailIsDue() {
        return this.kept < MAIL_KEEPS && performance.now() - this.lastAt >= MAIL_KEEP_MS;
    }

    async _keepMail(starter = this.mailStarter) {
        this.kept++;
        this.run.push(await this.transfer(starter));
    }

    _endHold() {
        clearTimer(this.holdTimer);
        this.holdTimer = null;
    }

    async release() {
        this._endHold();
        this.mailStarter = null;
        await this.keeping;
        if (!this.held) return;
        this.held = false;
        await this.aheadUnits(NO_UNITS, false);
    }

    /**
     * The other game's next block before this end exchanges its own: `length` bytes after its opening run of `starter`. The other game
     * sends its whole block but for the last units, which are padding, and then waits for this end's. `padding`: how many units it
     * still needs of the block before, once this end's last byte of that is out. A mail block's run is part of the block
     * (exchangeAll): it goes out once, and its replies are kept.
     */
    async blockAhead(starter, length, preamble, padding = 0) {
        const mail = starter !== PREAMBLE;
        const skipped = mail ? [starter, NO_DATA] : [PREAMBLE];
        let fillers = 0;
        const fill = async () => {
            if (fillers > 0 && fillers <= padding + FILL_SPARE) this.shift = FILLERS[(fillers - 1) % FILLERS.length];
            fillers++;
            await this.transfer(PREAMBLE);
        };
        this.hold();
        if (mail) {
            this.run = [];
            this.kept = 0;
            for (let i = 0; i < preamble; i++) this.run.push(await this.transfer(starter));
        } else {
            for (let i = 0; i <= padding; i++) await fill();
        }
        let units = [];
        for (;;) {
            this._check();
            units.push(...await this.aheadUnits(units.length, true));
            const all = mail ? [...this.run, ...units] : units;
            const run = all.indexOf(starter);
            let at = run;
            while (at >= 0 && at < all.length && skipped.includes(all[at])) at++;
            if (run >= 0 && all.length - at >= length - BURST_SLACK) {
                const out = new Uint8Array(length);
                out.set(all.slice(at, at + length));
                if (mail) this.mailStarter = starter;
                return out;
            }
            if (units.indexOf(starter) < 0 && performance.now() - this.lastAt >= (mail ? HOLD_MS : FILL_MS)) {
                if (mail) this.run.push(await this.transfer(starter));
                else await fill();
                units = [];
            } else if (mail && this._mailIsDue()) {
                await this._keepMail(starter);
                units = [];
            }
            await sleep(AHEAD_MS);
        }
    }

    /** A plain transfer of `byte` a frame after the last (the 00s the clocking side sends before the blocks). */
    async send(byte) {
        await this.frame();
        return this.transfer(byte);
    }

    /** Skips a run of `filler` at the start of a received block (the other side's preamble), then takes `length` bytes. */
    static afterPreamble(received, length, fillers = [PREAMBLE]) {
        let at = 0;
        while (at < received.length && fillers.includes(received[at])) at++;
        const out = new Uint8Array(length);
        out.set(received.subarray(at, at + length));
        return out;
    }
}

VcGame.NO_DATA = NO_DATA;
VcGame.NO_BYTE = 0x00;
VcGame.PREAMBLE = PREAMBLE;
