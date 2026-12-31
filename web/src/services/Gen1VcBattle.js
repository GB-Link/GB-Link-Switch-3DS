/**
 * Stock Gen 1 link battles with the ACE payload installed on the 3DS Virtual
 * Console side instead of the cartridge.
 *
 * The Virtual Console's BattleRandom is patched by the 3DS host to draw from
 * the host generator. Its ordinary Cable Club exchange still sends and receives
 * the stock ten-byte random list. During the same Colosseum table exchange this
 * module feeds the VC game the language-specific ACE trigger in place of the
 * Game Boy's real party, captures the VC's real party on the way out, and gives
 * that real party to the Game Boy. The cartridge thus enters an ordinary link
 * battle. The VC enters the trigger and waits in the universal loader; the
 * module then streams a banked SRAM overlay that restores the stock BattleRandom
 * implementation, using the shared link list. Either game can be Player 1: the
 * Player 1 list is captured first, forwarded to the other game, and restored
 * with the role-specific setup image. The two battle protocols then run their
 * normal buffered turn relay.
 *
 * The other player can also be online (no `gbProtocol`, attachOnline): the VC
 * side goes the same way, and the parties and the list travel in the trade
 * server's ordinary battle messages.
 */

import { GEN1_COLOSSEUM_PROFILES, GEN1_UNIVERSAL_LOADER } from './Gen1BattlePayload.js?v=152';
import { GEN1_VC_BATTLE_PROFILES, gen1VcProfilesForTitle } from './Gen1VcBattlePayload.js?v=152';
import { wirePartyForCartridge } from './Gen1CartBattle.js?v=152';
import { RBYUtils } from './RBYUtils.js?v=152';
import { sleep } from './Timers.js?v=152';

const FD = 0xfd;
const NO_INPUT = 0xfe;
const RAW_ACCEPTED = 0xff;
const RAW_WINDOW = 16;
// Keep one idle unit in flight while waiting for the loader. The VC serial
// preamble can skip FE units, but a single clock preserves the original
// hardware-validated pacing used by the loader handshake.
const RAW_LOADER_WINDOW = 1;
const RAW_LOADER_POLL_MS = 2;
const RAW_PHASE_SETTLE_MS = 25;
const RAW_REPLY_TIMEOUT_MS = 2000;
const RAW_REPLY_QUIET_MS = 80;
const RAW_READ_TAIL = 48;
const RAW_CONSUME_TIMEOUT_MS = 60000;
const VC_LOADER_TIMEOUT_MS = 60000;
// The game takes its last byte a second time when the next one is more than about 0.7 s late, so a pause of the wireless link
// damages the block it falls into. The loader answers a block with its sum and then waits for the next command: a damaged one goes again.
const LOADER_ATTEMPTS = 5;
const SECTION_LENGTHS = [10, 418, 197];
const WRITE_CHUNK = 512;
const RAW_PHASE_GAP = 32;
const LANGUAGE_KEYS = { 1: 'ja', 2: 'en', 3: 'fr', 4: 'it', 5: 'de', 7: 'es' };
const RAW_FIRMWARE = '2.5.0';
const RAW_BATCH_FIRMWARE = '2.6.15';
const RAW_PIPELINE_FIRMWARE = '2.6.16';
export const VC_ROM_CHECKSUM_ADDRESS = 0x014e;
export const VC_ROM_CHECKSUM_LENGTH = 2;

const concat = (...parts) => {
    let length = 0;
    for (const part of parts) length += part.length;
    const out = new Uint8Array(length);
    let at = 0;
    for (const part of parts) {
        out.set(part, at);
        at += part.length;
    }
    return out;
};

const repeat = (byte, length) => new Uint8Array(length).fill(byte);
const word = (value) => Uint8Array.of(value & 0xFF, (value >> 8) & 0xFF);
const command = (kind, address, length = 0) => concat(
    Uint8Array.of(FD, kind), word(address), word(length),
);

const validPartyCount = (party) => party && party.length === 418 && party[11] >= 1 && party[11] <= 6;

const firmwareAtLeast = (installed, needed) => {
    const a = String(installed ?? '').split('.').map((part) => Number(part) || 0);
    const b = String(needed).split('.').map((part) => Number(part) || 0);
    for (let i = 0; i < Math.max(a.length, b.length); i++) {
        if ((a[i] ?? 0) > (b[i] ?? 0)) return true;
        if ((a[i] ?? 0) < (b[i] ?? 0)) return false;
    }
    return true;
};

/** True when the page can install the VC-side payload for this room's 3DS title. */
export function supportsGen1VcBattle(commId) {
    return gen1VcProfilesForTitle(commId).length > 0;
}

/** Builds the game-independent loader prefix and its two settling waits. */
export function buildVcLoaderPrologue(pendingByte = null) {
    const parts = [];
    if (pendingByte !== null && pendingByte !== undefined) parts.push(Uint8Array.of(pendingByte & 0xFF));
    parts.push(GEN1_UNIVERSAL_LOADER);
    parts.push(repeat(NO_INPUT, 48));
    parts.push(repeat(NO_INPUT, 48));
    return concat(...parts);
}

/**
 * The loader needs the command header and the read-preamble FD as two
 * separately clocked exchanges. If the FD is already queued while the loader
 * moves from its command loop into Serial_ExchangeBytes, the real 3DS can
 * consume it as an idle transfer before that routine starts listening.
 */
export function buildVcRomReadPhases(address, length) {
    return [
        concat(
            repeat(NO_INPUT, 48),
            command(2, address, length),
        ),
        concat(
            Uint8Array.of(FD),
            repeat(0, length + 1),
            // UDS can have one or more old units in flight when raw capture is
            // cleared. Keep clocking the loader after the read so its complete
            // reply is in the board's ring regardless of that stream offset.
            repeat(NO_INPUT, RAW_READ_TAIL),
        ),
    ];
}

