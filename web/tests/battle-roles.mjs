// UDS room ownership fixes the battle seats; no hardware:
// node web/tests/battle-roles.mjs (also run by web/tests/run.mjs)

import { GSCBattling } from '../src/services/GSCBattling.js?v=153';
import { RBYBattling } from '../src/services/RBYBattling.js?v=153';
import { useVcForBattle } from '../src/services/VcTrading.js?v=153';
import { VcConnection } from '../src/services/VcConnection.js?v=153';
import { VcBoard } from '../src/services/VcBoard.js?v=153';
import { GB_START_FLAG, VC, ROOM, SESSION, PHASE } from '../src/services/VcWire.js?v=153';
import { enterRbyCableClub } from '../src/services/RBYCableClub.js?v=153';

const emptyWs = () => ({
    recvDict: {},
    sendDict: {},
    sent: [],
    sendData(tag, data) { this.sent.push([tag, Uint8Array.from(data)]); },
    sendGetData() {},
});

const makeBattle = (usb, ws, options = {}) => new RBYBattling(
    usb, ws, () => {}, 'battle', true, true, { language: 2, ...options },
);

export async function testBattleRoles(check) {
    // A 3DS joining the board's room is Player 1. It advertises the capability
    // without claiming a passive cable clock; the Game Boy side is forced P2.
    {
        const vcWs = emptyWs();
        const vc = makeBattle({}, vcWs, { canBeMaster: true });
        const link = {
            async exchange() { return 0xFE; },
            async peek() { return { result: 2, unit: 0xFE }; },
        };
        useVcForBattle(vc, link, 1, { canBePlayer1: true });
        vc.sendDataTransmitterInfo();
        const [, dti] = vcWs.sent.find(([tag]) => tag === vc.MSG_DTI) ?? [];
        const gb = makeBattle({}, emptyWs(), { canBeMaster: false });
        vc.peerCanBeMaster = false;
        vc.peerPrefersMaster = false;
        gb.peerCanBeMaster = true;
        gb.peerPrefersMaster = false;
        await Promise.all([vc.determinePlayer1(), gb.determinePlayer1()]);
        check(!vc.isDeviceMaster && vc.canBeMaster && !vc.prefersMaster
            && dti?.[0] === GSCBattling.CAN_BE_MASTER && dti[1] === GSCBattling.NO_MASTER_PREFERENCE,
        'a board-hosted room makes the joining 3DS advertise Player 1 without changing its cable clock');
        check(vc.isPlayer1 && !gb.isPlayer1,
            'the joining 3DS is Player 1 and the Game Boy is Player 2 automatically');
    }

    // Online the room opens once the seat is known: the page is told which, and a room that did not open ends the session.
    for (const player1 of [true, false]) {
        const asked = [];
        const battle = makeBattle({}, emptyWs());
        useVcForBattle(battle, { async exchange() { return 0xFE; } }, 1, {
            canBePlayer1: true, prefersPlayer1: true, async openRoom(first) { asked.push(first); return false; },
        });
        await battle.setPlayer1(player1);
        const entered = await battle.enterRoom();
        check(battle.prefersMaster && asked.length === 1 && asked[0] === player1 && entered === false && !(await battle.sitToTable()),
            `the page opens the room for ${player1 ? 'Player 1' : 'Player 2'}, and nothing goes on without it`);
    }

    // A 3DS hosting the room is always Player 2. A passive Game Boy takes
    // Player 1 in that direction; no preference negotiation is involved.
    {
        const calls = [];
        const passiveLink = {
            master: false,
            async setMaster(on) { calls.push(on); this.master = on; },
        };
        const vc = makeBattle({}, emptyWs());
        useVcForBattle(vc, {
            async exchange() { return 0xFE; },
            async peek() { return { result: 2, unit: 0xFE }; },
        }, 1, { canBePlayer1: false });
        const gb = makeBattle({ passiveLink }, emptyWs());
        vc.peerCanBeMaster = true;
        vc.peerPrefersMaster = false;
        gb.peerCanBeMaster = false;
        gb.peerPrefersMaster = false;
        await Promise.all([vc.determinePlayer1(), gb.determinePlayer1()]);
        check(!vc.canBeMaster && !vc.isPlayer1 && gb.isPlayer1
            && calls.join() === 'true' && passiveLink.master,
        'a 3DS hosting the room stays Player 2 and a capable Game Boy takes Player 1');
    }

    // The passive adapter must leave passive mode when the negotiated seat is Player 2.
    {
        const calls = [];
        const passiveLink = {
            master: true,
            async setMaster(on) { calls.push(on); this.master = on; },
        };
        const ws = emptyWs();
        ws.recvDict.WP11 = Uint8Array.of(0);
        const battle = makeBattle({ passiveLink }, ws, { canBeMaster: true });
        battle.peerCanBeMaster = true;
        battle.peerPrefersMaster = false;
        await battle.determinePlayer1();
        check(!battle.isPlayer1 && calls.length === 1 && calls[0] === false,
            'a server pick of Player 2 switches the passive Game Boy adapter to active mode');
    }

    // P1R follows the assigned seat, not isDeviceMaster. A 3DS whose page
    // still clocks the cable can be P1 and send its captured VC list to P2.
    {
        const vcRandom = Uint8Array.from([1, 3, 5, 7, 9, 11, 13, 15, 17, 19]);
        const serverRandom = new Uint8Array(10).fill(0xA0);
        const party = new Uint8Array(418);
        const patches = new Uint8Array(197);
        const battle = makeBattle({}, emptyWs(), { canBeMaster: true });
        battle.isP1P2BattleMode = true;
        battle._isPlayer1 = true;
        battle.isVersionCheckDone = true;
        battle.getRandomBattle = async () => new Uint8Array(serverRandom);
        battle.getP1RandomData = async () => { throw new Error('Player 1 must not wait for P1R'); };
        let sent = null;
        battle.sendP1RandomData = (data) => { sent = Uint8Array.from(data); };
        battle.readSection = async (index) => {
            if (index === 0) return new Uint8Array(vcRandom);
            return index === 1 ? new Uint8Array(party) : new Uint8Array(patches);
        };
        battle.checks.resetSpeciesItemList = () => {};
        Object.defineProperty(battle, 'utilsClass', { value: { applyPatches() {} }, configurable: true });
        const [[shared]] = await battle.battleStartingSequence(true);
        check(shared.every((byte, index) => byte === vcRandom[index])
            && sent?.every((byte, index) => byte === vcRandom[index]),
        '3DS Player 1 keeps the list returning from its VC game and sends it through P1R');
    }

    // The board-hosted room is a GB_START mode with the room comm id appended.
    {
        const board = new VcBoard();
        board.capabilities = new Set(['vc-host', 'vc-host-room']);
        let start = null;
        board._start = async (flags, title, name, hostCommId) => { start = { flags, title, name, hostCommId }; };
        board.startXfer({ title: 'POKEMON RED', name: 'Tester', hostCommId: 0x00171010 });
        check(board.supportsHostRoom && start?.flags === (GB_START_FLAG.SELF_PACED | GB_START_FLAG.HOST_ROOM)
            && start.hostCommId === 0x00171010,
        'VcBoard requests a board-hosted room with its comm id only after vc-host-room is advertised');

        const observed = [];
        board.addEventListener('state', (event) => observed.push(event.detail));
        board._onMessage(Uint8Array.of(
            VC.GB_STATE, 1,
            ROOM.JOINED, SESSION.JOINED, PHASE.IDLE, 1, 6,
            0x10, 0x10, 0x17, 0x00, // comm id 0x00171010
            0, 0, 0, 0, 0, 1, // seed, seeded, hosting
        ));
        check(observed[0]?.room === ROOM.JOINED && observed[0].hosting && observed[0].commId === 0x00171010
            && observed[0].gen === 1,
        'VcBoard reports a board-hosted room joined by the 3DS');

        const launches = [];
        const connection = new VcConnection({
            supportsHostRoom: true,
            async startXfer(options) { launches.push(options); },
        });
        await connection.start(1, { hostCommId: 0x00171010 });
        check(connection.hostedByBoard && launches[0]?.title === 'POKEMON RED'
            && launches[0].hostCommId === 0x00171010,
        'VcConnection starts the self-paced wrapper in the board-hosted room mode');
        const old = new VcConnection({ supportsHostRoom: false });
        let refused = null;
        try { await old.start(1, { hostCommId: 0x00171010 }); } catch (error) { refused = error; }
        check(refused?.code === 'host-room-unsupported',
            'VcConnection rejects board hosting on firmware that cannot open the room');
    }

    // A board-hosted room makes the Game Boy the active Player 2, even when
    // its adapter has passive mode available.
    {
        const reset = [];
        const gbLink = {
            passiveLink: {
                master: true,
                async setMaster(on) { reset.push(on); this.master = on; },
            },
            async writeByte() {},
            async readByte() { return 0; },
        };
        const result = await enterRbyCableClub(gbLink, { stopped: () => true, forceActive: true });
        check(result === null && reset.join() === 'false' && !gbLink.passiveLink.master,
            'board-hosted rooms switch a passive Game Boy adapter to active Player 2 mode');
    }

    // Raw payload transport: batching and the atomic loader poll share the
    // existing GB_RAW status reply, leaving older firmware on the byte path.
    {
        const calls = [];
        const connection = new VcConnection({
            async raw(mode, bytes = null) {
                calls.push({ mode, bytes: bytes ? Array.from(bytes) : [] });
                if (mode === 5) return Math.min(3, bytes.length);
                if (mode === 6) {
                    const poll = calls.filter((call) => call.mode === 6).length;
                    return poll === 1 ? 0x1FF : poll === 2 ? 0x200 : 0x455;
                }
                if (mode === 7) return 0x03010203;
                return 0;
            },
        });
        check(await connection.exchangeRawBatch(Uint8Array.of(1, 2, 3, 4)) === 3
            && calls[0].mode === 5 && calls[0].bytes.join() === '1,2,3,4',
        'VcConnection sends a bounded raw batch and returns the accepted count');
        const reply = await connection.rawPoll();
        const queued = await connection.rawPoll();
        const replyQueued = await connection.rawPoll();
        const drained = await connection.rawDrain();
        check(reply.kind === 'reply' && reply.byte === 0xFF
            && queued.kind === 'queued' && replyQueued.kind === 'reply-queued'
            && replyQueued.byte === 0x55 && calls[1].mode === 6
            && drained.join() === '1,2,3',
        'VcConnection decodes atomic loader replies, queued idle, and a combined reply plus queue');
    }
}
