// Tests for a 3DS's Gen 1 battle with a player online; no hardware: node web/tests/run.mjs
//
// The 3DS's side is the page's own battle code with the payload controller, over a stand-in for the board and the 3DS's loader
// (gen1-vc-battle.mjs). The other player is the same battle code for a scripted Game Boy, or a second 3DS.

import { readFileSync } from 'node:fs';
import { joinRoom } from '../js/vc/room.js';
import { FakeVcLink } from './gen1-vc-battle.mjs';

const WEB = new URL('..', import.meta.url).pathname;
const FD = 0xFD;
const NO_INPUT = 0xFE;
const BATTLE = 0x60;
const RED_EN = 0x00171010;
const RED_CHECKSUM = 0x91e6;
const TURN_MS = 250; // both games play the turn before the next choice
const OVER = 'over'; // in a script: the battle ends and the 3DS sits at the table again
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const same = (a, b) => a?.length === b?.length && a.every((byte, i) => byte === b[i]);
export const times = (haystack, needle) => {
    let found = 0;
    outer: for (let at = 0; at + needle.length <= haystack.length; at++) {
        for (let i = 0; i < needle.length; i++) if (haystack[at + i] !== needle[i]) continue outer;
        found++;
    }
    return found;
};
const contains = (haystack, needle) => times(haystack, needle) > 0;
// A party as the 3DS's payload carries it, as far as its first block goes for sure: the count, the species list and the first Pokémon
export const partyHead = (raw) => raw.slice(11, 63);

// Six of one species, legal enough for the readers; `mark` tells the parties apart, and one byte needs the patch list
export function party(species, mark) {
    const raw = new Uint8Array(418);
    raw.set([0x80 + mark, 0x50]);
    raw[11] = 6;
    raw.fill(species, 12, 18);
    raw[18] = 0xFF;
    for (let i = 0; i < 6; i++) {
        const mon = 19 + i * 44;
        raw.set([species, 0, 100, 50, 0, 0, 0, 0x21, 0x2D, 0, 0, 0x12, mark], mon);
        raw.set([0xFE, 0x9A], mon + 27); // DVs
        raw.set([35, 30, 0, 0, 50], mon + 29);
        raw.set([0, 100, 0, 50, 0, 50, 0, 50, 0, 50], mon + 34);
        raw.set([0x80 + mark, 0x50], 19 + 264 + i * 11);
        raw.set([0x90 + mark, 0x50], 19 + 330 + i * 11);
    }
    return raw;
}

// The 3DS's game: at the table it gives its list, party and patches for whatever comes; in the battle it plays its script. Its player
// sits down `sitsAfter` ms after the page first looks, and the table's sync is over (`syncedAt`) once the page has answered it.
export class FakeVcGame {
    constructor(parts, script, sitsAfter = 0) {
        this.parts = parts;
        this.sitsAfter = sitsAfter;
        this.satAt = this.syncedAt = null;
        this.script = [...script];
        this.heard = [];
        this.given = [];
        this.shift = NO_INPUT;
        this.holds = 0;
    }

    async waitAtTable() { this.holds++; }
    async pause() {}
    async frames() {}
    async look() { return null; }

    async _sitDown() {
        if (this.satAt !== null) return;
        await sleep(this.sitsAfter);
        this.satAt ??= performance.now();
    }

    async syncNybble(high, nybble) {
        if (this.syncedAt === null) {
            await this._sitDown();
            this.syncedAt = performance.now();
        } else if (this.inBattle) {
            this.heard.push(nybble);
            this.script.shift();
            await sleep(TURN_MS);
        }
        return 0;
    }

    async peek(high) {
        if (this.syncedAt === null) {
            await this._sitDown();
            return high;
        }
        this.inBattle = true;
        while (!this.script.length) {
            if (this.stopped?.()) throw Object.assign(new Error('stopped'), { isStop: true });
            await sleep(5);
        }
        if (this.script[0] === OVER) {
            this.script.shift();
            return FD;
        }
        return high | this.script[0];
    }

    async exchangeBytes(block) {
        this.inBattle = false;
        const part = this.parts[this.given.length % 3];
        this.given.push(Uint8Array.from(block));
        const preamble = block.length - part.length;
        return Uint8Array.from([...new Array(preamble).fill(FD), ...part]);
    }
}