/** Reads bytes from the cartridge ROM through the resident universal loader. */
export function buildVcRomReadStream(address, length) {
    return concat(...buildVcRomReadPhases(address, length));
}

/**
 * Extracts a read reply from the loader's shifted-byte stream. The loader's
 * one-byte serial lag repeats the first data byte once after echoing the
 * command's four non-preamble bytes.
 */
export function decodeVcRomRead(replies, address, length) {
    if (!replies || length < 1) return null;
    const bytes = Uint8Array.from(replies);
    const pattern = Uint8Array.of(0x02, address & 0xFF, (address >> 8) & 0xFF, length & 0xFF);
    for (let at = 0; at + pattern.length + length + 1 <= bytes.length; at++) {
        let hit = true;
        for (let i = 0; i < pattern.length; i++) {
            if (bytes[at + i] !== pattern[i]) { hit = false; break; }
        }
        if (!hit) continue;
        const tail = bytes.subarray(at + pattern.length);
        if (tail[0] !== tail[1]) continue;
        return Uint8Array.from(tail.subarray(1, 1 + length));
    }
    return null;
}

const repliesContainChecksum = (replies, checksum) => {
    const hi = (checksum >> 8) & 0xFF;
    const lo = checksum & 0xFF;
    for (let at = 0; at < replies.length; at++) {
        if (replies[at] !== hi) continue;
        if (replies[at + 1] === hi && replies[at + 2] === lo) return true;
        if (replies[at + 1] === lo) return true;
    }
    return false;
};

const writeBytes = (address, data) => {
    const gap = repeat(NO_INPUT, RAW_PHASE_GAP);
    const parts = [gap, command(1, address, data.length), gap, Uint8Array.of(FD), data, gap];
    // Clock out the loader's four-byte status with one trailing dummy unit.
    parts.push(Uint8Array.of(FD, 0, 0, 0, 0, 0));
    return concat(...parts);
};

const selectBankBytes = (bank) => concat(
    repeat(NO_INPUT, RAW_PHASE_GAP),
    Uint8Array.of(FD, 0, 0x0a, bank & 0xff, 0, 0),
);

const execBytes = (address, after = new Uint8Array(0)) => concat(
    repeat(NO_INPUT, RAW_PHASE_GAP), command(3, address), after,
);

const writeChecksum = (data) => {
    let sum = 0;
    for (const byte of data) sum = (sum + byte) & 0xffff;
    return sum;
};

const hasWriteStatus = (replies, checksum) => {
    const status = [0, checksum & 0xff, checksum >> 8, 0];
    for (let at = 0; at + status.length <= replies.length; at++) {
        if (status.every((byte, index) => replies[at + index] === byte)) return true;
    }
    return false;
};

const writePhases = (name, address, data, bank = null) => {
    const phases = [];
    for (let at = 0; at < data.length; at += WRITE_CHUNK) {
        const chunk = data.subarray(at, Math.min(data.length, at + WRITE_CHUNK));
        const suffix = at === 0 ? '' : `-${at}`;
        phases.push({
            name: `${name}${suffix}`,
            kind: 'write',
            bytes: writeBytes(address + at, chunk),
            checksum: writeChecksum(chunk),
            bank,
        });
    }
    if (bank !== null && phases.length) {
        phases.unshift({
            name: `${name}-bank`,
            kind: 'select',
            bytes: selectBankBytes(bank),
        });
    }
    return phases;
};

/**
 * Builds independently clocked command phases for the stock VC loader.
 * Each write is padded around its command, payload and status so the slow VC
 * serial loop cannot overflow while setup or a page copy is running.
 */
export function buildVcProfilePhases(profile, gameBoyParty, sharedRandomList, vcPlayer = 2) {
    if (!profile) throw new Error('No VC battle payload was selected.');
    if (!validPartyCount(gameBoyParty)) throw new Error('The Game Boy party is not a valid 418-byte party.');
    if (!sharedRandomList || sharedRandomList.length !== 10) {
        throw new Error('The shared random list is not ten bytes.');
    }
    if (vcPlayer !== 1 && vcPlayer !== 2) throw new Error(`Unknown VC player ${vcPlayer}.`);
    const setup = vcPlayer === 1 ? profile.setupP1 : profile.setup;
    if (!setup?.length) throw new Error(`The ${profile.name ?? profile.id} VC profile has no Player ${vcPlayer} setup.`);
    const randomListBytes = Uint8Array.from(sharedRandomList);
    const phases = [];
    phases.push(...writePhases('setup-map', profile.setupMapAddress, Uint8Array.of(0xf0)));
    phases.push(...writePhases('setup', profile.setupAddress, setup));
    phases.push({
        name: 'setup-exec',
        kind: 'exec',
        bytes: execBytes(profile.setupAddress, repeat(NO_INPUT, 48)),
    });
    const [readyCommand, readyRead] = buildVcRomReadPhases(profile.setupMapAddress, 1);
    phases.push({
        name: 'setup-ready-command', kind: 'read-command', bytes: readyCommand,
        address: profile.setupMapAddress, clear: true,
    });
    phases.push({
        name: 'setup-ready', kind: 'read', bytes: readyRead,
        address: profile.setupMapAddress, expected: [0xf0], clear: false,
    });
    phases.push(...writePhases('shared-random-list', profile.sharedRngListAddress, randomListBytes));
    phases.push(...writePhases(
        'party', profile.serialEnemyPartyAddress,
        wirePartyForCartridge(gameBoyParty, profile),
    ));
    for (const [index, part] of profile.overlayBanks.entries()) {
        phases.push(...writePhases(
            `page-${index}`, part.address,
            profile.overlay.subarray(part.offset, part.offset + part.length), part.bank,
        ));
    }
    phases.push(...writePhases('runtime', profile.overlayRuntimeAddress, profile.overlayRuntime));
    phases.push(...writePhases('exit', profile.exitRuntimeAddress, profile.exit));
    phases.push(...writePhases('launch', profile.launchAddress, profile.launch));
    // The 3DS answers the last byte with its first battle action, for which its player may take any time
    phases.push({ name: 'launch-exec', kind: 'exec', bytes: execBytes(profile.launchAddress), untilFirstAction: true });
    return phases;
}

