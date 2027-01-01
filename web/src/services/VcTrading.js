/**
 * The 3DS as the local game of a trade or battle. The ESP32 board stands in for the 3DS's game as a Game Boy on the other end of a
 * cable, and expects this end to behave as a real game clocking it does (VcGame). The trade and battle code keeps its data, checks
 * and server messages; only the parts that talk to the Game Boy are replaced here, by the game's own routines: the receptionist,
 * the table's syncs, the blocks, and the menus' choices and battle actions, which are nybble syncs.
 *
 * In a sync each game sends its value until it sees the other's. The board shows the 3DS's value before this end sends its own
 * (VcGame.peek), so against another player the 3DS's choices and actions go out first and the other player's go into the 3DS's syncs
 * once they come, in the order a Game Boy's trade and battle go with any other device's, another 3DS included.
 *
 * At the table the 3DS's block is read from the board before the other player's goes in (VcGame.blockAhead), so both games get each
 * other's real party at the first table, as in any synchronous exchange: `swapSection` gives the other player our section for theirs.
 * A board without that look only works buffered, where a first pass does nothing but swap the parties.
 */
import { VcGame } from './VcGame.js?v=153';
import { PokemonNamesForGen } from './TextConversions.js?v=153';
import { sleep } from './Timers.js?v=153';
import { TradingProtocol } from './TradingProtocol.js?v=153';

const CANCEL = 0x0F;
const ACCEPT = 0x02;
const DECLINE = 0x01;

// What each generation's game sends, by phase: the receptionist's sync, the nybble ranges of the Trade Center and the Colosseum,
// and what the pool is told after a trade
const GEN = {
    1: { wait: 0x60, waitNybble: 0, trade: 0x60, battle: 0x60, poolSuccess: 0x61 },
    2: { wait: 0x60, waitNybble: 1, trade: 0x70, battle: 0x80, poolSuccess: 0x91 },
};
const ROOM = { TRADE: 0, BATTLE: 1 };
const ROOM_NAME = ['Trade Center', 'Colosseum'];
// From a closed menu or a battle back to the table no game transfers for at least this long (the screen changes, the walk), and
// the board takes the pause for the end of the menu's exchanges
const WALK_MS = 1000;
// Units after our ten random numbers (uds-wire.c). In the 3DS's room its list ends three after them. In the board's room the board fills
// the 3DS's list itself, and one unit more has the 3DS wait for our party with that unit as its last, not with an FD (VcGame FILLERS).
const LIST_PADDING = 3;
const LIST_PADDING_HOSTED = 1;
// A game back at the table after a battle goes on within this long; one still in the battle waits for its player
const BATTLE_END_LOOK_MS = 1500;

const newGame = (link, stopped) => new VcGame((byte) => link.exchange(byte), {
    stopped,
    look: (high, answer) => link.peek(high, answer),
    ahead: link.readsAhead ? (from, hold) => link.ahead(from, hold) : null,
    atBlocks: () => link.atBlocks !== false,
});

/**
 * Gen 1's Cable Club up to its room when the 3DS's player picks the room, or follows another console's pick (two consoles linked
 * through one page): the receptionist, then the link menu with nothing pressed here until `pick()` gives the other console's
 * selection (VcGame.followLinkMenu). Resolves with the game, which the room's session goes on with (useVcForTrade or useVcForBattle
 * with { game }), and the selection the 3DS went with: D0 | cursor (0 Trade Center, 1 Colosseum, 2 Cancel), 04 for A, 08 for B.
 */
export async function enterVcCableClub(link, { stopped, pick }) {
    const game = newGame(link, stopped);
    await game.role();
    await game.syncNybble(GEN[1].wait, GEN[1].waitNybble);
    const selection = await game.followLinkMenu(pick);
    return { game, selection };
}

