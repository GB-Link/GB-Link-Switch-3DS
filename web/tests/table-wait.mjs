// Tests for a 3DS kept waiting at the table; no hardware: node web/tests/run.mjs
//
// The 3DS's side of the table's sync outlasts this end's. Until it is over the board takes no transfer for the blocks and cannot hold
// one, but it already shows the 3DS's FD. The 3DS's list, its party and ours have to come out in place however long the wait was.
// A Gen 1 game waits without a limit only in the table's sync, so in a trade the sync comes after the question about the mode and,
// buffered, after the other player's party.

import { readFileSync } from 'node:fs';
import { VcConnection } from '../src/services/VcConnection.js?v=152';
import { GSCBattling } from '../src/services/GSCBattling.js?v=152';
import { RBYBattling } from '../src/services/RBYBattling.js?v=152';
import { RBYTrading } from '../src/services/RBYTrading.js?v=152';
import { WebSocketClient } from '../src/services/WebSocketClient.js?v=152';
import { VcGame } from '../src/services/VcGame.js?v=152';
import { useVcForBattle, useVcForTrade } from '../src/services/VcTrading.js?v=152';
import { joinRoom } from '../js/vc/room.js';
import { PHASE } from '../src/services/VcWire.js?v=152';

const FD = 0xFD;
const FE = 0xFE;
const GAP_MS = 400;
const LIST_EXCHANGES = 17; // the 3DS sends its list one for one with our units, and the board shows it once it is whole
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const run = (length, first) => Uint8Array.from({ length }, (_, i) => 1 + ((first + i * 7) % 0xF0));
const same = (a, b) => a.length === b.length && a.every((byte, i) => byte === b[i]);

/** A board at the table (uds-wire.c): the sync's tail for `tailMs`, then the 3DS's blocks, each shown once it is not held. */
class FakeBoard {
    constructor(blocks, tailMs, ahead) {
        this.blocks = blocks.map(([preamble, data]) => [...new Array(preamble).fill(FD), ...data]);
        this.tailUntil = performance.now() + tailMs;
        this.readsAhead = ahead;
        this.phase = PHASE.SYNC;
        this.held = false;
        this.gaps = 0;
        this.listLeft = LIST_EXCHANGES;
        this.open = null;
        this.got = [];
        this.lastAt = performance.now();
    }

    _pass() {
        const now = performance.now();
        if (this.phase === PHASE.PASS && this.got.length < this.blocks.length && now - this.lastAt > GAP_MS) this.gaps++;
        this.lastAt = now;
    }

    async xfer(byte) {
        await sleep(0);
        this._pass();
        if (this.phase !== PHASE.PASS) {
            if (performance.now() < this.tailUntil) return { byte: FE, phase: this.phase };
            this.phase = PHASE.PASS;
            return { byte: FD, phase: this.phase }; // the 3DS's list is there: its FD, which stays for the block
        }
        this.listLeft--;
        if (this.open) {
            this.open.ours.push(byte);
            const reply = this.open.theirs[this.open.ours.length] ?? 0x00;
            if (this.open.ours.length === this.open.theirs.length) {
                this.got.push(this.open.ours);
                this.open = null;
            }
            return { byte: reply, phase: this.phase };
        }
        const next = this.blocks[this.got.length];
        if (this.listLeft > 0 || this.held || !next) return { byte: FE, phase: this.phase };
        this.open = { theirs: next, ours: [] };
        return { byte: FD, phase: this.phase };
    }

    async ahead(from, hold) {
        if (this.phase === PHASE.PASS) {
            this._pass();
            this.held = hold;
        }
        return { phase: this.phase, units: new Uint8Array(0) };
    }
}

/** A 3DS that has just sat down, in the Colosseum of a Gen `gen` battle. */
async function seated(gen, board) {
    const link = new VcConnection(board);
    const game = new VcGame((byte) => link.exchange(byte), {
        ahead: link.readsAhead ? (from, hold) => link.ahead(from, hold) : null,
        atBlocks: () => link.atBlocks,
    });
    game.syncNybble = async () => { game.shift = 0x00; return 0; };
    const session = new (gen === 2 ? GSCBattling : RBYBattling)({}, { recvDict: {}, sendDict: {} }, () => {}, 'battle', true, false, {});
    useVcForBattle(session, link, gen, { game });
    await session.enterRoom();
    await session.sitToTable();
    return { session, game };
}