/** Builds the profile-specific setup, party, page, runtime, exit, and launch stream. */
export function buildVcProfileStream(profile, gameBoyParty, sharedRandomList, vcPlayer = 2) {
    return concat(...buildVcProfilePhases(profile, gameBoyParty, sharedRandomList, vcPlayer).map((phase) => phase.bytes));
}

/** Builds the complete raw stream: loader boot, ROM checksum probe, then the selected profile. */
export function buildVcLoaderStream(profile, gameBoyParty, pendingByte, sharedRandomList, vcPlayer = 2) {
    return concat(
        buildVcLoaderPrologue(pendingByte),
        buildVcRomReadStream(VC_ROM_CHECKSUM_ADDRESS, VC_ROM_CHECKSUM_LENGTH),
        buildVcProfileStream(profile, gameBoyParty, sharedRandomList, vcPlayer),
    );
}

export class Gen1VcBattle {
    constructor({
        vcLink,
        vcProtocol,
        gbProtocol = null,
        commId = null,
        stopped = () => false,
        log = () => {},
        onStatus = null,
    }) {
        if (!vcLink?.armRaw || !vcLink?.exchangeRaw) throw new Error('The 3DS link has no raw payload transport.');
        if (!vcProtocol) throw new Error('The Gen 1 battle protocol is missing.');
        this.vcLink = vcLink;
        this.vc = vcProtocol;
        this.gb = gbProtocol;
        this.vcGame = vcProtocol.vcGame;
        this.commId = commId;
        this.language = vcProtocol.language;
        // Every Western game opens English Red's room, so the language says which games it may be
        this.profiles = supportsGen1VcBattle(commId)
            ? Object.values(GEN1_VC_BATTLE_PROFILES).filter((each) => each.languageCode === this.language) : [];
        this.profile = null;
        this.triggerProfile = GEN1_COLOSSEUM_PROFILES[LANGUAGE_KEYS[this.language]] ?? null;
        this.externalStopped = stopped;
        this.log = log;
        this.onStatus = onStatus;
        this.closed = false;
        this.rawArmed = false;
        this.rawOpen = false;
        this.rawBatch = false;
        this.rawPoll = false;
        this.rawDrain = false;
        this.exchangePromise = null;
        this.vcReady = false;
        this.gbReady = false;
    }

    _stopped() {
        return this.closed || this.externalStopped() || Boolean(this.vc?.stopTrade || this.gb?.stopTrade);
    }

    _status(side, headline, hint = '', tone = 'active') {
        this.onStatus?.(side, { headline, hint, tone });
    }

    /** Arms the bridge to leave the three table blocks for the ACE stream. */
    async arm() {
        if (!this.profiles.length) throw new Error('This Virtual Console title has no Gen 1 battle payload.');
        if (!this.triggerProfile) throw new Error(`Gen 1 language ${this.language} has no Colosseum trigger.`);
        if (!this.vcLink.rawReply || !this.vcLink.clearRawReplies) {
            throw Object.assign(new Error('The VC-side Gen 1 battle payload needs board firmware 2.5.0 or newer.'), {
                code: 'raw-unsupported',
            });
        }
        const version = this.vcLink.board?.info?.version;
        if (version && !firmwareAtLeast(version, RAW_FIRMWARE)) {
            throw Object.assign(new Error(`The VC-side Gen 1 battle payload needs board firmware ${RAW_FIRMWARE} or newer.`), {
                code: 'raw-unsupported',
            });
        }
        this.rawBatch = Boolean(version && firmwareAtLeast(version, RAW_BATCH_FIRMWARE)
            && this.vcLink.exchangeRawBatch && this.vcLink.rawOutstanding);
        this.rawPoll = Boolean(version && firmwareAtLeast(version, RAW_BATCH_FIRMWARE)
            && this.vcLink.rawPoll);
        this.rawDrain = Boolean(RAW_LOADER_WINDOW > 1 && version
            && firmwareAtLeast(version, RAW_PIPELINE_FIRMWARE)
            && this.rawBatch && this.vcLink.rawDrain);
        await this.vcLink.armRaw();
        this.rawArmed = true;
    }

    attach() {
        const vcSit = this.vc.sitToTable.bind(this.vc);
        const gbSit = this.gb.sitToTable.bind(this.gb);

        this.vc.sitToTable = async (initialSending = 0) => {
            // The VC game has to take part in the same three table blocks as
            // the cartridge. Do not finish its table sync while the player is
            // still walking the Game Boy to the table: the VC game would wait
            // there for the peer's block and can lose its place in the UDS
            // session before the exchange starts.
            if (!this.gbReady) {
                this._status('vc', 'Waiting for the Game Boy to reach the table',
                    'The 3DS can wait at the table; the exchange starts when the Game Boy sits down.', 'active');
            }
            while (!this.gbReady) {
                if (this._stopped()) return false;
                await sleep(20);
            }
            const ok = await vcSit(initialSending);
            if (ok) this.vcReady = true;
            return ok;
        };
        this.gb.sitToTable = async () => {
            const ok = await gbSit();
            if (ok) this.gbReady = true;
            return ok;
        };

        this.vc.bufferedBattle = async () => {
            const result = await this._exchange();
            this._applyProtocolParties(this.vc, result.vcParty, result.gbParty, result.random);
            return true;
        };
        this.gb.bufferedBattle = async () => {
            const result = await this._exchange();
            this._applyProtocolParties(this.gb, result.gbParty, result.vcParty, result.random);
            return true;
        };
        return this;
    }

