// Tests for a 3DS that waits at a block while this end's comes over the network; no hardware: node web/tests/run.mjs
//
// Its game takes the last byte it received again when a byte of a block takes longer than 0.68 s. That must not be a block's FD, and a
// mail block, which stores every byte, must not wait that long.

import { VcConnection } from '../src/services/VcConnection.js?v=149';
import { VcGame } from '../src/services/VcGame.js?v=149';
import { PHASE } from '../src/services/VcWire.js?v=149';

const FD = 0xFD;
const FE = 0xFE;
const TIMEOUT_MS = 684;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** A board at the blocks, and a 3DS that sends `block` once `ready(sent)` holds. */
class FakeBoard {
    constructor(block, ready) {
        this.block = block;
        this.ready = ready;
        this.readsAhead = true;
        this.sent = [];
        this.sentAt = [];
        this.served = 0;
    }

    async xfer(byte) {
        await sleep(0);
        this.sent.push(byte);
        this.sentAt.push(performance.now());
        const byteBack = this.block[0] !== FD && this.ready(this.sent) ? this.block[this.served++] ?? 0x00 : FE;
        return { byte: byteBack, phase: PHASE.PASS };
    }

    async ahead(from) {
        return { phase: PHASE.PASS, units: Uint8Array.from(this.ready(this.sent) ? this.block.slice(this.served + from, this.served + from + 200) : []) };
    }
}

const play = (board) => {
    const connection = new VcConnection(board);
    return new VcGame((byte) => connection.exchange(byte), { ahead: (from, hold) => connection.ahead(from, hold) });
};
const fixed = (length, first) => Array.from({ length }, (_, i) => 1 + ((first + i * 7) % 0xF0));
const same = (a, b) => a.length === b.length && a.every((byte, i) => byte === b[i]);

export async function testHeldBlock(check) {
    const theirs = fixed(60, 40);
    const block = [...new Array(6).fill(FD), ...theirs];
    const ahead = async (lastByte, padding, ready) => {
        const board = new FakeBoard(block, ready);
        const game = play(board);
        game.shift = lastByte;
        const got = await game.blockAhead(FD, theirs.length, 6, padding);
        await game.release();
        check(same([...got], theirs), `A held block after ${padding} units of padding: the 3DS's block in place`);
        check(board.sent.every((byte, i) => i === 0 || byte !== board.sent[i - 1]), 'A held block: no byte goes out twice in a row');
        check(game.shift === FD, "A held block: this end's own block opens with an FD");
        return board.sent;
    };
    const mail = async () => {
        const own = [...fixed(60, 90), ...new Array(30).fill(0x00)];
        const board = new FakeBoard([...new Array(5).fill(0x20), ...fixed(90, 10)], (sent) => sent.length >= 5);
        const game = play(board);
        game.shift = 0x20;
        await game.blockAhead(0x20, 85, 5);
        await sleep(1500);
        await game.exchangeAll(Uint8Array.from([...new Array(5).fill(0x20), ...own]), null, 5);
        const at = board.sent.findIndex((byte) => byte !== 0x20);
        const gaps = board.sentAt.slice(1).map((time, i) => time - board.sentAt[i]);
        check(at > 5 && Math.max(...gaps) < TIMEOUT_MS - 100, `A held mail block: the 3DS is kept waiting (${at} units, ${Math.round(Math.max(...gaps))} ms apart at most)`);
        check(same(board.sent.slice(at, at + 60), own.slice(0, 60)), 'A held mail block: ours in place');
        check(board.sent.length === 95, `A held mail block: as long as it was (${board.sent.length})`);
    };
    const [list, party, slow, late] = await Promise.all([
        ahead(0x42, 3, (sent) => sent.length >= 4),
        ahead(0x00, 0, (sent) => sent.length >= 1),
        ahead(0x00, 0, (sent) => sent.length >= 3),
        ahead(0x42, 1, (sent) => sent.length >= 2),
        mail(),
    ]);
    check(same(list, [0x42, FE, 0x00, FE]), `After the 3DS's list: three units it skips (${list})`);
    check(same(party, [0x00]), `After its party: nothing more once its next block is in (${party})`);
    check(same(slow, [0x00, FE, 0x00]), `After its party, more units needed: ones it skips (${slow})`);
    check(same(late, [0x42, FE]), `In the board's room: one unit it skips (${late})`);
}