export async function modules(dir) {
    const from = (name, tag) => import(`file://${dir}/src/services/${name}.js?v=${tag}`);
    const [ws, battling, vc, payload, utils] = await Promise.all([
        from('WebSocketClient', 108), from('RBYBattling', 109), from('VcTrading', 111), from('Gen1VcBattle', 135), from('RBYUtils', 108),
    ]);
    return { ...ws, ...battling, ...vc, ...payload, ...utils };
}

export function wire(m, raw) {
    const out = Uint8Array.from(raw);
    const patches = new Uint8Array(197);
    m.RBYUtils.createPatchesData(out, patches, false);
    return [out, patches];
}

/** `raw` as the page's checks leave it, for the tests that play with them on. */
export async function checkedParty(m, raw) {
    const [ws] = joinRoom(m.WebSocketClient, 1, true);
    const session = new m.RBYBattling({}, ws, () => {}, 'battle', true, true, { language: 2, battleTurnTime: 0 });
    await session.loadBattleData();
    session.prepareChecksForSection();
    const [checked, patches] = wire(m, raw).map((section, i) => session.checkedSectionData(section, section.length,
        session.SECTION_FILLERS?.[i + 1] || {}, session.getSectionChecker(i + 1, true), i + 1));
    const party = Uint8Array.from(checked);
    m.RBYUtils.applyPatches(party, patches, false);
    return party;
}

/** One 3DS online: { session, link, game, lines }. */
export async function player3ds(m, ws, raw, list, script, { readsAhead = true, player1 = false, sitsAfter = 0, checks = false } = {}) {
    const lines = [];
    const link = Object.assign(new FakeVcLink(RED_CHECKSUM), { readsAhead });
    const game = new FakeVcGame([list, ...wire(m, raw)], script, sitsAfter);
    const log = (text) => lines.push(text);
    const session = new m.RBYBattling(link, ws, log, 'battle', false, checks, {
        language: 2, battleTurnTime: 0, negotiationPrompt: async () => readsAhead,
    });
    m.useVcForBattle(session, link, 1, { game, canBePlayer1: player1, prefersPlayer1: player1 });
    const battle = new m.Gen1VcBattle({ vcLink: link, vcProtocol: session, commId: RED_EN, log });
    await battle.arm();
    battle.attachOnline();
    return { session, link, game, lines, battle };
}

/** A Game Boy online, its exchanges scripted: { session, fed, lines }. */
function playerGameBoy(m, ws, raw, list, script, { player1 = false } = {}) {
    const lines = [];
    const fed = [];
    const parts = [list, ...wire(m, raw)];
    const turns = [...script];
    const heard = [];
    const session = new m.RBYBattling({}, ws, (text) => lines.push(text), 'battle', true, false, { language: 2, battleTurnTime: 0 });
    session._canBeMaster = player1;
    session.setPlayer1 = async (first) => { session._isPlayer1 = first; };
    session.exchangeByte = async () => NO_INPUT;
    session.enterRoom = async () => true;
    session.sitToTable = async () => true;
    session.readSection = async (index, data) => {
        fed.push([index, Uint8Array.from(data)]);
        session.fedSections[index] = Uint8Array.from(data);
        return new Uint8Array(parts[index]);
    };
    const ghostOrBattle = async (close) => {
        if (close) { session.resetTrade(); return; } // the ghost battle, left at once
        for (const turn of turns) {
            session.sendChosenOption(BATTLE | turn);
            const answer = await session.getChosenOption();
            heard.push(answer?.[0] & 0x0F);
            await sleep(TURN_MS);
        }
        session.stopTrade = true;
    };
    session.doBattle = ghostOrBattle;
    return { session, fed, heard, lines };
}

const over = (players, ms = 12000) => Promise.race([
    Promise.all(players.map((player) => player.session.startTrade())).then(() => true),
    sleep(ms).then(() => { for (const player of players) player.session.stopTrade = true; return false; }),
]);