    /** The other player is online, in either mode of the battle protocol. */
    attachOnline() {
        this.vc.bufferedBattle = this.vc.synchronousBattle = async () => {
            if (!this.rawArmed) await this.arm();
            // From a finished battle to the next the 3DS can be past its table's sync already
            if (!this.playerReady) await this._waitForPlayer();
            this.playerReady = false;
            const result = await this._runOnline();
            this._applyProtocolParties(this.vc, result.vcParty, result.peerParty, result.random);
            return true;
        };
        this.vc.beforeTable = async () => {
            if (this._startsTogether()) await this.vc.seated();
            await this._waitForPlayer();
        };
        return this;
    }

    _applyProtocolParties(protocol, own, other, random) {
        protocol.lastRandom = new Uint8Array(random);
        protocol.ownPokemon = protocol.createPartyReader(new Uint8Array(own));
        protocol.otherPokemon = protocol.createPartyReader(new Uint8Array(other));
    }

    async _exchange() {
        if (!this.exchangePromise) {
            const exchange = (async () => {
                // The board leaves raw mode once a payload is installed. A
                // second battle in the same Colosseum room must arm it again
                // before the fresh table blocks finish, and each battle gets
                // its own loader/capture cycle.
                if (!this.rawArmed) await this.arm();
                return this._run();
            })();
            this.exchangePromise = exchange;
            const finish = () => {
                if (this.exchangePromise === exchange) this.exchangePromise = null;
                // The next sit-to-table needs its own cross-side ready gate.
                this.vcReady = false;
                this.gbReady = false;
            };
            exchange.then(finish, finish);
        }
        return this.exchangePromise;
    }

    /** Each table exchange starts the checks afresh: they count the species of the party they pass, and take no more than it has. */
    _startExchange() {
        for (const protocol of [this.vc, this.gb]) protocol?.checks?.resetSpeciesItemList?.();
    }

    async _waitForTable() {
        while (!this.vcReady || !this.gbReady) {
            if (this._stopped()) throw Object.assign(new Error('Gen 1 battle stopped'), { isStop: true });
            await sleep(20);
        }
    }

    async _gbSection(index, source) {
        const length = SECTION_LENGTHS[index];
        const fillers = this.gb.SECTION_FILLERS?.[index] || {};
        const bytes = Uint8Array.from(source);
        this.log(`Game Boy section ${index}: sending ${length} normalized bytes to the cartridge`);
        if (!this.gb.isDeviceMaster) {
            return this.gb.readSection(index, bytes, true);
        }
        this.gb.prepareChecksForSection?.();
        const checker = this.gb.getSectionChecker(index, true);
        return this.gb.exchangeSectionAsFollower(
            index, length, fillers, bytes, checker, FD,
        );
    }

    /** Keeps an active Game Boy clocked with no-input units while the 3DS runs its loader. */
    async _withGbClock(work) {
        if (!this.gb || this.gb.isDeviceMaster || typeof this.gb.exchangeByte !== 'function') return work();
        let running = true;
        let failure = null;
        const pump = (async () => {
            while (running && !this._stopped()) {
                try {
                    await this.gb.exchangeByte(NO_INPUT);
                } catch (error) {
                    if (!this._stopped() && !error?.isStop) failure = error;
                    break;
                }
                await sleep(16);
            }
        })();
        let result;
        let error = null;
        try {
            result = await work();
        } catch (caught) {
            error = caught;
        } finally {
            running = false;
            await pump;
        }
        if (error) throw error;
        if (failure) throw failure;
        return result;
    }