/**
 * The parts of a session that reach the 3DS: the room, the table and the blocks. `link`: the board, as VcConnection gives it:
 * exchange(byte) => Promise<reply>, one transfer; peek(high, answer) => Promise<{result, unit}>, a look at the 3DS's next unit;
 * readsAhead and ahead(from, hold) => Promise<units>, the 3DS's next block; atBlocks, false until the board is at the blocks;
 * hostedByBoard, true when the 3DS has joined the board's room.
 * `game`: enterVcCableClub's, when the 3DS is already in the room. `roomOpen`: the board has joined the 3DS's room.
 * `openRoom`: async (player1) => boolean, for a room that opens only once the 3DS's seat is known: the board's for Player 1 to
 * join, or the 3DS's own. False ends the session.
 * `prefersBuffered`: the mode the player set, true or false; null plays the other player's.
 */
function useVcLink(session, link, gen, room, { game: entered = null, roomOpen = false, openRoom = null, prefersBuffered = null } = {}) {
    const rules = GEN[gen];
    const stopped = () => session.stopTrade;
    const game = entered ?? newGame(link, stopped);
    game.stopped = stopped;
    const high = room === ROOM.BATTLE ? rules.battle : rules.trade;
    const vc = { game, rules, high, inRoom: false, syncsDone: 0, leftMenu: false };
    // The table's blocks: the random list, the party, the patch lists, and a Gen 2 trade's mail
    const lastBlock = gen === 2 && room === ROOM.TRADE ? 3 : 2;
    const synchronous = (self) => self.isLinkTrade && !self.isBuffered;
    session.vcGame = game;
    session.isVc = true;
    // With the 3DS's blocks ahead either mode works: the player's (`prefersBuffered`), or with none the other player's. Without them
    // only buffered does, and the other player's page is told so.
    session.forcesBuffered = !link.readsAhead;
    if (session.isLinkTrade) session.isBuffered = !link.readsAhead || prefersBuffered === true;
    session.followsPeerMode = Boolean(link.readsAhead) && prefersBuffered === null;
    if (link.readsAhead) session.clientType |= TradingProtocol.CLIENT_TYPE_READS_AHEAD;
    // The session's waits keep their time behind another tab, as the link's do (Timers.js)
    session.sleep = sleep;

    // Nothing is clocked to keep the 3DS's game going: it waits for this end as for a player
    session.exchangeByte = async function () {
        await sleep(20);
        return this.NO_INPUT;
    };

    session.enterRoom = async function () {
        if (entered) return inRoom(this);
        if (openRoom && !(await openRoom(Boolean(this.isPlayer1)))) return false;
        const name = ROOM_NAME[room];
        // Korea got Gold and Silver only: a Korean game that trades as Gen 1 is one of them in the Time Capsule, which has no menu
        const capsule = gen === 1 && this.language === PokemonNamesForGen.KOREAN_LANGUAGE;
        if (roomOpen) this.onStatus?.(gen === 1 && !capsule ? `Pick the ${name} on the 3DS` : 'Linking with the 3DS…');
        else this.onStatus?.('Host a Cable Club room on the 3DS', 'active', capsule
            ? 'Talk to the Time Capsule receptionist on the 3DS.'
            : `Talk to the Cable Club receptionist on the 3DS and pick the ${name}.`);
        try {
            await game.role();
            this.log('3DS: linked. Waiting at the receptionist…');
            await game.syncNybble(rules.wait, rules.waitNybble);
            let theirs;
            if (gen === 1) {
                // The Cable Club menu, our room chosen
                const selection = await game.followLinkMenu(() => 0xD0 | 0x04 | room);
                theirs = selection & 0x08 ? null : selection & 0x03; // B leaves the menu
            } else {
                theirs = (await game.ensureSync(room + 1)) - 1;
            }
            if (theirs !== room) {
                const other = ROOM_NAME[theirs] ?? 'another room';
                this.log(`[ERROR] The 3DS chose the ${other}. Pick the ${name} on the 3DS.`);
                this.onStatus?.(`The 3DS is in the ${other}`, 'error', `Pick the ${name} on the 3DS.`);
                this.stopTrade = true;
                return false;
            }
            return inRoom(this);
        } catch (error) {
            if (error?.isStop) return false;
            throw error;
        }
    };

    const inRoom = (self) => {
        vc.inRoom = true;
        self.onStatus?.(room === ROOM.BATTLE ? 'Sit at the battle table on the 3DS' : 'Walk to the trade table on the 3DS', 'active');
        return true;
    };

    // The table: Gen 2 syncs 5 then 6 in the room's range, Gen 1 syncs once. From a finished battle to the next, the first is already done.
    const sit = async function () {
        if (!vc.inRoom) return false;
        const skip = vc.syncsDone;
        vc.syncsDone = 0;
        try {
            if (vc.leftMenu && skip < 1) await game.pause(WALK_MS);
            vc.leftMenu = false;
            if (gen === 2) {
                if (skip < 1) await game.syncNybble(high, 5);
                await game.syncNybble(high, 6);
                // The clocking side's two transfers before the blocks (Gen2ToGen2LinkComms)
                await game.frames(3);
                await game.send(0x00);
                await game.send(0x00);
                await game.frames(3);
            } else if (skip < 1) {
                // Past this sync a game stays in step for a few seconds only: each 0.68 s without a unit counts as a byte of its first
                // block. In the sync Gen 1 waits without a limit, so a wait for the other player belongs in front of it.
                await this.beforeTable?.();
                if (this.stopTrade) return false;
                await game.syncNybble(high, 0);
            }
            // What the first block needs of the other player or the server may take any time
            await game.waitAtTable();
            return true;
        } catch (error) {
            if (error?.isStop) return false;
            throw error;
        }
    };
    session.sitToTable = sit;
    session.sitToTableWithTimeout = sit;

    // What a block carries of a section: all but the positions this game leaves out (a Japanese game's)
    const onDevice = (section, length, fillers) => {
        const device = [];
        for (let i = 0; i < length;) {
            device.push(section[i] ?? VcGame.NO_BYTE);
            i++;
            if (fillers[i]) i += fillers[i][0];
        }
        return device;
    };
    const fromDevice = (device, length, fillers) => {
        const out = [];
        for (let at = 0; out.length < length; at++) {
            const fill = fillers[out.length];
            if (fill) for (let j = 0; j < fill[0] && out.length < length; j++) out.push(fill[1]);
            if (out.length < length) out.push(device[at] ?? VcGame.NO_BYTE);
        }
        return new Uint8Array(out);
    };

    /**
     * Our section `index` for the other player's, checked for the game: here over the trade server, with the messages of any
     * synchronous exchange. The whole of our section is there already and stands in for the game that would clock it out.
     */
    session.swapSection ??= async function (index, own) {
        const length = own.length;
        const device = onDevice(own, length, this.SECTION_FILLERS?.[index] || {});
        await this.synchSynchSection(index);
        if (this.stopTrade) throw new Error('Trade stopped');
        const idle = this.exchangeByte;
        let at = 1;
        this.exchangeByte = async function () { return device[at++] ?? this.NO_DATA; };
        try {
            const [, theirs] = await this.synchExchangeSection(index, length, device[0]);
            return theirs;
        } finally {
            this.exchangeByte = idle;
        }
    };

    // A block as the game sends it: its preamble, then the section without the positions a Japanese game leaves out.
    // `raw` sends the source bytes as they stand (no checks); it is used for the VC-side ACE trigger party.
    const exchangeSection = async function (index, dataToSend, skipSync, raw) {
        if (this.stopTrade) throw new Error('Trade stopped');
        const bufferedRead = this.isBuffered || skipSync || !this.isLinkTrade || index === 0;
        const length = this.getSectionLength(index, bufferedRead);
        const fillers = this.SECTION_FILLERS?.[index] || {};
        if (raw) this.log(`3DS raw section ${index}: sending ${length} bytes`);
        if (!raw) this.prepareChecksForSection?.();
        if (!raw && index === 2 && this.replacesNames) {
            if (this.bufferedOtherData?.[index]) this.neutralizeNicknamePatches(this.bufferedOtherData[index]);
            if (dataToSend) dataToSend = this.neutralizeNicknamePatches(new Uint8Array(dataToSend));
        }
        const starter = this.getSectionStarter(index);
        const preamble = this.SPECIAL_SECTIONS_PREAMBLE_LEN[index] ?? this.SPECIAL_SECTIONS_PREAMBLE_LEN[this.SPECIAL_SECTIONS_PREAMBLE_LEN.length - 1];
        const inStep = !raw && synchronous(this);
        const synced = inStep && !skipSync && (index > 0 || !this.useNewProtocol);
        // The 3DS's whole block is in before ours goes out, at the first table and at each one after a trade, whose party for the 3DS
        // is here already. Not the random section: it goes both ways at once, and no trade uses it: the server's stands in for the 3DS's
        const padding = index !== 1 ? 0 : link.hostedByBoard ? LIST_PADDING_HOSTED : LIST_PADDING;
        const ahead = inStep && index > 0
            ? await game.blockAhead(starter, onDevice([], length, fillers).length, preamble, padding) : null;
        let swapped = null;
        if (synced) {
            swapped = await this.swapSection(index, ahead ? fromDevice(ahead, length, fillers) : dataToSend);
            if (this.stopTrade) throw new Error('Trade stopped');
            if (index === 1) this.peerPartyData = new Uint8Array(swapped);
            else if (index === 2) this.peerPatchData = new Uint8Array(swapped);
            else if (index === this.getMailSectionId()) this.peerMailData = new Uint8Array(swapped);
        }
        const useBuffered = !raw && this.isBuffered && this.bufferedOtherData && this.bufferedOtherData[index];
        const source = useBuffered ? this.bufferedOtherData[index] : dataToSend;
        const checker = this.getSectionChecker(index, bufferedRead);
        let sending;
        if (raw) {
            if (!source || source.length !== length) {
                throw new Error(`The raw VC section ${index} is not ${length} bytes.`);
            }
            sending = new Uint8Array(length);
            sending.set(source);
        } else if (synced) {
            sending = swapped;
            this.fedSections[index] = new Uint8Array(sending);
        } else {
            sending = this.checkedSectionData(source || [], length, fillers, checker, index);
            this.fedSections[index] = new Uint8Array(sending);
        }

        const device = onDevice(sending, length, fillers);
        const block = Uint8Array.from([...new Array(preamble).fill(starter), ...device]);
        const progress = (done) => {
            const received = Math.min(length, Math.max(0, done - preamble));
            this.onProgress?.(index, received, length);
            if (raw && received && received % 64 === 0) this.log(`3DS raw section ${index}: ${received}/${length}`);
        };
        let received;
        try {
            const mail = gen === 2 && room === ROOM.TRADE && index === this.getMailSectionId();
            received = mail ? await game.exchangeAll(block, progress, preamble) : await game.exchangeBytes(block, progress);
            if (!raw && synchronous(this) && index < lastBlock) game.hold();
        } catch (error) {
            if (error?.isStop) throw new Error('Trade stopped');
            throw error;
        }
        const fillersIn = starter === VcGame.PREAMBLE ? [VcGame.PREAMBLE] : [starter, VcGame.NO_DATA];
        const data = VcGame.afterPreamble(received, device.length, fillersIn);
        this.onProgress?.(index, length, length);
        if (raw) this.log(`3DS raw section ${index}: complete`);
        return fromDevice(data, length, fillers);
    };
    session.readSection = function (index, dataToSend, skipSync = false) {
        return exchangeSection.call(this, index, dataToSend, skipSync, false);
    };
    session.readVcSectionRaw = function (index, dataToSend, skipSync = false) {
        return exchangeSection.call(this, index, dataToSend, skipSync, true);
    };

    return vc;
}

