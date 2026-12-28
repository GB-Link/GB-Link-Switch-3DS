// Tests for the page's browser-emulator link to a 3DS; no ROM or hardware:
// node web/tests/vc-emulator-link.mjs (also run by web/tests/run.mjs)

import { VcBattleRandom, battleRandomHook } from '../src/services/VcBattleRandom.js?v=108';
import { VcEmulatorLink } from '../src/services/VcEmulatorLink.js?v=109';
import { VcBoard } from '../src/services/VcBoard.js?v=111';
import { VC, ROOM } from '../src/services/VcWire.js?v=111';

const SEED = 0x12345678;
const SECOND_SEED = 0x90abcdef;

const gen1Rom = () => {
    const rom = new Uint8Array(0x8000);
    const title = 'POKEMON RED';
    for (let i = 0; i < title.length; i++) rom[0x134 + i] = title.charCodeAt(i);
    rom[0x14a] = 1;
    // End of BattleRandom, as it appears in every Gen 1 version.
    rom.set([0xfe, 0x09, 0x7e, 0xc1, 0xe1, 0xd8], 0x100);
    return rom;
};

class FakeBoard {
    constructor(seed) {
        this.seed = seed;
        this.state = null;
        this.listeners = new Set();
        this.xfers = [];
        this.stopped = false;
    }

    addEventListener(type, listener) { if (type === 'state') this.listeners.add(listener); }
    removeEventListener(type, listener) { if (type === 'state') this.listeners.delete(listener); }
    emit(state) {
        this.state = state;
        for (const listener of this.listeners) listener({ detail: state });
    }

    async startXfer() {
        // The real wrapper can report its joined state in the same read as the
        // GB_START acknowledgement, before startXfer's promise resolves.
        this.emit({
            room: ROOM.JOINED, session: 2, phase: 0, gen: 1, channel: 6,
            commId: 0x00171010, seeds: true, seed: this.seed, hosting: false,
        });
    }

    async xfer(byte) {
        this.xfers.push(byte);
        await Promise.resolve();
        return { byte: (byte + 1) & 0xff, phase: 0 };
    }

    async stop() { this.stopped = true; }
}

class FakeEmulator {
    constructor(rom) {
        this.rom = rom;
        this.hookAt = -1;
        this.handler = null;
        this.clock = null;
        this.later = false;
        this.answers = [];
        this.writes = [];
    }

    writeRom(offset, value) {
        this.writes.push([offset, value]);
        return true;
    }

    setRomHook(offset, handler = null) {
        this.hookAt = offset;
        this.handler = handler;
        return true;
    }

    setLinkClockHandler(handler, later = false) {
        this.clock = handler;
        this.later = later;
    }

    answerLink(byte) {
        this.answers.push(byte);
        return true;
    }
}

export async function testVcEmulatorLink(check) {
    const rom = gen1Rom();
    const hook = battleRandomHook(rom);
    check(hook >= 0, 'a Gen 1 ROM has a BattleRandom hook');

    const board = new FakeBoard(SEED);
    const emulator = new FakeEmulator(rom);
    const link = new VcEmulatorLink(board, emulator);
    let unseeded = 0;
    link.onUnseeded = () => { unseeded++; };
    await link.start({ title: 'POKEMON RED' });

    check(emulator.writes[0]?.join() === `${hook},201`,
        'the emulator link patches the VC BattleRandom ret c to ret');
    check(emulator.hookAt === hook && link._seed === SEED && link._random instanceof VcBattleRandom,
        'the link keeps the room seed that arrived before startXfer returned');

    const expected = new VcBattleRandom(SEED);
    check(emulator.handler(0) === expected.next() && link._random.state === expected.state,
        'the emulated cartridge draws from the room seeded VC generator');
    check(emulator.clock(0x5a) === -2 && emulator.later,
        'the browser game can hold a cable transfer for the board');
    await link._queue;
    check(board.xfers.join() === '90' && emulator.answers.at(-1) === 0x5b,
        'a transfer is sent to the board and its reply returned to the game');

    board.emit({
        room: ROOM.JOINED, session: 2, phase: 0, gen: 1, channel: 6,
        commId: 0x00171010, seeds: true, seed: SECOND_SEED, hosting: false,
    });
    const expectedSecond = new VcBattleRandom(SECOND_SEED);
    check(emulator.handler(0) === expectedSecond.next() && link._random.state === expectedSecond.state,
        'a new room seed replaces the generator');

    board.emit({
        room: ROOM.JOINED, session: 2, phase: 0, gen: 1, channel: 6,
        commId: 0x00171010, seeds: false, seed: null, hosting: false,
    });
    check(unseeded === 1 && emulator.handler(0) === -1,
        'old firmware without a seed leaves the game on its own random numbers and reports it');

    await link.stop();
    check(emulator.writes.at(-1)?.join() === `${hook},216` && emulator.hookAt === -1,
        'stopping restores the stock BattleRandom ret c and removes the hook');
    check(emulator.clock === null && board.listeners.size === 0 && board.stopped,
        'stopping releases the link, board listener and emulator cable handler');
}

export async function testVcBoardStateRace(check) {
    const board = new VcBoard();
    const message = Uint8Array.of(
        VC.GB_STATE, 1,
        ROOM.JOINED, 2, 0, 1, 6,
        0x10, 0x10, 0x17, 0x00,
        0x78, 0x56, 0x34, 0x12,
        1, 0,
    );
    board._request = async (type) => {
        if (type === VC.GB_START) {
            board._onMessage(message);
            return Uint8Array.of(VC.STATUS, 0, 0, 0, 0);
        }
        return Uint8Array.of(VC.STATUS, 0, 0, 0, 0);
    };
    await board.startXfer({ title: 'POKEMON RED' });
    check(board.state?.room === ROOM.JOINED && board.state?.seed === SEED,
        'VcBoard keeps a joined state that arrived before GB_START replied');
    await board.stop();
}