    async _run() {
        if (!this.profiles.length) throw new Error('This Virtual Console title has no Gen 1 battle payload.');
        if (!this.triggerProfile) throw new Error(`Gen 1 language ${this.language} has no Colosseum trigger.`);
        this._status('gb', 'Both games are at the Colosseum table', 'Exchanging the real parties once.', 'active');
        await this._waitForTable();
        this._startExchange();
        const vcPlayer = this.vc.isPlayer1 ? 1 : 2;
        if ((vcPlayer === 1) === Boolean(this.gb.isDeviceMaster)) {
            throw new Error('A Gen 1 battle needs one game as Player 1 and the other as Player 2.');
        }

        // Section 0 carries the shared ten-byte list. Whichever game is Player 1
        // generated it: capture the VC's list before seeding the Game Boy P2, or
        // let a Game Boy P1 send its list to the VC follower.
        const zeroRandom = new Uint8Array(10);
        let sharedRandom;
        if (vcPlayer === 1) {
            this.log('3DS section 0: capturing the VC Player 1 random list');
            sharedRandom = new Uint8Array(await this.vc.readVcSectionRaw(0, zeroRandom, true));
            if (sharedRandom.length !== 10) throw new Error('The 3DS did not send a ten-byte random list.');
            this.log(`3DS random list: ${Array.from(sharedRandom, (byte) => byte.toString(16).padStart(2, '0')).join(' ')}`);
            this.log('Game Boy section 0: seeding Player 2 with the VC Player 1 list');
            await this._gbSection(0, sharedRandom);
        } else {
            sharedRandom = new Uint8Array(await this._gbSection(0, zeroRandom));
            if (sharedRandom.length !== 10) throw new Error('The Game Boy did not send a ten-byte random list.');
            this.log(`Game Boy random list: ${Array.from(sharedRandom, (byte) => byte.toString(16).padStart(2, '0')).join(' ')}`);
            this.log('3DS section 0: forwarding the Game Boy random list');
            await this.vc.readVcSectionRaw(0, sharedRandom, true);
        }

        let vcRawParty;
        let vcRawPatches;
        await this._withGbClock(async () => {
            [vcRawParty, vcRawPatches] = await this._exchangeTrigger();

            // A Gen 1 VC room advertises the language family, not the game: English
            // Red, Blue and Yellow can all host under 0x1710. Identify this ROM
            // through the resident loader before writing a game-specific overlay.
            this._status('vc', 'Identifying the 3DS VC game…', 'Checking the ROM before loading the RNG bridge.', 'active');
            await this._beginVcPayload();
        });

        // The Game Boy receives the real VC party and enters its ordinary link
        // battle with the stock ten-byte list.
        this._status('gb', 'Receiving the 3DS party…', '', 'active');
        const gbRawParty = new Uint8Array(await this._gbSection(1, vcRawParty));
        const gbRawPatches = new Uint8Array(await this._gbSection(2, vcRawPatches));

        const vcParty = Uint8Array.from(vcRawParty);
        const gbParty = Uint8Array.from(gbRawParty);
        RBYUtils.applyPatches(vcParty, vcRawPatches, false);
        RBYUtils.applyPatches(gbParty, gbRawPatches, false);
        if (!validPartyCount(vcParty)) throw new Error('The 3DS party could not be decoded.');
        if (!validPartyCount(gbParty)) throw new Error('The Game Boy party could not be decoded.');

        this.vc.fedSections[0] = new Uint8Array(vcPlayer === 1 ? zeroRandom : sharedRandom);
        this.gb.fedSections[0] = new Uint8Array(vcPlayer === 1 ? sharedRandom : zeroRandom);
        this.vc.fedSections[1] = new Uint8Array(gbRawParty);
        this.vc.fedSections[2] = new Uint8Array(gbRawPatches);

        this._status('vc', 'Loading the VC RNG bridge…', 'The 3DS is installing the link-list BattleRandom overlay.', 'active');
        await this._withGbClock(() => this._finishVcPayload(gbParty, sharedRandom, vcPlayer));
        this._status('vc', 'In battle', 'Choose moves on the 3DS; the Game Boy chooses on its own screen.', 'good');
        this._status('gb', 'In battle', 'Choose moves on the Game Boy.', 'good');
        return { random: sharedRandom, vcParty, gbParty };
    }

    /** Gives the VC the language ACE trigger where the peer party belongs. It still returns its own real party and patch list. */
    async _exchangeTrigger() {
        const triggerWire = Uint8Array.from(this.triggerProfile.party);
        const triggerPatches = new Uint8Array(197);
        RBYUtils.createPatchesData(triggerWire, triggerPatches, false);
        this._status('vc', 'Preparing the 3DS RNG bridge…', 'The trigger is being sent through the Colosseum table.', 'active');
        this.log('3DS section 1: sending the Colosseum ACE trigger party');
        const party = new Uint8Array(await this.vc.readVcSectionRaw(1, triggerWire, false));
        this.log('3DS section 2: requesting the party patch list');
        const patches = new Uint8Array(await this.vc.readVcSectionRaw(2, triggerPatches, false));
        return [party, patches];
    }

    /** Synchronous, the exchange of a battle starts once both players sit at the table. */
    _startsTogether() {
        return !this.vc.isBuffered && this.vc.otherPokemon === null;
    }

    async _waitForPlayer() {
        const { vc } = this;
        this.playerReady = true;
        if (!this._startsTogether()) return;
        vc.sendTransferSyncTransfer();
        this._status('vc', 'Waiting for the other player to start the battle…');
        if (!(await vc.getTransferSyncTransfer())) {
            throw vc.stopTrade ? Object.assign(new Error('Gen 1 battle stopped'), { isStop: true })
                : new Error('The other player never started the battle');
        }
    }

    /**
     * The table exchange with a player online. The VC returns its party for the trigger and then waits in the loader for as long
     * as the other player takes, so neither mode needs a first pass here. The list is Player 1's, or the server's when both games
     * play Player 2, and goes in with the payload.
     */
    async _runOnline() {
        const { vc } = this;
        this._startExchange();
        const synchronous = !vc.isBuffered;
        const again = vc.otherPokemon !== null;
        const vcPlayer = vc.isPlayer1 ? 1 : 2;
        const listed = new Uint8Array(await vc.readVcSectionRaw(0, new Uint8Array(10), true));
        const [rawParty, rawPatches] = await this._exchangeTrigger();
        const vcParty = Uint8Array.from(rawParty);
        RBYUtils.applyPatches(vcParty, rawPatches, false);
        if (!validPartyCount(vcParty)) throw new Error('The 3DS party could not be decoded.');

        const fromPeer = async () => {
            if (vc.isP1P2BattleMode && vcPlayer === 1) vc.sendP1RandomData(listed);
            let peerSections;
            if (again) {
                peerSections = vc.otherPokemon.createTradingData();
            } else if (synchronous) {
                peerSections = [null];
                for (const [index, own] of [[1, rawParty], [2, rawPatches]]) {
                    vc.prepareChecksForSection?.();
                    peerSections[index] = await vc.swapSection(index, own);
                }
                vc.resetTransferSyncTransfer();
            }
            if (!synchronous) {
                vc.ownPokemon = vc.createPartyReader(new Uint8Array(vcParty));
                vc.sendBattleFllData();
                if (!again) {
                    const fll = await vc.forceReceiveTag(vc.MSG_FLL, false, Infinity);
                    if (!fll) throw Object.assign(new Error('Gen 1 battle stopped'), { isStop: true });
                    peerSections = vc.divideData(fll, vc.SPECIAL_SECTIONS_LEN);
                }
            }
            // The server's list only now: it is a new one each time a player joins, and the other has joined once their data is here
            let random = listed;
            if (!vc.isP1P2BattleMode) random = await vc.getRandomBattle();
            else if (vcPlayer === 2) random = await vc.getP1RandomData();
            if (!random) throw new Error('The random list for the battle never arrived');
            const checked = [1, 2].map((index) => {
                if (synchronous && !again) return peerSections[index];
                vc.prepareChecksForSection?.();
                return vc.checkedSectionData(peerSections[index], SECTION_LENGTHS[index], vc.SECTION_FILLERS?.[index] || {},
                    vc.getSectionChecker(index, true), index);
            });
            const party = Uint8Array.from(checked[0]);
            RBYUtils.applyPatches(party, checked[1], false);
            if (!validPartyCount(party)) throw new Error("The other player's party could not be decoded.");
            vc.fedSections = [new Uint8Array(random), ...checked.map((section) => new Uint8Array(section))];
            return [party, random];
        };
        // The 3DS plays its battle intro into the loader while the other player's data comes
        const [[peerParty, random]] = await Promise.all([fromPeer(), this._beginVcPayload()]);

        this._status('vc', 'Loading the VC RNG bridge…', 'The 3DS is installing the link-list BattleRandom overlay.', 'active');
        await this._finishVcPayload(peerParty, random, vcPlayer);
        this._status('vc', 'In battle', 'Choose moves on the 3DS.', 'good');
        return { random, vcParty, peerParty };
    }

