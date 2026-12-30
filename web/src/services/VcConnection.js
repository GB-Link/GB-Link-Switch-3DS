/**
 * The 3DS as this page's Game Boy, through the ESP32 board: every transfer is one the page clocks and the board passes to the 3DS's
 * end of the cable (VcBoard.startXfer). The trade and battle code reach the 3DS through VcTrading's routines, which call exchange() and peek();
 * the GB-Link adapter's settings have nothing to set here. The UDS room owner fixes the seats: a 3DS joining the board's room is
 * Player 1, while a 3DS hosting the room the board joins is Player 2.
 */

// The board takes a game's generation from its title (the cartridge header's): any Gen 1 or Gen 2 Virtual Console game links
import { PHASE, RAW_MODE, RAW_POLL } from './VcWire.js?v=149';

const TITLES = { 1: 'POKEMON RED', 2: 'POKEMON_GLD' };

export class VcConnection {
    constructor(board) {
        this.board = board;
        this.isConnected = true;
        this.isNewFirmware = true;
        this.started = false;
        this.hosted = false;
        this.lastSent = 0xFE;
        this.phase = PHASE.DOWN;
    }

    /**
     * Starts the board's link for a game of generation `gen` (1 or 2), or with 0 for the generation of the 3DS's room, which the
     * board's 'state' event tells once it has joined it. With `log` the board reports what its link goes through. With `hostCommId`
     * the board instead opens a room with that id for the 3DS to join.
     */
    async start(gen, { log = false, hostCommId = null } = {}) {
        const hosting = hostCommId !== null && hostCommId !== undefined;
        if (hosting && !this.supportsHostRoom) {
            throw Object.assign(new Error('The board firmware cannot host a 3DS room. Update the board firmware.'), {
                code: 'host-room-unsupported',
            });
        }
        await this.board.startXfer({ title: TITLES[gen], log, hostCommId: hosting ? hostCommId : null });
        this.hosted = hosting;
        this.started = true;
    }

    /** True when the board can open a Virtual Console room for the 3DS to join. */
    get supportsHostRoom() {
        return Boolean(this.board?.supportsHostRoom);
    }

    /** True while this board owns the UDS room; the joined 3DS then plays Player 1. */
    get hostedByBoard() {
        return Boolean(this.hosted || this.board?.state?.hosting);
    }

    async stop() {
        if (!this.started) return;
        this.started = false;
        await this.board.stop().catch(() => {});
    }

    /** One transfer: resolves with the byte the 3DS's end shifted back. */
    async exchange(byte) {
        const { byte: reply, phase } = await this.board.xfer(byte);
        this.phase = phase;
        return reply;
    }

    /** True once the board takes this end's transfers for the table's blocks: the 3DS's side of the sync before them is over. */
    get atBlocks() {
        return this.phase === PHASE.PASS;
    }

    /** Raw post-table transfer: returns the 3DS byte and whether the board queued ours. */
    async exchangeRaw(byte) {
        return this.board.xfer(byte);
    }

    /** Queues a bounded raw batch; resolves with the number the board accepted. */
    async exchangeRawBatch(bytes) {
        const value = await this.board.raw(RAW_MODE.BATCH, bytes);
        if (!Number.isInteger(value) || value < 0 || value > bytes.length) {
            throw new Error(`The board returned an invalid raw batch count (${value}).`);
        }
        return value;
    }

    /** One atomic loader-wait step: a 3DS reply, a queued idle unit, or the pending count. */
    async rawPoll() {
        const value = await this.board.raw(RAW_MODE.POLL);
        if (!Number.isInteger(value) || value < 0) {
            throw new Error(`The board returned an invalid raw poll result (${value}).`);
        }
        if (value >= RAW_POLL.REPLY && value < RAW_POLL.QUEUED) {
            return { kind: 'reply', byte: value - RAW_POLL.REPLY };
        }
        if (value === RAW_POLL.QUEUED) return { kind: 'queued' };
        if (value === RAW_POLL.REFUSED) return { kind: 'refused' };
        if (value >= RAW_POLL.REPLY_QUEUED && value < RAW_POLL.REPLY_REFUSED) {
            return { kind: 'reply-queued', byte: value - RAW_POLL.REPLY_QUEUED };
        }
        if (value >= RAW_POLL.REPLY_REFUSED && value < RAW_POLL.REPLY_REFUSED + 0x100) {
            return { kind: 'reply-refused', byte: value - RAW_POLL.REPLY_REFUSED };
        }
        return { kind: 'waiting', outstanding: value };
    }

    /** Pops up to three of the 3DS's raw replies in one wrapper request. */
    async rawDrain() {
        const value = await this.board.raw(RAW_MODE.DRAIN);
        if (!Number.isInteger(value) || value < 0 || value > 0x03ffffff) {
            throw new Error(`The board returned an invalid raw drain result (${value}).`);
        }
        const count = value >>> 24;
        const replies = new Uint8Array(count);
        for (let i = 0; i < count; i++) replies[i] = (value >>> (16 - i * 8)) & 0xff;
        return replies;
    }

    async armRaw() {
        const result = await this.board.raw(1);
        if (result === 0x106) {
            throw Object.assign(new Error('The board firmware does not support the VC-side Gen 1 battle payload. Update the board firmware.'), { code: 'raw-unsupported' });
        }
        if (result !== 0) throw new Error(`The board could not arm the VC battle payload (error ${result}).`);
    }

    async rawOutstanding() {
        return this.board.raw(2);
    }

    /** One of the 3DS's raw-mode units, or null when none is waiting. */
    async rawReply() {
        const value = await this.board.raw(3);
        if (value === -1) return null;
        if (value < 0 || value > 0xff) throw new Error(`The board returned an invalid raw reply (${value}).`);
        return value;
    }

    /** Discards the loader's replies from the raw stream before a probe. */
    async clearRawReplies() {
        const result = await this.board.raw(4);
        if (result !== 0) throw new Error(`The board could not clear its raw replies (error ${result}).`);
    }

    async stopRaw() {
        const result = await this.board.raw(0);
        if (result !== 0) throw new Error(`The board could not stop the VC battle payload (error ${result}).`);
    }

    /** The 3DS's next unit without a transfer of this end's (VcBoard.peek). */
    peek(high, answer) {
        return this.board.peek(high, answer);
    }

    /** True when the 3DS's next block can be read before this end exchanges its own (VcBoard.ahead). */
    get readsAhead() {
        return Boolean(this.board?.readsAhead);
    }

    /** The 3DS's units of its next block, from the `from`th on; with `hold` the block waits for this end. */
    async ahead(from, hold) {
        const { phase, units } = await this.board.ahead(from, hold);
        this.phase = phase;
        return units;
    }

    async connect() {}

    async disconnect() {
        await this.stop();
        this.isConnected = false;
    }

    async writeByte(byte) { this.lastSent = byte; }
    async readByte() { return this.exchange(this.lastSent); }

    async setVoltage() { return true; }
    async setMode() { return true; }
    async setTimingConfig() { return true; }
    async setLed() { return true; }
    async drain() {}
    // The 3DS's game waits for this end's bytes: a slow network drops none of them
    setLinkPaced() {}
}
