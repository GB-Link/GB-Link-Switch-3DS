// Tests for a Game Boy's turns in a link battle, the page driving its cable; no hardware: node web/tests/run.mjs
//
// The game takes an action from every byte in the 80-8F range that comes in the ten frames after the first, then sends 00 for ten
// frames, and its next turn starts with the last byte it got (LinkTransfer). `rtt`: what one byte takes over USB, which decides
// where in those frames the page's repeats end.

import { GSCBattling } from '../src/services/GSCBattling.js?v=152';

const FRAME_MS = 70224 / 4194.304;
const FE = 0xFE;
const RUN = 0x8F;
const TABLE = 0x85;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

class Game {
    sb = FE;
    send = FE;
    received = FE;
    action = null;

    exchange(byte) {
        const out = this.sb;
        this.received = byte;
        this.sb = this.send;
        this.send = FE;
        return out;
    }

    look() {
        if ((this.received & 0xF0) !== 0x80) return;
        this.action = this.received;
        this.received = 0x00;
    }

    transfer(pick) {
        this.look();
        this.send = pick;
        this.look();
    }

    async turn(pick) {
        let at = performance.now();
        const frame = async () => { at += FRAME_MS; const wait = at - performance.now(); if (wait > 0) await sleep(wait); };
        this.action = null;
        do { this.transfer(pick); await frame(); } while (this.action === null);
        for (let i = 0; i < 10; i++) { await frame(); this.transfer(pick); }
        for (let i = 0; i < 10; i++) { await frame(); this.send = 0x00; }
        return this.action;
    }
}

function start(rtt) {
    const game = new Game();
    const usb = {
        isConnected: true, isNewFirmware: true, passiveLink: null,
        async writeByte(byte) { this.byte = byte; },
        async readByte() {
            const end = performance.now() + rtt;
            while (performance.now() < end) await (end - performance.now() > 1.5 ? sleep(1) : new Promise(setImmediate));
            return game.exchange(this.byte);
        },
    };
    const page = new GSCBattling(usb, { sendDict: {}, recvDict: {}, sendData() {}, sendGetData() {} }, () => {}, 'battle', true, false, { battleTurnTime: 30 });
    page.updateBattleInformation = () => {};
    page.sendChosenOption = () => {};
    return { game, page };
}

export async function testBattleTurns(check) {
    const turns = async (rtt) => {
        const { game, page } = start(rtt);
        const theirs = [0x81, 0x83, 0x80, 0x82];
        const answers = [...theirs];
        page.getChosenOption = async () => [answers.shift(), true];
        const loop = page.doBattle();
        const got = [];
        for (let i = 0; i < theirs.length; i++) {
            await sleep(150);
            setTimeout(() => page.skipTurnWait(), 100); // the player presses it once the game waits, and never before
            got.push(await Promise.race([game.turn(0x80), sleep(2500)]));
        }
        page.stopTrade = true;
        page.skipTurnWait();
        await loop;
        check(String(got) === String(theirs), `Battle turns at ${rtt} ms a byte: the game gets each action in its own turn (${got.map((a) => a?.toString(16))})`);
    };
    const run = async (rtt) => {
        const { game, page } = start(rtt);
        page.getChosenOption = async () => [RUN, true];
        let over = false;
        const loop = page.doBattle().then(async () => {
            while (!over) { await page.exchangeByte(TABLE); await sleep(5); }
        });
        setTimeout(() => page.skipTurnWait(), 100);
        const got = await game.turn(0x81);
        over = true;
        await loop;
        check(got === RUN, `The other player runs, at ${rtt} ms a byte: the game is told so (${got.toString(16)})`);
    };
    await Promise.all([turns(1), turns(5), turns(5.6), turns(9), run(1), run(3), run(6)]);
}