    async _exchangeRawBytes(bytes) {
        let at = 0;
        this._rawWaitAt = null;
        while (at < bytes.length) {
            if (this._stopped()) throw Object.assign(new Error('Gen 1 battle stopped'), { isStop: true });
            const reply = await this.vcLink.exchangeRaw(bytes[at]);
            if (reply.phase === RAW_ACCEPTED) {
                this.rawOpen = true;
                at++;
                if (at % RAW_WINDOW === 0) {
                    for (;;) {
                        if (this._stopped()) throw Object.assign(new Error('Gen 1 battle stopped'), { isStop: true });
                        if (await this.vcLink.rawOutstanding() <= RAW_WINDOW) break;
                        await sleep(2);
                    }
                }
                continue;
            }
            if (!this.rawOpen) {
                this._rawWaitAt ??= Date.now();
                if (Date.now() - this._rawWaitAt > 5000) {
                    throw new Error('The board did not enter the post-table VC payload mode.');
                }
            }
            await sleep(1);
        }
        if (!this.rawOpen) throw new Error('The VC payload stream was not accepted.');
    }

    async _exchangeRawBatch(bytes) {
        let at = 0;
        this._rawWaitAt = null;
        while (at < bytes.length) {
            if (this._stopped()) throw Object.assign(new Error('Gen 1 battle stopped'), { isStop: true });
            const count = Math.min(RAW_WINDOW, bytes.length - at);
            const accepted = await this.vcLink.exchangeRawBatch(bytes.subarray(at, at + count));
            if (accepted > 0) {
                this.rawOpen = true;
                at += accepted;
                continue;
            }
            if (!this.rawOpen) {
                this._rawWaitAt ??= Date.now();
                if (Date.now() - this._rawWaitAt > 5000) {
                    throw new Error('The board did not enter the post-table VC payload mode.');
                }
                await sleep(2);
                continue;
            }
            // The board stops accepting at its raw queue limit. Wait until
            // enough of the window has drained, then try the same bytes again.
            const deadline = Date.now() + 60000;
            while (await this.vcLink.rawOutstanding() > RAW_WINDOW) {
                if (this._stopped()) throw Object.assign(new Error('Gen 1 battle stopped'), { isStop: true });
                if (Date.now() >= deadline) throw new Error('The 3DS did not consume the VC battle payload.');
                await sleep(5);
            }
        }
    }

    async _exchangeRaw(bytes, { settle = true, graceMs = RAW_PHASE_SETTLE_MS, waitMs = RAW_CONSUME_TIMEOUT_MS } = {}) {
        if (this.rawBatch) await this._exchangeRawBatch(bytes);
        else await this._exchangeRawBytes(bytes);
        if (!settle) return;

        const deadline = Date.now() + waitMs;
        let quiet = 0;
        for (;;) {
            if (this._stopped()) throw Object.assign(new Error('Gen 1 battle stopped'), { isStop: true });
            const pending = await this.vcLink.rawOutstanding();
            if (pending === 0) {
                if (++quiet >= 3) break;
            } else {
                quiet = 0;
            }
            if (Date.now() >= deadline) throw new Error('The 3DS did not consume the VC battle payload.');
            await sleep(10);
        }
        if (graceMs > 0) await sleep(graceMs);
    }

    async _collectRawReplies() {
        const replies = [];
        const deadline = Date.now() + RAW_REPLY_TIMEOUT_MS;
        while (Date.now() < deadline) {
            if (this._stopped()) throw Object.assign(new Error('Gen 1 battle stopped'), { isStop: true });
            const byte = await this.vcLink.rawReply();
            if (byte === null) {
                if (replies.length) {
                    // Let late UDS units arrive, then make one final drain.
                    await sleep(RAW_REPLY_QUIET_MS);
                    for (;;) {
                        const late = await this.vcLink.rawReply();
                        if (late === null) break;
                        replies.push(late);
                    }
                    break;
                }
                await sleep(2);
                continue;
            }
            replies.push(byte);
        }
        return Uint8Array.from(replies);
    }

