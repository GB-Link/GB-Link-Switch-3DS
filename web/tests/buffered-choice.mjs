// Tests for how a 3DS and another player online settle on buffered or synchronous; no hardware: node web/tests/run.mjs

import { joinRoom } from '../js/vc/room.js';
import { WebSocketClient } from '../src/services/WebSocketClient.js?v=145';
import { GSCTrading } from '../src/services/GSCTrading.js?v=145';
import { GSCBattling } from '../src/services/GSCBattling.js?v=145';
import { RBYTrading } from '../src/services/RBYTrading.js?v=145';
import { useVcForTrade, useVcForBattle } from '../src/services/VcTrading.js?v=145';

const KINDS = [['a Gen 1 trade', RBYTrading, 1, 'link'], ['a Gen 2 trade', GSCTrading, 2, 'link'], ['a Gen 2 battle', GSCBattling, 2, 'battle']];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * One player: `buffered` is their setting, `answers` what they say when asked (their last one stays). `threeDS`: on a 3DS, by a board
 * that reads its blocks ahead, or with `old` by one that does not. `first`: the draw asks this one first.
 */
function player(ws, [, Kind, gen, kind], { buffered, answers = [true], threeDS = false, old = false, first = false }) {
    const asked = [];
    const waited = [];
    const session = new Kind({}, ws, () => {}, kind, buffered, false, {
        negotiationPrompt: async (mode) => {
            asked.push(mode);
            return answers.length > 1 ? answers.shift() : answers[0];
        },
        onNegotiationWait: (mode) => waited.push(mode),
    });
    if (threeDS) (kind === 'battle' ? useVcForBattle : useVcForTrade)(session, { readsAhead: !old }, gen, { prefersBuffered: buffered });
    session.ownCounterId = 7;
    if (first) session.followsPeerMode = true; // draws a 0, and the lower number is asked
    return { session, asked, waited };
}

async function settle(a, b) {
    for (const { session } of [a, b]) {
        session.sendSessionIdentity();
        session.ws.sendData(session.MSG_BUF, Uint8Array.of(session.ownCounterId++, session.bufferedModeValue()));
    }
    const done = Promise.all([a, b].map((player) => player.session.completeBufferedNegotiation())).then(() => true);
    const ended = await Promise.race([done, sleep(9000).then(() => false)]);
    a.session.stopTrade = b.session.stopTrade = true;
    return ended;
}

export async function testBufferedChoice(check) {
    const runs = [];
    const run = (...parts) => runs.push(parts);
    for (const kind of KINDS) {
        const [name] = kind;
        for (const mode of [true, false]) {
            const word = mode ? 'buffered' : 'synchronous';
            const theirs = mode ? 'Buffered' : 'Synchronous';
            const ours = mode ? 'Synchronous' : 'Buffered';
            run(kind, `${name}, both ${word}`, { buffered: mode, threeDS: true }, { buffered: mode },
                (a, b) => a.session.isBuffered === mode && b.session.isBuffered === mode && !a.asked.length && !b.asked.length);
            run(kind, `${name}, the 3DS is asked and switches to ${word}`, { buffered: !mode, threeDS: true, first: true }, { buffered: mode },
                (a, b) => a.session.isBuffered === mode && b.session.isBuffered === mode && a.asked.join() === theirs && !b.asked.length && b.waited.at(-1) === null);
            run(kind, `${name}, the 3DS keeps its mode and the other player switches from ${word}`, { buffered: !mode, threeDS: true, first: true, answers: [false] }, { buffered: mode },
                (a, b) => a.session.isBuffered === !mode && b.session.isBuffered === !mode && a.asked.join() === theirs && b.asked.join() === ours && a.waited.join() === `${theirs},`);
            run(kind, `${name}, the other player is asked and leaves ${word}`, { buffered: !mode, threeDS: true }, { buffered: mode, first: true },
                (a, b) => a.session.isBuffered === !mode && b.session.isBuffered === !mode && !a.asked.length && b.asked.join() === ours);
            run(kind, `${name}, both keep theirs until the 3DS gives in to ${word}`, { buffered: !mode, threeDS: true, first: true, answers: [false, true] }, { buffered: mode, answers: [false] },
                (a, b) => a.session.isBuffered === mode && b.session.isBuffered === mode && a.asked.length === 2 && b.asked.length === 1);
            run(kind, `${name}, a 3DS set to ${word} and another one`, { buffered: mode, threeDS: true }, { buffered: true, threeDS: true },
                (a, b) => !a.session.isBuffered && !b.session.isBuffered && !a.asked.length && !b.asked.length);
        }
        run(kind, `${name}, a board that only plays buffered`, { buffered: false, threeDS: true, old: true }, { buffered: false },
            (a, b) => a.session.isBuffered && b.session.isBuffered && !a.asked.length && !b.asked.length);
    }
    await Promise.all(runs.map(async ([kind, what, one, two, expect]) => {
        const [wsA, wsB] = joinRoom(WebSocketClient, kind[2], kind[3] === 'battle');
        const a = player(wsA, kind, one);
        const b = player(wsB, kind, two);
        const ended = await settle(a, b);
        check(ended && expect(a, b), `${what} (first ${a.session.isBuffered} asked [${a.asked}], second ${b.session.isBuffered} asked [${b.asked}])`);
    }));
}