/**
 * Puts a trade (GSCTrading, RBYTrading) on the 3DS. `link`: the board (useVcLink). `gen`: the generation the game trades as (1 or 2;
 * a Gen 2 game in the Time Capsule trades as Gen 1). `game`: enterVcCableClub's, when the 3DS is already in the Trade Center.
 */
export function useVcForTrade(trading, link, gen, options = {}) {
    const vc = useVcLink(trading, link, gen, ROOM.TRADE, options);
    const { game, rules } = vc;
    const base = rules.trade;
    const STOP = base | CANCEL;
    if (trading.isLinkTrade && link.readsAhead) {
        // Buffered, as the other player asked for: the 3DS waits at the table until their party is there, and needs no first pass
        trading.getEarlyPeerData = function () {
            this.onStatus?.('Waiting for the other player…');
            return this.waitForMessage(this.MSG_FLL, Infinity);
        };
    }
    if (trading.isLinkTrade && gen === 1) {
        // What both players have to settle first (see beforeTable in useVcLink): the mode, and buffered the other player's party
        trading.beforeTable = async function () {
            if (this.bufferedOtherData) return;
            this.onStatus?.('Walk to the trade table on the 3DS', 'active', 'The trade starts once the other player is ready.');
            await this.negotiation?.catch(() => {});
            if (!this.isBuffered || this.stopTrade || !link.readsAhead) return;
            const party = await this.waitForMessage(this.MSG_FLL, Infinity);
            if (party) this.ws.recvDict[this.MSG_FLL] ??= party;
        };
    }

    // The counter the menu's messages carry: a link trade and Gen 1's pool share one chain for all of them
    const counter = () => {
        if (trading.isLinkTrade || gen === 1) {
            const value = trading.ownCounterId;
            trading.ownCounterId = (value + 1) % 256;
            return value;
        }
        const value = trading.tradeCounter;
        trading.tradeCounter = (value + 1) & 0xFF;
        return value;
    };

    // A pool server's answer, fetched as each generation's trade fetches it
    const serverReply = async (tag) => {
        if (gen === 2) return trading.getServerData(tag);
        delete trading.ws.recvDict[tag];
        trading.ws.sendGetData(tag);
        return trading.waitForMessage(tag, 5000).catch(() => null);
    };

    // The other player's choice: [choice, Pokémon data, valid]
    const peerChoice = async () => {
        if (gen === 2) return trading.getChosenMon();
        const data = await trading.getCounterMessage(trading.MSG_CHC, { timeoutMs: 600000 });
        if (!data || data.length < 2) return null;
        return [data[1], data.slice(2), true];
    };

    const peerAnswer = async (tag) => {
        if (gen === 2 && tag === trading.MSG_ACP) return trading.getAccepted();
        if (gen === 2 && tag === trading.MSG_SUC) return trading.getSuccess();
        const data = await trading.getCounterMessage(tag, { timeoutMs: 120000 });
        return data && data.length >= 2 ? data[1] : null;
    };

    const sendChoice = (choice) => {
        const pokemonData = choice === STOP ? new Uint8Array([choice]) : trading.extractSinglePokemon(choice);
        const chc = new Uint8Array(1 + pokemonData.length);
        chc[0] = counter();
        chc.set(pokemonData, 1);
        trading.ws.sendData(trading.MSG_CHC, chc);
    };

    // As after a Game Boy's cancel: the pool deals a new connection another Pokémon, for the next sit
    const newPoolPokemon = async function () {
        this.bufferedOtherData = null;
        delete this.ws.recvDict[this.MSG_POL];
        const url = this.ws.url;
        this.ws.disconnect();
        await sleep(500);
        await this.ws.connect(url);
    };

    // Pool trade: the pool's Pokémon is ours (first in the party); the 3DS's player picks theirs, or cancels, which the pool answers
    // with its own CANCEL so that both games leave the menu
    const poolMenu = async function () {
        while (!this.stopTrade) {
            this.onStatus?.('Pick a Pokémon on the 3DS');
            const theirs = await game.peek(base);
            if (theirs === VcGame.PREAMBLE) {
                this.log('[ERROR] The 3DS left the trade menu.');
                return;
            }
            if (theirs === STOP) {
                await game.syncNybble(base, CANCEL);
                this.log('The 3DS cancelled the trade. The pool offers another Pokémon at the next sit.');
                this.onStatus?.('Sit at the table again on the 3DS', 'active', 'The pool offers another Pokémon at the next sit.');
                await newPoolPokemon.call(this);
                return;
            }
            this.log(`3DS offered slot ${(theirs & 0x0F) + 1}`);
            sendChoice(theirs);
            await game.syncNybble(base, 0);

            // The pool's verdict on what the 3DS offers comes before the 3DS's own: ours is the pool's
            this.ws.sendData(this.MSG_ACP, new Uint8Array([counter(), base | ACCEPT]));
            const verdict = await serverReply(this.MSG_ACP);
            const poolAccepts = verdict && verdict.length >= 2 && (verdict[1] & 0x0F) === ACCEPT;
            if (!poolAccepts) this.log('The pool declined this Pokémon.');
            this.onStatus?.('Confirm the trade on the 3DS');
            const answer = await game.syncNybble(base, poolAccepts ? ACCEPT : DECLINE);
            if (!(poolAccepts && answer === ACCEPT)) {
                this.log('Trade declined. Back to the selection.');
                this.onStatus?.('Trade declined — pick another Pokémon');
                continue;
            }
            this.onStatus?.('Trading…');
            // The game's check after the trade gets its own value back, as a Game Boy's does
            const success = await game.peek(base);
            await game.syncNybble(base, success & 0x0F);
            this.ws.sendData(this.MSG_SUC, new Uint8Array([counter(), rules.poolSuccess]));
            await serverReply(this.MSG_SUC);
            this.bufferedOtherData = null;
            this.peerPartyData = null;
            this.log('Trade round completed successfully!');
            this.onStatus?.('Trade complete!', 'success');
            break;
        }
    };

    // Link trade, as a Game Boy's goes (GSCTrading.linkTradeMenuLoop): the 3DS's choice goes to the other player, theirs into the
    // 3DS's sync; then the same for the answers
    const linkMenu = async function () {
        if (this.cancelCurrentTrade) {
            // The first pass only swapped the parties: both leave the menu, then sit again for the real trade
            this.cancelCurrentTrade = false;
            this.log('First pass done: the parties are swapped. Cancel on the 3DS, then sit at the table again.');
            this.onStatus?.('Select CANCEL on the 3DS', 'active', 'This first pass only swaps the parties. Then sit at the table again for the real trade.');
            while (!this.stopTrade && (await game.syncNybble(base, CANCEL)) !== CANCEL) { /* back to the selection */ }
            return;
        }
        // A CANCEL always closes the menu, also when the other player picked a Pokémon in the same exchange (the game alone keeps the
        // player who cancelled on CANCEL). The other game gets the cancel and shows its menu again. Until that player chooses again
        // (setPeerAway) a pick on the 3DS is answered with CANCEL here and goes nowhere, and CANCEL closes the menu too. Each choice
        // sent still meets one of the other player's.
        const closed = () => this.onStatus?.('Trade menu closed', 'active', 'Sit at the table again on the 3DS to trade.');
        this.clearPeerAway();
        const askForPick = () => this.onStatus?.('Pick a Pokémon on the 3DS');
        while (!this.stopTrade) {
            if (this.peerAway) this.onStatus?.('The other player cancelled', 'active', 'Wait until they choose again, or select CANCEL on the 3DS.');
            else askForPick();
            const ours = await game.peek(base);
            if (ours === VcGame.PREAMBLE) {
                this.log('[ERROR] The 3DS left the trade menu.');
                return;
            }
            this.log(`3DS selected 0x${ours.toString(16)}`);
            if (this.peerAway) {
                if (ours === STOP) this.clearPeerAway();
                await game.syncNybble(base, CANCEL);
                if (ours === STOP) {
                    this.log('Closing the trade menu.');
                    closed();
                    return;
                }
                this.log('The other player has not chosen again yet: the 3DS gets CANCEL back.');
                continue;
            }
            sendChoice(ours);

            this.onStatus?.("Waiting for the other player's choice…");
            const peer = await peerChoice();
            if (!peer) {
                this.log("Failed to get the other player's selection");
                return;
            }
            const [theirChoice, theirPokemon, theirValid] = peer;
            this.log(`The other player selected 0x${theirChoice.toString(16)}`);

            if (ours === STOP || theirChoice === STOP) {
                await game.syncNybble(base, CANCEL);
                if (ours === STOP) {
                    this.log(theirChoice === STOP ? 'Both players cancelled - closing the trade menu.'
                        : 'The 3DS cancelled - closing the trade menu (the other player had picked a Pokémon).');
                    closed();
                    return;
                }
                this.log('The other player cancelled.');
                this.setPeerAway(askForPick);
                continue;
            }
            await game.syncNybble(base, theirChoice & 0x0F);

            this.onStatus?.('Accept or decline the trade on the 3DS');
            let ourAnswer = await game.peek(base, [DECLINE, ACCEPT]);
            if (!theirValid) ourAnswer = base | DECLINE;
            this.ws.sendData(this.MSG_ACP, new Uint8Array([counter(), ourAnswer]));
            this.onStatus?.('Waiting for the other player to confirm…');
            let theirAnswer = await peerAnswer(this.MSG_ACP);
            if (theirAnswer === null) {
                this.log("Failed to get the other player's answer");
                return;
            }
            if (!theirValid) theirAnswer = base | DECLINE;
            await game.syncNybble(base, theirAnswer & 0x0F);
            const accepted = (ourAnswer & 0x0F) === ACCEPT && (theirAnswer & 0x0F) === ACCEPT;
            if (!accepted) {
                this.log('Trade declined.');
                this.onStatus?.('Trade declined — pick another Pokémon');
                continue;
            }

            this.log('Trade accepted by both parties!');
            this.onStatus?.('Trading…');
            if (gen === 2) await this.exchangeNeedData(ours, theirChoice, theirPokemon);
            else await this.exchangeNeedData(ours, theirChoice);
            // The game's check after the trade gets its own value back, as a Game Boy's does
            const success = await game.peek(base);
            this.ws.sendData(this.MSG_SUC, new Uint8Array([counter(), success]));
            await game.syncNybble(base, success & 0x0F);
            await peerAnswer(this.MSG_SUC);
            this.completedTradeCount++;
            this.gbPartyData = null;
            this.log('Trade completed successfully!');
            this.onStatus?.('Trade complete!', 'success');
            return;
        }
    };

    const run = (menu) => async function () {
        this.onExchangeDone?.();
        try {
            await menu.call(this);
        } catch (error) {
            if (!error?.isStop) throw error;
        } finally {
            vc.leftMenu = true;
        }
    };
    trading.tradeMenuLoop = run(function () { return this.isLinkTrade ? linkMenu.call(this) : poolMenu.call(this); });
    trading.linkTradeMenuLoop = run(linkMenu);
    return trading;
}