    async _beginVcPayload() {
        const pending = this.vcGame?.shift;
        if (pending !== undefined && pending !== null) {
            // VcGame's one-exchange lag leaves the final patch-list byte in
            // rSB. Send it now to finish the table exchange, then wait for the
            // loader stage to clock out its first 0xFF read from $0000.
            this.log(`3DS VC loader: flushing pending table byte 0x${(pending & 0xFF).toString(16).padStart(2, '0')}`);
            await this._exchangeRaw(Uint8Array.of(pending & 0xFF), { settle: false });
        }
        this._status('vc', 'Waiting for the 3DS battle intro…',
            'The loader starts when the 3DS reaches the Colosseum ACE trigger.', 'active');
        await this._waitForVcLoader();
        this.log('3DS VC loader: installing the universal loader');
        await this._exchangeRaw(buildVcLoaderPrologue());
        const checksum = await this._readRomChecksum();
        const profile = this.profiles.find((each) => each.romChecksum === checksum);
        if (!profile) {
            const names = this.profiles.map((each) => `${each.name} (0x${each.romChecksum.toString(16)})`).join(', ');
            throw new Error(`This 3DS VC ROM checksum 0x${checksum.toString(16).padStart(4, '0')} is not supported here; expected ${names}. No VC overlay was installed.`);
        }
        this.profile = profile;
        this.log(`3DS VC ROM checksum 0x${checksum.toString(16).padStart(4, '0')}: ${profile.name}`);
    }

    async _readRomChecksum() {
        const [probeCommand, probeRead] = buildVcRomReadPhases(
            VC_ROM_CHECKSUM_ADDRESS, VC_ROM_CHECKSUM_LENGTH,
        );
        for (let attempt = 1; ; attempt++) {
            await this.vcLink.clearRawReplies();
            this.log('3DS VC loader: reading the ROM checksum');
            await this._exchangeRaw(probeCommand);
            this.log('3DS VC loader: checksum command settled; sending the read preamble');
            await this._exchangeRaw(probeRead, { graceMs: 0 });
            const replies = await this._collectRawReplies();
            const bytes = decodeVcRomRead(replies, VC_ROM_CHECKSUM_ADDRESS, VC_ROM_CHECKSUM_LENGTH);
            if (bytes) return (bytes[0] << 8) | bytes[1];
            // The UDS pairing can add or drop idle units around the serial
            // response. The checksums are unique, so recover from an exact
            // candidate match even when the echoed command is shifted.
            const matches = this.profiles.filter((each) => repliesContainChecksum(replies, each.romChecksum));
            if (matches.length === 1) {
                const [{ romChecksum }] = matches;
                this.log(`3DS VC loader checksum 0x${romChecksum.toString(16).padStart(4, '0')} matched the raw reply stream`);
                return romChecksum;
            }
            if (attempt === LOADER_ATTEMPTS) {
                const hex = Array.from(replies, (byte) => byte.toString(16).padStart(2, '0')).join(' ');
                this.log(`3DS VC loader checksum replies: ${hex}`);
                throw new Error(`The 3DS VC loader did not return a ROM checksum (${replies.length} reply bytes).`);
            }
        }
    }

    /**
     * The table ends before the 3DS has played its battle transition and sent
     * out the enemy that runs the ACE trigger. The loader's first
     * Serial_ExchangeBytes call reads its would-be preamble from $0000
     * (0xFF), so wait for that 0xFF before feeding it any loader bytes. Keep
     * clocking idle units while waiting: the real wire, unlike the emulator's
     * canned replies, only advances the 3DS's serial loop when it is clocked.
     */
    async _waitForVcLoader() {
        const startedAt = Date.now();
        const deadline = startedAt + VC_LOADER_TIMEOUT_MS;
        let polls = 0;
        let outstanding = 0;
        let lastReport = startedAt;
        this.log('3DS VC loader: clocking idle raw units while the battle intro runs');
        if (this.rawDrain) {
            const idleBatch = new Uint8Array(RAW_LOADER_WINDOW).fill(NO_INPUT);
            this._rawWaitAt = null;
            while (Date.now() < deadline) {
                if (this._stopped()) throw Object.assign(new Error('Gen 1 battle stopped'), { isStop: true });

                // Drain first so a queued run of idle clocks cannot overflow
                // the board's reply ring while the 3DS is moving into the
                // loader. The loader's first Serial_ExchangeBytes ignores
                // non-FD units, so a bounded prefetch of FE is safe.
                const replies = await this.vcLink.rawDrain();
                const readyAt = replies.indexOf(0xFF);
                if (readyAt >= 0) {
                    this.log(`3DS VC loader is waiting for its first transfer after ${polls} idle poll${polls === 1 ? '' : 's'}`);
                    return;
                }
                if (replies.length) continue;

                const accepted = await this.vcLink.exchangeRawBatch(idleBatch);
                if (accepted > 0) {
                    this.rawOpen = true;
                    polls += accepted;
                } else if (!this.rawOpen) {
                    this._rawWaitAt ??= Date.now();
                    if (Date.now() - this._rawWaitAt > 5000) {
                        throw new Error('The board did not enter the post-table VC payload mode.');
                    }
                }
                if (Date.now() - lastReport >= 5000) {
                    lastReport = Date.now();
                    outstanding = await this.vcLink.rawOutstanding();
                    this.log(`3DS VC loader is still loading (${polls} idle polls, ${outstanding} outstanding)`);
                }
                if (accepted === 0) await sleep(1);
            }
            throw new Error(`The 3DS did not reach the Colosseum ACE loader after ${polls} idle polls. No VC overlay was installed.`);
        }
        const loaderReady = async () => {
            for (;;) {
                const byte = await this.vcLink.rawReply();
                if (byte === null) return false;
                if (byte === 0xFF) {
                    this.log(`3DS VC loader is waiting for its first transfer after ${polls} idle poll${polls === 1 ? '' : 's'}`);
                    return true;
                }
            }
        };
        const atomicLoaderReady = async () => {
            const event = await this.vcLink.rawPoll();
            outstanding = event.kind === 'waiting' ? event.outstanding : 0;
            if (event.kind === 'reply' || event.kind === 'reply-queued' || event.kind === 'reply-refused') {
                if (event.kind === 'reply-queued') polls++;
                if (event.byte === 0xFF) {
                    this.log(`3DS VC loader is waiting for its first transfer after ${polls} idle poll${polls === 1 ? '' : 's'}`);
                    return true;
                }
                return false;
            }
            if (event.kind === 'queued') polls++;
            return false;
        };
        while (Date.now() < deadline) {
            if (this._stopped()) throw Object.assign(new Error('Gen 1 battle stopped'), { isStop: true });
            if (this.rawPoll) {
                if (await atomicLoaderReady()) return;
                if (Date.now() - lastReport >= 5000) {
                    lastReport = Date.now();
                    this.log(`3DS VC loader is still loading (${polls} idle polls, ${outstanding} outstanding)`);
                }
                await sleep(RAW_LOADER_POLL_MS);
                continue;
            }
            if (await loaderReady()) return;

            outstanding = await this.vcLink.rawOutstanding();
            // Firmware before 2.6.16 uses the one-at-a-time compatibility path.
            if (outstanding === 0) {
                // The reply can arrive between the outstanding query and the
                // next transfer. Take it before queuing anything else.
                if (await loaderReady()) return;
                const reply = await this.vcLink.exchangeRaw(NO_INPUT);
                if (reply.phase === RAW_ACCEPTED) polls++;
            }
            if (Date.now() - lastReport >= 5000) {
                lastReport = Date.now();
                this.log(`3DS VC loader is still loading (${polls} idle polls, ${outstanding} outstanding)`);
            }
            await sleep(RAW_LOADER_POLL_MS);
        }
        throw new Error(`The 3DS did not reach the Colosseum ACE loader after ${polls} idle polls. No VC overlay was installed.`);
    }

