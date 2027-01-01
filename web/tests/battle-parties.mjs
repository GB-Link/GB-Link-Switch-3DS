// Tests for the party each game is given in every battle of a session; no hardware: node web/tests/run.mjs
//
// The page's own battle protocols with their checks on. Only the cable is a stand-in: a Game Boy that gives its blocks and keeps what
// it was sent, and gen1-vc-battle.mjs's board with the 3DS's loader.

import { readFileSync } from 'node:fs';
import { joinRoom } from '../js/vc/room.js';
import { FakeVcLink } from './gen1-vc-battle.mjs';
import { FakeVcGame, checkedParty, modules, party, partyHead, times, wire } from './gen1-online-battle.mjs';

const WEB = new URL('..', import.meta.url).pathname;
const FD = 0xFD;
const NO_INPUT = 0xFE;
const RED_EN = 0x00171010;
const RED_CHECKSUM = 0x91e6;
const BATTLES = 3;

const same = (a, b) => a?.length === b?.length && a.every((byte, i) => byte === b[i]);

/** Puts a Game Boy at the end of a session's cable: `given` keeps the blocks it was sent, by section. */
function plugInGameBoy(session, blocks, player1) {
    const given = blocks.map(() => []);
    let section = 0;
    const next = () => { section = (section + 1) % blocks.length; };
    session.usb = {
        passiveLink: {
            master: player1,
            async sendSection(bytes) { given[section].push(Uint8Array.from(bytes)); },
            async sectionResult() { const block = blocks[section]; next(); return block; },
        },
    };
    let taken = null;
    session.exchangeByte = async (byte) => {
        if (taken === null) {
            if (byte !== FD) return FD;
            taken = [];
            return blocks[section][0];
        }
        taken.push(byte);
        const answer = blocks[section][taken.length] ?? 0;
        if (taken.length === blocks[section].length) {
            given[section].push(Uint8Array.from(taken));
            taken = null;
            next();
        }
        return answer;
    };
    session.sitToTable = async () => true;
    return given;
}

/** Three of one Gen 2 species, by the page's own reader. */
function gen2Party(species) {
    const raw = new Uint8Array(444);
    raw.set([0x80, 0x50]);
    raw[11] = 3;
    raw.fill(species, 12, 15);
    raw.fill(0xFF, 15, 19);
    for (let i = 0; i < 3; i++) {
        const mon = 21 + i * 48;
        raw.set([species, 0, 33, 45, 0, 0, 0x12, 0x34, 0, 0, 125], mon);
        raw.set([0x9A, 0xBC, 35, 40, 0, 0, 70], mon + 21);
        raw.set([5, 0, 0, 0, 20, 0, 20, 0, 10, 0, 10, 0, 10, 0, 10, 0, 10], mon + 31);
        raw.set([0x80, 0x50], 21 + 288 + i * 11);
        raw.set([0x90, 0x50], 21 + 354 + i * 11);
    }
    return raw;
}

/** The 3DS and a Game Boy at this page, the 3DS as either player. */
async function localBattles(check, m, vcPlayer1) {
    const [vcParty, gbParty] = [await checkedParty(m, party(0x99, 1)), await checkedParty(m, party(0xB0, 2))];
    const [listA, listB] = [Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]), Uint8Array.from([91, 92, 93, 94, 95, 96, 97, 98, 99, 100])];
    const [wsA, wsB] = joinRoom(m.WebSocketClient, 1, true);
    const link = new FakeVcLink(RED_CHECKSUM);
    const options = { language: 2, battleTurnTime: 0 };
    const vc = new m.RBYBattling(link, wsA, () => {}, 'battle', true, true, options);
    m.useVcForBattle(vc, link, 1, { game: new FakeVcGame([listA, ...wire(m, vcParty)], []), canBePlayer1: vcPlayer1, prefersPlayer1: vcPlayer1 });
    vc._isPlayer1 = vcPlayer1;
    vc.sitToTable = async () => true;
    const gb = new m.RBYBattling({}, wsB, () => {}, 'battle', true, true, options);
    const given = plugInGameBoy(gb, [listB, ...wire(m, gbParty)], !vcPlayer1);
    await Promise.all([vc.loadBattleData(), gb.loadBattleData()]);
    const battle = new m.Gen1VcBattle({ vcLink: link, vcProtocol: vc, gbProtocol: gb, commId: RED_EN, log: () => {} });
    await battle.arm();
    battle.attach();
    const seat = `the 3DS as Player ${vcPlayer1 ? 1 : 2}`;
    try {
        for (let i = 0; i < BATTLES; i++) {
            await Promise.all([vc.sitToTable(), gb.sitToTable()]);
            await Promise.all([vc.bufferedBattle(), gb.bufferedBattle()]);
        }
    } catch (error) {
        check(false, `${BATTLES} battles start at this page (${seat}): ${error.message}`);
    }
    vc.stopTrade = gb.stopTrade = true;
    const [party1, patches] = wire(m, vcParty);
    const right = given[1].filter((block, i) => same(block, party1) && same(given[2][i], patches)).length;
    check(given[1].length === BATTLES && right === BATTLES, `the Game Boy is given the 3DS's whole party in every battle (${seat}): ${right} of ${BATTLES}`);
    const put = times(link.bytes, partyHead(gbParty));
    check(put === BATTLES, `the 3DS is given the Game Boy's whole party in every battle (${seat}): ${put} of ${BATTLES}`);
}

/** A Game Boy with a player online: the later battles use the party from the first. */
async function onlineGameBoy(check, m, { gen, player1, sections }) {
    const [ws] = joinRoom(m.WebSocketClient, gen, true);
    const session = new (gen === 2 ? m.GSCBattling : m.RBYBattling)({}, ws, () => {}, 'battle', true, true, { language: 2, battleTurnTime: 0 });
    const given = plugInGameBoy(session, sections.map((section) => Uint8Array.from(section)), player1);
    await session.loadBattleData();
    session.isVersionCheckDone = true;
    session.getRandomBattle = async () => Uint8Array.from(sections[0]);
    let fed = sections;
    for (let i = 0; i < BATTLES; i++) {
        const [, other] = await session.battleStartingSequence(true, fed);
        session.otherPokemon = session.createPartyReader(other[1]);
        fed = session.otherPokemon.createTradingData();
    }
    session.stopTrade = true;
    const [first, ...later] = given[1];
    const seat = `Gen ${gen}, Player ${player1 ? 1 : 2}`;
    check(given[1].length === BATTLES && later.every((block) => same(block, first)) && same(first.slice(11, 18), sections[1].slice(11, 18)),
        `a Game Boy is given the other player's whole party in every battle (${seat})`);
}

export async function testBattleParties(check) {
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
        Object.assign(m, await import('../src/services/GSCBattling.js?v=109'));
        const list = Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
        const gen1 = [list, ...wire(m, await checkedParty(m, party(0xB0, 2)))];
        const gen2 = [list, gen2Party(0xB0), new Uint8Array(197).fill(0xFF, 7, 9)];
        await Promise.all([
            ...[false, true].map((player1) => localBattles(check, m, player1)),
            ...[false, true].map((player1) => onlineGameBoy(check, m, { gen: 1, player1, sections: gen1 })),
            ...[false, true].map((player1) => onlineGameBoy(check, m, { gen: 2, player1, sections: gen2 })),
        ]);
    } finally {
        globalThis.fetch = fetched;
        console.log = quiet;
    }
}
