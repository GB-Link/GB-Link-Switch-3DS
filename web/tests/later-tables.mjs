// Tests for a synchronous trade's tables after the first; no hardware: node web/tests/run.mjs
//
// After a trade both games sit down again, and the other player's party is here already. The 3DS's block takes a while to come over the
// air: ours goes out once the whole of it is in, as at the first table, and the 3DS's comes out in place.

import { VcConnection } from '../src/services/VcConnection.js?v=149';
import { GSCTrading } from '../src/services/GSCTrading.js?v=149';
import { RBYTrading } from '../src/services/RBYTrading.js?v=149';
import { useVcForTrade } from '../src/services/VcTrading.js?v=149';
import { PHASE } from '../src/services/VcWire.js?v=149';

const FD = 0xFD;
const FE = 0xFE;
const ARRIVES_MS = 300;
const PADDING = 3; // the end of a block that the 3DS sends only once it has ours
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** A board at the blocks, and a 3DS whose block arrives over ARRIVES_MS. */
class FakeBoard {
    constructor(block) {
        this.block = block;
        this.readsAhead = true;
        this.from = performance.now();
        this.held = false;
        this.ours = null;
        this.whole = null; // the 3DS's block was all there when ours began
    }

    _arrived() {
        const part = Math.min(1, (performance.now() - this.from) / ARRIVES_MS);
        return Math.floor(part * (this.block.length - PADDING));
    }

    async xfer(byte) {
        await sleep(0);
        const phase = PHASE.PASS;
        if (this.ours) {
            this.ours.push(byte);
            return { byte: this.block[this.ours.length] ?? 0x00, phase };
        }
        // As the board does it, a block opens a little before its last units are in
        if (this.held || this._arrived() < this.block.length - 30) return { byte: FE, phase };
        this.whole = this._arrived() === this.block.length - PADDING;
        this.ours = [];
        return { byte: FD, phase };
    }

    async ahead(from, hold) {
        this.held = hold;
        return { phase: PHASE.PASS, units: Uint8Array.from(this.block.slice(from, Math.max(from, Math.min(from + 200, this._arrived())))) };
    }
}

export async function testLaterTables(check) {
    await Promise.all([[1, RBYTrading], [2, GSCTrading]].map(async ([gen, Trading]) => {
        const ws = { recvDict: {}, sendDict: {}, sendData() {}, sendGetData() {} };
        const session = new Trading({}, ws, () => {}, 'link', false, false, { language: 2 });
        const length = session.getSectionLength(1, true);
        const run = (first) => Uint8Array.from({ length }, (_, i) => 1 + ((first + i * 7) % 0xF0));
        const [theirs, ours] = [run(40), run(150)];
        const board = new FakeBoard([...new Array(6).fill(FD), ...theirs]);
        useVcForTrade(session, new VcConnection(board), gen, { prefersBuffered: false });
        check(!session.isBuffered, `Gen ${gen}: the trade is synchronous`);
        const got = await session.readSection(1, ours, true);
        const data = length - PADDING;
        check(board.whole === true, `Gen ${gen}, a later table: ours goes out once the whole of the 3DS's block is in`);
        check(got.length === length && got.slice(0, data).every((byte, i) => byte === theirs[i]), `Gen ${gen}, a later table: the 3DS's party in place`);
        const at = board.ours?.findIndex((byte) => byte !== FD) ?? -1;
        check(at >= 0 && ours.slice(0, data).every((byte, i) => board.ours[at + i] === byte), `Gen ${gen}, a later table: ours in place`);
        session.stopTrade = true;
    }));
}
