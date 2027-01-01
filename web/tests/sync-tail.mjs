// Tests for what a 3DS still sends once this end's sync is over; no hardware: node web/tests/run.mjs
//
// The 3DS goes on sending its value for 26 frames after it has ours, then 00. When ours reaches it late, that value still comes after
// this end's sync, and must not pass for the game's next one: a trade's pick for its answer, a battle's move for the next move. The
// next value has to come through whatever it is, also when it is the same.

import { VcBoard } from '../src/services/VcBoard.js?v=153';
import { VcGame } from '../src/services/VcGame.js?v=153';

const FRAME_MS = 1000 * 70224 / 4194304;
const FE = 0xFE;
const [LEFT, ANSWERED, NONE, BUSY] = [0, 1, 3, 4];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** The board and a 3DS that hosts its room (the other game's clock): each of our units brings its next one, `rttMs` later. */
class FakeWire {
    constructor(high, { lateMs = 0, rttMs = 20, thinkMs = 900 }) {
        Object.assign(this, { high, lateMs, rttMs, thinkMs });
        this.answered = 0;
    }

    /** Its player's choices, one sync each. */
    play(values) {
        this.values = [...values];
        this.heard = [];
        this._next(0);
        this._load(0);
    }

    _next(inMs) {
        this.value = this.values.shift() ?? null;
        this.from = performance.now() + inMs;
        this.gotAt = null;
    }

    // What its game has set for the next exchange
    _serial() {
        const now = performance.now();
        if (this.gotAt !== null && now >= this.gotAt) {
            const frames = (now - this.gotAt) / FRAME_MS;
            if (frames < 26) return this.high | this.value;
            if (frames < 52) return 0x00;
            this._next(this.thinkMs);
        }
        return this.value !== null && now >= this.from ? this.high | this.value : FE;
    }

    _load(inMs) {
        this.unit = null;
        setTimeout(() => { this.unit = this._serial(); }, inMs);
    }

    // The page's transfers: our value, held back by a slow channel, ends its wait; the board has read the 3DS's value from its unit
    async xfer(byte) {
        await sleep(1);
        if ((byte & 0xF0) !== this.high) return this.syncing ? 0x00 : FE;
        if (!this.syncing) {
            if (this.unit === null || (this.unit & 0xF0) !== this.high) return FE;
            this.syncing = this.unit;
            this.heard.push(byte & 0x0F);
            this.gotAt = performance.now() + this.lateMs;
            this.unit = null;
            this.busy = true;
            setTimeout(() => { this.busy = false; this.unit = FE; }, this.lateMs + this.rttMs);
        }
        return this.syncing;
    }

    async peek(high, answer) {
        await sleep(1);
        this.syncing = null;
        if (this.busy) return { result: BUSY, unit: 0 };
        if (this.unit === null) return { result: NONE, unit: 0 };
        const unit = this.unit;
        if ((unit & 0xF0) === high || !answer) return { result: LEFT, unit };
        this.answered++;
        this._load(this.rttMs);
        return { result: ANSWERED, unit };
    }
}

export async function testSyncTail(check) {
    const cases = [];
    for (const high of [0x60, 0x70, 0x80]) {
        for (const lateMs of [0, 300, 500, 800]) cases.push({ high, lateMs, values: [5, 2, 0, 5], answers: [5, 2, 0, 4] });
        // The pick is Pokémon 3, whose value an answer has too
        cases.push({ high, lateMs: 500, values: [2, 1, 2, 2], answers: [2, 2, 1, 2], thinkMs: 1700 });
    }
    await Promise.all(cases.map(async ({ high, lateMs, values, answers, thinkMs }) => {
        const wire = new FakeWire(high, { lateMs, thinkMs });
        const game = new VcGame((byte) => wire.xfer(byte), { look: (range, answer) => wire.peek(range, answer) });
        wire.play(values);
        const read = [];
        for (const ours of answers) {
            read.push((await game.peek(high)) & 0x0F);
            await game.syncNybble(high, ours);
        }
        const name = `range ${high.toString(16)}, ours ${lateMs} ms late`;
        check(read.join() === values.join(), `${name}: the 3DS's values come through one by one (${read} for ${values})`);
        check(wire.heard.join() === answers.join(), `${name}: each gets its own answer (${wire.heard} for ${answers})`);
    }));

    // A 3DS joining the board's room sends nothing between its syncs: the wait ends by itself
    const quiet = new VcGame(async () => 0x75, { look: async () => ({ result: NONE, unit: 0 }) });
    await quiet.syncNybble(0x70, 5);
    const from = performance.now();
    await quiet.afterSync();
    check(performance.now() - from < 700, 'the wait after a sync ends when nothing more comes');

    // The room a link was in is not the next link's
    const board = new VcBoard();
    board.started = true;
    board.state = { room: 3 };
    board._request = async () => new Uint8Array(5);
    await board.stop();
    check(board.state === null, 'a board that was stopped is in no room');
}