export async function testGen1OnlineBattle(check, { modes = [true, false], seats = [false, true] } = {}) {
    const fetched = globalThis.fetch;
    globalThis.fetch = async (url) => {
        const buf = readFileSync(WEB + String(url).replace(/^\.?\//, '').replace(/\?.*$/, ''));
        return {
            ok: true,
            arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength),
            text: async () => buf.toString('utf8'),
            json: async () => JSON.parse(buf.toString('utf8')),
        };
    };
    globalThis.MessageEvent ??= class extends Event { constructor(type, init) { super(type); this.data = init.data; } };
    const quiet = console.log;
    console.log = (...args) => { if (!/^WebSocket /.test(String(args[0]))) quiet(...args); };
    try {
        const m = await modules(WEB.replace(/\/$/, ''));
        const ours = party(0x99, 1);
        const theirs = party(0xB0, 2);
        const listA = Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
        const listB = Uint8Array.from([91, 92, 93, 94, 95, 96, 97, 98, 99, 100]);

        // Two 3DSs, both taking either mode: the parties cross in the synchronous messages
        const pairs = modes.map(async (readsAhead) => {
            const [wsA, wsB] = joinRoom(m.WebSocketClient, 1, true);
            const a = await player3ds(m, wsA, ours, listA, [1, 2, 3], { readsAhead });
            const b = await player3ds(m, wsB, theirs, listB, [2, 3, 1], { readsAhead });
            const mode = readsAhead ? 'synchronous' : 'buffered';
            const done = (async () => {
                while ((a.game.script.length || b.game.script.length) && !a.session.stopTrade) await sleep(20);
                a.session.stopTrade = b.session.stopTrade = true;
            })();
            check(await over([a, b]), `two 3DSs online finish a ${mode} Gen 1 battle`);
            await done;
            check(a.session.isBuffered === !readsAhead, `the ${mode} mode was used`);
            check(same(a.game.heard, [2, 3, 1]) && same(b.game.heard, [1, 2, 3]), `each 3DS got the other's turns (${mode})`);
            check(![...a.lines, ...b.lines].some((line) => /\[ERROR\]|placeholder|ghost/i.test(line)), `no first pass and no error (${mode})`);
            check(a.link.armed >= 1 && a.link.stopped >= 1 && b.link.stopped >= 1, `the battle code went into both 3DSs (${mode})`);
            check(same(a.session.lastRandom, b.session.lastRandom), `both 3DSs were given one list (${mode})`);
            check(contains(a.link.bytes, a.session.lastRandom) && contains(b.link.bytes, a.session.lastRandom),
                `the shared list is in both payloads (${mode})`);
        });

        // Three battles in one session, the second 3DS late at the first table: the other one is kept in its table's sync until then, and
        // each battle has the whole exchange, the battle code included
        const twice = modes.map(async (readsAhead) => {
            const [legalA, legalB] = [await checkedParty(m, ours), await checkedParty(m, theirs)];
            const [wsA, wsB] = joinRoom(m.WebSocketClient, 1, true);
            const a = await player3ds(m, wsA, legalA, listA, [1, 2, OVER, 3, OVER, 1], { readsAhead, checks: true });
            const b = await player3ds(m, wsB, legalB, listB, [2, 1, OVER, 2, OVER, 3], { readsAhead, checks: true, sitsAfter: 1500 });
            const starts = [0, 0];
            for (const [i, { session }] of [a, b].entries()) {
                const send = session.sendTransferSyncTransfer;
                session.sendTransferSyncTransfer = function () { starts[i]++; return send.call(this); };
            }
            const mode = readsAhead ? 'synchronous' : 'buffered';
            const done = (async () => {
                while ((a.game.script.length || b.game.script.length) && !a.session.stopTrade) await sleep(20);
                a.session.stopTrade = b.session.stopTrade = true;
            })();
            check(await over([a, b], 20000), `two 3DSs online finish three ${mode} Gen 1 battles`);
            await done;
            const errors = [...a.lines, ...b.lines].filter((line) => /\[ERROR\]/.test(line));
            check(!errors.length, `no error in three battles (${mode}): ${errors[0] ?? ''}`);
            check(same(a.game.heard, [2, 1, 2, 3]) && same(b.game.heard, [1, 2, 3, 1]), `each 3DS got the other's turns in every battle (${mode})`);
            check(a.game.given.length === 9 && b.game.given.length === 9, `each battle has its table exchange (${mode})`);
            check(a.link.armed === 3 && b.link.armed === 3, `the battle code goes in for each battle (${mode})`);
            const parties = [times(a.link.bytes, partyHead(legalB)), times(b.link.bytes, partyHead(legalA))];
            check(same(parties, [3, 3]), `each 3DS is given the other player's whole party in every battle (${mode}): ${parties} of 3`);
            const each = readsAhead ? 3 : 0;
            check(starts[0] === each && starts[1] === each, `the other player is told of each battle's start (${mode}): ${starts}`);
            if (readsAhead) check(a.game.syncedAt >= b.game.satAt, 'the first 3DS leaves its table\'s sync once the other player has sat down');
        });

        // A Game Boy that plays buffered, as Player 2 of the server's list and as Player 1 with its own
        const boys = seats.map(async (player1) => {
            const [wsA, wsB] = joinRoom(m.WebSocketClient, 1, true);
            const vc = await player3ds(m, wsA, ours, listA, [1, 2, 3]);
            const gb = playerGameBoy(m, wsB, theirs, listB, [3, 2, 1], { player1 });
            const seat = player1 ? 'Player 1' : 'Player 2';
            const finished = over([vc, gb]);
            while (!gb.session.stopTrade || vc.game.script.length) await sleep(20);
            vc.session.stopTrade = true;
            check(await finished, `a 3DS battles an online Game Boy as ${seat}`);
            check(vc.session.isBuffered, `the 3DS took the Game Boy's buffered mode (${seat})`);
            check(same(vc.game.heard, [3, 2, 1]) && same(gb.heard, [1, 2, 3]), `the turns went both ways (${seat})`);
            const parties = gb.fed.filter(([index]) => index === 1).map(([, data]) => data);
            check(same(parties.at(-1), wire(m, ours)[0]), `the Game Boy was given the 3DS's party (${seat})`);
            check(!vc.lines.some((line) => /\[ERROR\]|placeholder|ghost/i.test(line)), `the 3DS needed no first pass (${seat})`);
            const list = player1 ? listB : gb.session.lastRandom;
            check(same(vc.session.lastRandom, list) && contains(vc.link.bytes, list), `the 3DS plays with ${player1 ? "Player 1's" : "the server's"} list (${seat})`);
        });

        // Two 3DSs that can each join a room of their board's: one is Player 1, and both play with its list
        const seated = (async () => {
            const [wsA, wsB] = joinRoom(m.WebSocketClient, 1, true);
            const a = await player3ds(m, wsA, ours, listA, [1, 2, 3], { player1: true });
            const b = await player3ds(m, wsB, theirs, listB, [2, 3, 1], { player1: true });
            const done = (async () => {
                while ((a.game.script.length || b.game.script.length) && !a.session.stopTrade) await sleep(20);
                a.session.stopTrade = b.session.stopTrade = true;
            })();
            check(await over([a, b]), 'two 3DSs online finish a Gen 1 battle as Player 1 and Player 2');
            await done;
            check(a.session.isPlayer1 !== b.session.isPlayer1, 'one of the two 3DSs is Player 1');
            check(same(a.game.heard, [2, 3, 1]) && same(b.game.heard, [1, 2, 3]), "each 3DS got the other's turns (Player 1 and 2)");
            const list = a.session.isPlayer1 ? listA : listB;
            check(same(a.session.lastRandom, list) && same(b.session.lastRandom, list), "both 3DSs play with Player 1's own list");
            check(contains(a.link.bytes, list) && contains(b.link.bytes, list), "Player 1's list is in both payloads");
        })();

        // A 3DS that joins, against a Game Boy that can be either player: the 3DS is Player 1
        const joining = [false, true].map(async (either) => {
            const [wsA, wsB] = joinRoom(m.WebSocketClient, 1, true);
            const vc = await player3ds(m, wsA, ours, listA, [1, 2, 3], { player1: true });
            const gb = playerGameBoy(m, wsB, theirs, listB, [3, 2, 1], { player1: either });
            const who = either ? 'a Game Boy that can be Player 1 too' : 'a Game Boy that is always Player 2';
            const finished = over([vc, gb]);
            while (!gb.session.stopTrade || vc.game.script.length) await sleep(20);
            vc.session.stopTrade = true;
            check(await finished, `a joining 3DS battles ${who}`);
            check(vc.session.isPlayer1 && !gb.session.isPlayer1, `the 3DS is Player 1 against ${who}`);
            const lists = gb.fed.filter(([index]) => index === 0).map(([, data]) => data);
            check(same(vc.session.lastRandom, listA) && same(lists.at(-1), listA) && contains(vc.link.bytes, listA), `both games play with the 3DS's list (${who})`);
            check(!vc.lines.some((line) => /\[ERROR\]|placeholder|ghost/i.test(line)), `the 3DS needed no first pass (${who})`);
        });
        await Promise.all([...pairs, ...twice, ...boys, seated, ...joining]);
    } finally {
        globalThis.fetch = fetched;
        console.log = quiet;
    }
}