/** A 3DS in a Gen 1 trade whose other player has the other mode, takes `ANSWER_MS` over the question and gives in. */
async function tradeTable(check, buffered) {
    const ANSWER_MS = 700;
    const name = `Gen 1 trade that ends ${buffered ? 'buffered' : 'synchronous'}`;
    const [wsA, wsB] = joinRoom(WebSocketClient, 1, false);
    const ours = new RBYTrading({}, wsA, () => {}, 'link', false, false, { language: 2 });
    useVcForTrade(ours, { readsAhead: true }, 1, { prefersBuffered: buffered });
    const events = [];
    const game = ours.vcGame;
    game.role = async () => {};
    game.followLinkMenu = async () => 0xD4;
    let syncs = 0;
    game.syncNybble = async () => { if (++syncs === 2) events.push('table'); return 0; };
    game.waitAtTable = async () => {
        events.push(wsA.recvDict.FLL1 ? 'party kept' : 'no party');
        ours.stopTrade = true;
        throw Object.assign(new Error('Stopped'), { isStop: true });
    };
    const theirs = new RBYTrading({}, wsB, () => {}, 'link', !buffered, false, {
        language: 2,
        negotiationPrompt: async () => { await sleep(ANSWER_MS); events.push('answered'); return true; },
    });
    theirs.followsPeerMode = true; // draws a 0, and the lower number is asked
    theirs.ownCounterId = 7;
    const other = (async () => {
        theirs.sendSessionIdentity();
        theirs.ws.sendData('BUF1', Uint8Array.of(theirs.ownCounterId++, theirs.bufferedModeValue()));
        await theirs.completeBufferedNegotiation();
        if (!buffered) return;
        await sleep(ANSWER_MS);
        events.push('party');
        theirs.ws.sendData('FLL1', new Uint8Array(630).fill(1));
    })();
    await Promise.race([Promise.all([ours.startTrade(), other]), sleep(9000)]);
    ours.stopTrade = theirs.stopTrade = true;
    const wanted = buffered ? 'answered,party,table,party kept' : 'answered,table,no party';
    check(events.join() === wanted, `${name}: the table's sync comes once everything is settled (${events})`);
}

export async function testTableWait(check) {
    const fetched = globalThis.fetch;
    globalThis.fetch = async (url) => {
        const file = readFileSync(new URL(`../${String(url).replace(/^\.?\//, '').replace(/\?.*$/, '')}`, import.meta.url));
        return { ok: true, arrayBuffer: async () => Uint8Array.from(file).buffer, text: async () => file.toString('utf8'), json: async () => JSON.parse(file.toString('utf8')) };
    };
    try {
        await Promise.all([tradeTable(check, false), tradeTable(check, true)]);
    } finally {
        globalThis.fetch = fetched;
    }
    await Promise.all([1, 2].flatMap((gen) => [[true, 1200], [true, 0], [false, 0]].map(async ([ahead, waitMs]) => {
        const name = `Gen ${gen}${ahead ? '' : ', a board that shows no blocks ahead'}, ${waitMs} ms at the table`;
        const list = run(10, 3);
        const party = run(gen === 2 ? 444 : 418, 40);
        const board = new FakeBoard([[7, list], [6, party]], 300, ahead);
        const { session, game } = await seated(gen, board);
        await sleep(waitMs);
        const ours = [run(10, 120), run(party.length, 150)];
        const block = (preamble, data) => Uint8Array.from([...new Array(preamble).fill(FD), ...data]);
        const first = await game.exchangeBytes(block(7, ours[0]));
        const second = await game.exchangeBytes(block(6, ours[1]));
        const data = (received, length) => { let at = 0; while (received[at] === FD) at++; return received.slice(at, at + length); };
        check(board.gaps === 0, `${name}: the board is not left without a request`);
        check(same(data(first, list.length), list), `${name}: the first block is the 3DS's list`);
        check(same(data(second, party.length - 6), party.slice(0, party.length - 6)), `${name}: the second is its party, from its first byte`);
        check(board.got.length === 2 && board.got[1].includes(ours[1][0]) && same(data(Uint8Array.from(board.got[1].slice(1)), 20), ours[1].slice(0, 20)),
            `${name}: ours goes out with it, from its first byte`);
        session.stopTrade = true;
    })));
}