    /** Sends one phase of the payload; resolves with the loader's replies to a write or a read. */
    async _sendPhase(phase) {
        const answered = phase.kind === 'write' || phase.kind === 'read';
        if (phase.kind === 'write' || phase.clear === true || (phase.kind === 'read' && phase.clear !== false)) {
            await this.vcLink.clearRawReplies();
        }
        await this._exchangeRaw(phase.bytes, {
            graceMs: answered ? 0 : RAW_PHASE_SETTLE_MS,
            waitMs: phase.untilFirstAction ? Infinity : RAW_CONSUME_TIMEOUT_MS,
        });
        return answered ? this._collectRawReplies() : null;
    }

    _arrived(phase, replies) {
        if (phase.kind === 'write') return hasWriteStatus(replies, phase.checksum);
        if (phase.kind !== 'read') return true;
        const value = decodeVcRomRead(replies, phase.address, phase.expected.length);
        return Boolean(value) && phase.expected.every((byte, index) => value[index] === byte);
    }

    async _finishVcPayload(gameBoyParty, sharedRandomList, vcPlayer = 2) {
        if (!this.profile) throw new Error('The 3DS VC game was not identified.');
        this.log(`installing the ${this.profile.name} VC Player ${vcPlayer} payload (${this.profile.overlay.length} bytes)`);
        this.log(`3DS VC shared random list: ${Array.from(sharedRandomList, (byte) => byte.toString(16).padStart(2, '0')).join(' ')}`);
        const phases = buildVcProfilePhases(this.profile, gameBoyParty, sharedRandomList, vcPlayer);
        try {
            for (const [at, phase] of phases.entries()) {
                if (phase.untilFirstAction) this._status('vc', 'In battle', 'Choose moves on the 3DS.', 'good');
                let replies = await this._sendPhase(phase);
                for (let attempt = 1; !this._arrived(phase, replies); attempt++) {
                    if (attempt === LOADER_ATTEMPTS) {
                        if (phase.kind === 'read') {
                            throw new Error(`The 3DS VC loader did not resume after setup (${replies.length} reply bytes).`);
                        }
                        const hex = Array.from(replies, (byte) => byte.toString(16).padStart(2, '0')).join(' ');
                        throw new Error(`The 3DS VC loader did not acknowledge ${phase.name} (${replies.length} reply bytes: ${hex}).`);
                    }
                    this.log(`3DS VC loader: ${phase.name} arrived damaged; sending it again`);
                    if (phase.kind === 'read') await this._sendPhase(phases[at - 1]);
                    else if (phase.bank !== null) await this._exchangeRaw(selectBankBytes(phase.bank));
                    replies = await this._sendPhase(phase);
                }
                if (phase.kind === 'read-command') {
                    this.log('3DS VC loader: setup command settled; sending the read-back preamble');
                }
            }
            this.log('3DS VC payload installed; returning to the normal battle action sync');
        } finally {
            if (this.rawArmed || this.rawOpen) {
                try {
                    await this.vcLink.stopRaw();
                } catch (error) {
                    this.log(`could not stop the board raw mode: ${error.message}`);
                }
                this.rawArmed = false;
                this.rawOpen = false;
            }
            if (this.vcGame) {
                this.vcGame.shift = NO_INPUT;
                this.vcGame.received = 0;
                this.vcGame.lastAt = performance.now();
                this.vcGame.afterBlocks = false;
            }
        }
    }

    /** Best-effort board cleanup when a setup is stopped early. */
    async stop() {
        this.closed = true;
        if (this.rawArmed || this.rawOpen) {
            try {
                await this.vcLink.stopRaw();
            } catch (error) {
                this.log(`could not stop the board raw mode: ${error.message}`);
            }
            this.rawArmed = false;
            this.rawOpen = false;
        }
    }
}
