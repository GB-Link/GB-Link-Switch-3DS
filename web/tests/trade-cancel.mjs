// Tests for a 3DS's link trade menu after the other player's CANCEL; no hardware: node web/tests/run.mjs
//
// Some clients keep a player who cancelled at the trade menu, others close it and let them sit at the table again. Either way the next
// Pokémon that player picks has to meet the 3DS's next one.

import { GSCTrading } from '../src/services/GSCTrading.js?v=148';
import { RBYTrading } from '../src/services/RBYTrading.js?v=148';
import { useVcForTrade } from '../src/services/VcTrading.js?v=148';

const CANCEL = 0x0F;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** A 3DS at the menu of a Gen `gen` trade: `next()` gives its player's next pick. The other player's choices are sent with `choose`. */
function menu(gen, next) {
    const base = gen === 1 ? 0x60 : 0x70;
    const sent = [];
    const answered = [];
    const statuses = [];
    let theirs = null;
    let count = 250; // the counter runs over during the test
    const ws = {
        recvDict: {}, sendDict: {},
        sendData: (tag, data) => { if (tag === `CHC${gen}`) sent.push(data[1]); },
        sendGetData: (tag) => { if (tag === `CHC${gen}` && theirs) ws.recvDict[tag] = theirs; },
    };
    const session = new (gen === 1 ? RBYTrading : GSCTrading)({}, ws, () => {}, 'link', false, false, {});
    useVcForTrade(session, { readsAhead: true }, gen);
    session.ownCounterId = 3;
    session.peerCounterId = null;
    session.extractSinglePokemon = (choice) => Uint8Array.of(choice, 25);
    session.locateChosenMon = (choice) => [choice, true];
    session.onStatus = (text) => statuses.push(text);
    session.vcGame.peek = async (high) => {
        const pick = await next();
        if (pick === null) { session.stopTrade = true; throw Object.assign(new Error('Stopped'), { isStop: true }); }
        return high | pick;
    };
    session.vcGame.syncNybble = async (high, nybble) => { answered.push(nybble); return 0; };
    const choose = (pick) => {
        theirs = Uint8Array.of(count, base | pick, 25);
        count = (count + 1) % 256;
        ws.recvDict[`CHC${gen}`] = theirs;
    };
    return { session, sent, answered, statuses, choose, base };
}

export async function testTradeCancel(check) {
    await Promise.all([1, 2].map(async (gen) => {
        const name = `Gen ${gen}`;
        // The other player cancels, takes their time and picks a Pokémon; the 3DS's player picks before that and after it
        let turn = 0;
        const m = menu(gen, async () => {
            turn++;
            if (turn === 1) return 0;
            if (turn === 2) { await sleep(700); return 1; } // nobody there yet
            if (turn === 3) { m.choose(4); await sleep(700); return 2; }
            return null;                                    // the trade's question: far enough
        });
        m.choose(CANCEL);
        await m.session.linkTradeMenuLoop();
        check(m.sent.join() === [m.base, m.base | 2].join(), `${name}: only picks that can meet one of the other player's are sent: ${m.sent}`);
        check(m.answered.join() === [CANCEL, CANCEL, 4].join(), `${name}: the 3DS gets CANCEL until the other player picks, then their Pokémon: ${m.answered}`);
        check(m.statuses.includes('The other player cancelled'), `${name}: the page says that the other player cancelled`);
        check(!m.session.peerAway, `${name}: nobody is waited for after that`);

        // The other player cancels and does not come back: CANCEL on the 3DS closes its menu, and nothing more is sent
        let last = 0;
        const c = menu(gen, async () => (last++ ? CANCEL : 0));
        c.choose(CANCEL);
        await c.session.linkTradeMenuLoop();
        check(c.sent.length === 1 && c.answered.join() === [CANCEL, CANCEL].join() && !c.session.peerAway, `${name}: the 3DS leaves after the other player's CANCEL`);
        c.session.stopTrade = true;
    }));
}