/**
 * Puts a battle (GSCBattling, RBYBattling) on the 3DS. `link`: the board (useVcLink). The UDS room owner fixes its seat: a 3DS
 * joining the board's room is Player 1 (`canBePlayer1`), while a 3DS hosting the room is Player 2. `game`: enterVcCableClub's,
 * when the 3DS is already in the Colosseum. `buffered`: the parties go buffered, also with a board that shows the 3DS's blocks ahead.
 */
export function useVcForBattle(battling, link, gen, { canBePlayer1 = false, prefersPlayer1 = false, buffered = false, ...options } = {}) {
    const vc = useVcLink(battling, link, gen, ROOM.BATTLE, options);
    const { game, high } = vc;
    battling._canBeMaster = Boolean(canBePlayer1);
    battling._prefersMaster = Boolean(canBePlayer1 && prefersPlayer1);
    battling.canDropCommands = false;
    if (buffered) {
        battling.isBuffered = battling.forcesBuffered = true;
        battling.followsPeerMode = false;
    }
    battling.endBattle = async () => {};
    // The 3DS has sat down: its table's sync has begun, and waits for ours
    battling.seated = async () => {
        await game.pause(WALK_MS);
        await game.peek(high);
    };

    // Both games' last values could have been the table's first sync (GSCBattling.hasBattleEnded): a game back at the table goes on at
    // once, Gen 2 to the table's second sync, Gen 1 to the blocks, where a battle's next turn waits for its player
    const battleOver = async () => {
        const next = await game.look(high, BATTLE_END_LOOK_MS);
        return gen === 2 ? next === (high | 6) : next === VcGame.PREAMBLE;
    };

    if (link.readsAhead) {
        // Buffered, as the other player asked for: the 3DS waits at the table until their party is there. Not as Player 2 of two: Player 1
        // sends its random list, which opens the 3DS's exchange, only once it has the 3DS's party.
        const bufferedBattle = battling.bufferedBattle;
        battling.bufferedBattle = async function () {
            if (this.otherPokemon === null && !this.storedPeerFll && !(this.isP1P2BattleMode && !this.isPlayer1)) {
                this.onStatus?.("Waiting for the other player's battle data…");
                this.storedPeerFll = await this.forceReceiveTag(this.MSG_FLL, false, Infinity);
                if (!this.storedPeerFll) throw new Error('Battle stopped');
            }
            return bufferedBattle.call(this);
        };
    }

    battling.doBattle = async function (close = false) {
        this.onExchangeDone?.();
        this.initialSitPosition = 0;
        this.currOwnMonIndex = 0;
        this.currOtherMonIndex = 0;
        try {
            if (close) {
                // The placeholder party is not the other player's: the 3DS runs from it, and the next battle uses their data
                this.log('Battling the placeholder party: the 3DS leaves it after one action.');
                this.onStatus?.('Pick any action on the 3DS', 'active', 'This first battle only swaps the parties. Then start a battle again.');
                await game.syncNybble(high, this.STOP_BATTLE & 0x0F);
                this.resetTrade();
                this.exitOrNew = true;
                this.log('Battle closed.');
                return;
            }
            while (!this.stopTrade) {
                this.onStatus?.('Choose an action on the 3DS', 'active');
                this.log('Waiting for the action selected on the 3DS...');
                const sent = await game.peek(high);
                this.log(`3DS selected battle action: 0x${sent.toString(16)}`);
                if (sent === VcGame.PREAMBLE) {
                    // Back at the table already: the last sync was its first
                    vc.syncsDone = 1;
                    this.exitOrNew = true;
                    this.log('Battle over. The 3DS is back at the table.');
                    break;
                }
                this.sendChosenOption(sent);
                this.onStatus?.("Waiting for the other player's action…", 'active');
                const data = await this.getChosenOption();
                if (!data) {
                    if (!this.stopTrade) this.log("[ERROR] The other player's action never arrived - leaving the battle.");
                    break;
                }
                const [received, valid] = data;
                if (!valid) this.log('[WARN] Issue detected with the command sent by the other player!');
                this.log(`Synchronizing 3DS action 0x${sent.toString(16)} with Game Boy action 0x${received.toString(16)}`);
                await game.syncNybble(high, received & 0x0F);
                this.log(`3DS action: 0x${sent.toString(16)}; the other player's: 0x${received.toString(16)}`);
                if (this.isChoiceStop(sent) || this.isChoiceStop(received)) {
                    this.exitOrNew = true;
                    this.log('Battle closed.');
                    break;
                }
                this.updateBattleInformation(sent, received);
                if (this.couldBattleHaveEnded(sent, received) && await battleOver()) {
                    vc.syncsDone = 1;
                    this.exitOrNew = true;
                    this.log('Battle over. Both games are back at the table.');
                    break;
                }
            }
        } catch (error) {
            if (!error?.isStop) throw error;
        } finally {
            vc.leftMenu = true;
        }
    };
    return battling;
}
