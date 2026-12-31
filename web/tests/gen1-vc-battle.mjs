// Tests for the VC-side Gen 1 battle payload controller; no hardware:
// node web/tests/gen1-vc-battle.mjs (also run by web/tests/run.mjs)

import {
    buildVcLoaderPrologue,
    buildVcLoaderStream,
    buildVcProfilePhases,
    buildVcProfileStream,
    buildVcRomReadStream,
    decodeVcRomRead,
    Gen1VcBattle,
    supportsGen1VcBattle,
    VC_ROM_CHECKSUM_ADDRESS,
    VC_ROM_CHECKSUM_LENGTH,
} from '../src/services/Gen1VcBattle.js?v=152';
import {
    GEN1_VC_BATTLE_PROFILES,
    gen1VcProfilesForTitle,
} from '../src/services/Gen1VcBattlePayload.js?v=152';
import {
    GEN1_COLOSSEUM_PROFILES,
    GEN1_UNIVERSAL_LOADER,
} from '../src/services/Gen1BattlePayload.js?v=152';
import { RBYUtils } from '../src/services/RBYUtils.js?v=152';
import { RBYBattling } from '../src/services/RBYBattling.js?v=152';
import { useVcForBattle } from '../src/services/VcTrading.js?v=152';
import { colosseumPartyForCartridge } from '../src/services/Gen1CartBattle.js?v=152';

const FD = 0xFD;
const NO_INPUT = 0xFE;
const RAW_ACCEPTED = 0xFF;

const sampleParty = (count, fill) => {
    const raw = new Uint8Array(418).fill(fill);
    raw[10] = 0x50;
    raw[11] = count;
    for (let i = 0; i < count; i++) raw[12 + i] = i + 1;
    raw[18] = 0xFF;
    raw[20] = 0xFE;
    return raw;
};

const encodedParty = (raw) => {
    const wire = Uint8Array.from(raw);
    const patches = new Uint8Array(197);
    RBYUtils.createPatchesData(wire, patches, false);
    return { wire, patches };
};

const containsSequence = (haystack, needle) => {
    outer: for (let at = 0; at + needle.length <= haystack.length; at++) {
        for (let i = 0; i < needle.length; i++) if (haystack[at + i] !== needle[i]) continue outer;
        return at;
    }
    return -1;
};

export class FakeVcLink {
    constructor(romChecksum = 0x047c, { version = null, batch = false, atomicPoll = false } = {}) {
        this.armed = 0;
        this.stopped = 0;
        this.bytes = [];
        this.outstandingCalls = 0;
        this.refusals = 0;
        this.clears = 0;
        this.romChecksum = romChecksum;
        this.phaseBytes = [];
        this.pendingReplies = [];
        this.phaseParsed = false;
        this.loaderReadyReplies = [];
        this.loaderPolls = 0;
        this.loaderPollTotal = 0;
        this.loaderOutstanding = 0;
        this.loaderOutstandingCalls = 0;
        this.maxLoaderOutstanding = 0;
        this.loaderReady = false;
        this.board = version ? { info: { version } } : null;
        this.batch = batch;
        this.atomicPoll = atomicPoll;
        this.batchCalls = 0;
        this.pollCalls = 0;
        this.drainCalls = 0;
        this.pollStep = 0;
        this.damaged = []; // the writes, by address and length, whose last byte is lost: once for each entry
        this.probesLost = 0; // reads of the ROM checksum that bring nothing
        this.onQuery = null;
    }

    async armRaw() { this.armed++; }

    async exchangeRaw(byte) {
        // Exercise the send-window retry path without duplicating a byte.
        if (this.bytes.length % 53 === 7 && this.refusals % 2 === 0) {
            this.refusals++;
            return { byte: NO_INPUT, phase: 0 };
        }
        // The real loader only advances when the page keeps the serial clock
        // running. Make the ready 0xFF appear only after several idle clocks.
        if (!this.loaderReady && byte === NO_INPUT) {
            this.loaderPolls++;
            this.loaderPollTotal++;
            this.loaderOutstanding++;
            this.maxLoaderOutstanding = Math.max(this.maxLoaderOutstanding, this.loaderOutstanding);
            if (this.loaderPolls === 2) this.loaderReadyReplies.push(0x00);
            if (this.loaderPolls >= 4) {
                this.loaderReady = true;
                this.loaderOutstanding = 0;
                this.loaderReadyReplies.push(0xFF);
            }
        }
        this.bytes.push(byte);
        this.phaseBytes.push(byte);
        this.refusals++;
        return { byte: NO_INPUT, phase: RAW_ACCEPTED };
    }

    async exchangeRawBatch(bytes) {
        this.batchCalls++;
        let accepted = 0;
        for (const byte of bytes) {
            const reply = await this.exchangeRaw(byte);
            if (reply.phase !== RAW_ACCEPTED) break;
            accepted++;
        }
        return accepted;
    }

    async rawPoll() {
        this.pollCalls++;
        if (!this.loaderReady) {
            if (++this.pollStep % 3 === 0) {
                this.loaderPolls++;
                this.loaderPollTotal++;
            }
            if (this.loaderPolls === 2) {
                this.loaderOutstanding = 1;
                return { kind: 'reply-queued', byte: 0x00 };
            }
            if (this.loaderPolls >= 4) {
                this.loaderReady = true;
                this.loaderOutstanding = 0;
                return { kind: 'reply', byte: 0xFF };
            }
            if (this.pollStep % 2) {
                this.loaderOutstanding = 1;
                this.maxLoaderOutstanding = Math.max(this.maxLoaderOutstanding, 1);
                return { kind: 'queued' };
            }
            return { kind: 'waiting', outstanding: 1 };
        }
        const reply = await this.rawReply();
        return reply === null ? { kind: 'waiting', outstanding: 0 } : { kind: 'reply', byte: reply };
    }

    async rawDrain() {
        this.drainCalls++;
        const replies = [];
        while (replies.length < 3) {
            const reply = await this.rawReply();
            if (reply === null) break;
            replies.push(reply);
        }
        return Uint8Array.from(replies);
    }

    async rawOutstanding() {
        this.outstandingCalls++;
        const held = this.onQuery?.();
        if (held) return held;
        if (!this.loaderReady && this.loaderOutstanding && ++this.loaderOutstandingCalls >= 2) {
            this.loaderOutstanding = 0;
            this.loaderOutstandingCalls = 0;
        }
        return Math.max(this.outstandingCalls < 3 ? 3 : 0, this.loaderReady ? 0 : this.loaderOutstanding);
    }

    async clearRawReplies() {
        this.clears++;
        this.phaseBytes = [];
        this.pendingReplies = [];
        this.phaseParsed = false;
    }

    async rawReply() {
        if (this.loaderReadyReplies.length) return this.loaderReadyReplies.shift();
        if (!this.pendingReplies.length) this._parsePhase();
        return this.pendingReplies.length ? this.pendingReplies.shift() : null;
    }

    _parsePhase() {
        if (this.phaseParsed) return;
        const bytes = this.phaseBytes;
        for (let at = 0; at + 5 < bytes.length; at++) {
            if (bytes[at] !== FD) continue;
            const kind = bytes[at + 1];
            if (kind === 1) {
                const length = bytes[at + 4] | (bytes[at + 5] << 8);
                const dataAt = at + 6 + 32 + 1;
                if (dataAt + length > bytes.length) return;
                this.phaseParsed = true;
                let sum = 0;
                for (let i = 0; i < length; i++) sum = (sum + bytes[dataAt + i]) & 0xFFFF;
                const address = bytes[at + 2] | (bytes[at + 3] << 8);
                const hit = this.damaged.findIndex((each) => each.address === address && each.length === length);
                if (hit >= 0) {
                    this.damaged.splice(hit, 1);
                    sum = (sum + 0x22) & 0xFFFF;
                }
                this.pendingReplies = [NO_INPUT, NO_INPUT, 0, sum & 0xFF, sum >> 8, 0, NO_INPUT];
                return;
            }
            if (kind === 2) {
                const address = bytes[at + 2] | (bytes[at + 3] << 8);
                const length = bytes[at + 4] | (bytes[at + 5] << 8);
                this.phaseParsed = true;
                if (address === VC_ROM_CHECKSUM_ADDRESS && this.probesLost > 0) {
                    this.probesLost--;
                    this.pendingReplies = [NO_INPUT, NO_INPUT];
                    return;
                }
                const data = address === VC_ROM_CHECKSUM_ADDRESS
                    ? [this.romChecksum >> 8, this.romChecksum & 0xFF]
                    : new Array(length).fill(0xF0);
                this.pendingReplies = [
                    NO_INPUT, 2, address & 0xFF, address >> 8, length,
                    data[0], ...data, NO_INPUT,
                ];
                return;
            }
        }
    }

    async stopRaw() {
        this.stopped++;
        // Disabling raw mode resets the board wire; a rematch starts a fresh loader cycle.
        this.loaderReadyReplies = [];
        this.loaderPolls = 0;
        this.loaderOutstanding = 0;
        this.loaderOutstandingCalls = 0;
        this.loaderReady = false;
        this.pollStep = 0;
        this.outstandingCalls = 0;
        this.phaseBytes = [];
        this.pendingReplies = [];
        this.phaseParsed = false;
    }
}

class FakeVcProtocol {
    constructor(game) {
        this.SPECIAL_SECTIONS_LEN = [10, 418, 197];
        this.SECTION_FILLERS = [{}, {}, {}];
        this.language = 2;
        this.isJapanese = false;
        this.stopTrade = false;
        this.isPlayer1 = false;
        this.vcGame = { shift: NO_INPUT, received: 0, lastAt: 0 };
        this.fedSections = [null, null, null];
        this.calls = [];
        this.game = game;
    }

    async sitToTable() { return true; }

    async readVcSectionRaw(index, source, skipSync) {
        this.calls.push({ index, source: Uint8Array.from(source), skipSync });
        const value = this.game.parts[index];
        return new Uint8Array(value);
    }

    createPartyReader(bytes) { return { party: new Uint8Array(bytes) }; }
}

class FakeGbProtocol {
    constructor(game) {
        this.SPECIAL_SECTIONS_LEN = [10, 418, 197];
        this.SECTION_FILLERS = [{}, {}, {}];
        this.language = 2;
        this.isJapanese = false;
        this.stopTrade = false;
        this.usb = { passiveLink: { master: true } };
        this.fedSections = [null, null, null];
        this.calls = [];
        this.keepAlive = [];
        this.game = game;
    }

    get isDeviceMaster() { return this.usb.passiveLink.master; }
    async sitToTable() { return true; }
    async exchangeByte(byte) { this.keepAlive.push(byte); return NO_INPUT; }
    prepareChecksForSection() {}
    getSectionLength(index) { return this.SPECIAL_SECTIONS_LEN[index]; }
    getSectionChecker() { return new Array(418).fill((value) => value); }

    async readSection(index, source, skipSync) {
        this.calls.push({ index, source: Uint8Array.from(source), skipSync });
        return new Uint8Array(this.game.parts[index]);
    }

    async exchangeSectionAsFollower(index, length, fillers, source, checker, starter) {
        this.calls.push({ index, length, source: Uint8Array.from(source), starter });
        const value = this.game.parts[index];
        return new Uint8Array(value);
    }

    createPartyReader(bytes) { return { party: new Uint8Array(bytes) }; }
}

export async function testGen1VcBattle(check) {
    const expectedProfiles = [
        ['red_ja', 0x170c, 1, 0xb866],
        ['green_ja', 0x170d, 1, 0xf547],
        ['blue_ja', 0x170e, 1, 0xdc36],
        ['yellow_ja', 0x170f, 1, 0xd984],
        ['red_en', 0x1710, 2, 0x91e6],
        ['blue_en', 0x1711, 2, 0x9d0a],
        ['yellow_en', 0x1712, 2, 0x047c],
        ['red_de', 0x1713, 5, 0x5cdc],
        ['blue_de', 0x1714, 5, 0x2ebc],
        ['yellow_de', 0x1715, 5, 0x66fb],
        ['red_fr', 0x1716, 3, 0x7afc],
        ['blue_fr', 0x1717, 3, 0x56a4],
        ['yellow_fr', 0x1718, 3, 0xb7c1],
        ['red_es', 0x1719, 7, 0x384a],
        ['blue_es', 0x171a, 7, 0x14d7],
        ['yellow_es', 0x171b, 7, 0x5637],
        ['red_it', 0x171c, 4, 0x89d2],
        ['blue_it', 0x171d, 4, 0x5e9c],
        ['yellow_it', 0x171e, 4, 0x4e8f],
    ];
    const profiles = Object.values(GEN1_VC_BATTLE_PROFILES);
    check(profiles.length === expectedProfiles.length
        && expectedProfiles.every(([id, titleId, languageCode, romChecksum]) => {
            const profile = GEN1_VC_BATTLE_PROFILES[id];
            return profile?.titleId === titleId
                && profile.languageCode === languageCode
                && profile.romChecksum === romChecksum
                && profile.layout === 'paged-wram'
                && profile.overlayRuntime.length > 0
                && profile.setup.length > 0
                && profile.setupP1.length > 0
                && profile.setupP1.some((byte, index) => byte !== profile.setup[index])
                && profile.overlayBanks.every((part) => part.bank >= 0 && part.bank < 4
                    && part.offset >= 0);
        })
        && new Set(profiles.map((profile) => profile.romChecksum)).size === expectedProfiles.length,
    'the generated VC catalogue contains every commercial Gen 1 title and checksum');
    check(expectedProfiles.every(([, titleId]) => supportsGen1VcBattle((titleId << 8) | 0x10))
        && !supportsGen1VcBattle(0x00171f10) && !supportsGen1VcBattle(0x00172310),
    'the web client accepts all six Gen 1 language families and leaves later rooms to the cartridge fallback');
    const english = gen1VcProfilesForTitle(0x00171010);
    check(english.length === 3 && english.map((profile) => profile.id).join(',') === 'red_en,blue_en,yellow_en',
        'the shared English room resolves to Red, Blue, and Yellow candidates for the ROM probe');
    const japanese = gen1VcProfilesForTitle(0x00170C10);
    check(japanese.length === 4 && japanese.map((profile) => profile.id).join(',') === 'red_ja,green_ja,blue_ja,yellow_ja',
        'the shared Japanese room resolves to Red, Green, Blue, and Yellow candidates for the ROM probe');
    const german = gen1VcProfilesForTitle(0x00171310);
    check(german.length === 3 && german.map((profile) => profile.id).join(',') === 'red_de,blue_de,yellow_de',
        'the German room resolves to its three color candidates');
    const yellow = GEN1_VC_BATTLE_PROFILES.yellow_en;
    check(yellow.romChecksum === 0x047c && yellow.serialEnemyPartyAddress === 0xD892
        && yellow.sharedRngListAddress === 0xD147 && yellow.sharedRngListIndexAddress === 0xCCDE
        && yellow.serialPartyWriteLength === 415
        && yellow.layout === 'paged-wram' && yellow.overlayRuntime.length > 0
        && yellow.pageWindowAddress === 0xDA7F
        && yellow.overlayBanks.every((part) => part.bank >= 0 && part.bank < 4 && part.offset >= 0),
    'the Yellow VC profile has its own checksum, paged WRAM runtime, and SRAM page layout');

    const sampleReplies = Uint8Array.from([
        ...new Array(51).fill(0xFD),
        0x02, 0x4E, 0x01, 0x02, 0x04, 0x04, 0x7C,
    ]);
    const decodedRead = decodeVcRomRead(sampleReplies, VC_ROM_CHECKSUM_ADDRESS, VC_ROM_CHECKSUM_LENGTH);
    check(decodedRead && decodedRead[0] === 0x04 && decodedRead[1] === 0x7C,
        'the loader read reply decodes Yellow\'s checksum');

    const vcDecoded = sampleParty(2, 0x91);
    const gbDecoded = sampleParty(3, 0x92);
    const vc = encodedParty(vcDecoded);
    const gb = encodedParty(gbDecoded);
    const vcGame = { parts: { 0: new Uint8Array(10).fill(2), 1: vc.wire, 2: vc.patches }, shift: 0x5A };
    const gbGame = { parts: { 0: Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]), 1: gb.wire, 2: gb.patches } };
    const link = new FakeVcLink(0x047c, { version: '2.6.16', batch: true });
    const vcProtocol = new FakeVcProtocol(vcGame);
    const gbProtocol = new FakeGbProtocol(gbGame);
    const vcGameState = { shift: 0x5A, received: 9, lastAt: 0, afterBlocks: true };
    vcProtocol.vcGame = vcGameState;

    const statuses = [];
    const battle = new Gen1VcBattle({
        vcLink: link,
        vcProtocol,
        gbProtocol,
        commId: 0x00171010,
        log: () => {},
        onStatus: (side, view) => statuses.push([side, view.headline]),
    });
    await battle.arm();
    check(link.armed === 1, 'arming the battle asks the board for the raw post-table stream');
    battle.attach();
    await Promise.all([vcProtocol.sitToTable(), gbProtocol.sitToTable()]);
    const [fromVc, fromGb] = await Promise.all([vcProtocol.bufferedBattle(), gbProtocol.bufferedBattle()]);
    check(fromVc && fromGb, 'both buffered battle protocols complete their one real table exchange');
    check(battle.profile?.id === 'yellow_en',
        'the shared English room selects Yellow after reading the VC ROM checksum');

    check(gbProtocol.calls.length === 3 && gbProtocol.calls[0].index === 0
        && gbProtocol.calls[1].index === 1 && gbProtocol.calls[2].index === 2,
    'the Game Boy exchanges the random, party, and patch sections in order');
    check(vcProtocol.calls.length === 3 && vcProtocol.calls[0].index === 0
        && vcProtocol.calls[1].index === 1 && vcProtocol.calls[2].index === 2,
    'the VC exchanges the random, trigger, and trigger-patch sections in order');
    const gbRandom = gbGame.parts[0];
    check(vcProtocol.calls[0].source.every((byte, i) => byte === gbRandom[i]),
        'the Game Boy generated random list is the seed sent to the VC');
    const triggerWire = Uint8Array.from(GEN1_COLOSSEUM_PROFILES.en.party);
    RBYUtils.createPatchesData(triggerWire, new Uint8Array(197), false);
    check(vcProtocol.calls[1].source.every((byte, i) => byte === triggerWire[i]),
        'the VC party section receives the language Colosseum ACE trigger');
    check(containsSequence(vcProtocol.calls[1].source, gb.wire) === -1,
        'the Game Boy party is not the party delivered to the VC');
    check(gbProtocol.calls[1].source.every((byte, i) => byte === vc.wire[i]),
        'the Game Boy receives the real VC party');
    check(gbProtocol.calls[2].source.every((byte, i) => byte === vc.patches[i]),
        'the Game Boy receives the matching VC patch list');

    const vcOwn = vcProtocol.ownPokemon.party;
    const vcOther = vcProtocol.otherPokemon.party;
    const gbOwn = gbProtocol.ownPokemon.party;
    const gbOther = gbProtocol.otherPokemon.party;
    check(vcOwn.every((byte, i) => byte === vcDecoded[i]) && gbOwn.every((byte, i) => byte === gbDecoded[i]),
        'both protocols decode their real own parties after applying the wire patches');
    check(vcOther.every((byte, i) => byte === gbDecoded[i]) && gbOther.every((byte, i) => byte === vcDecoded[i]),
        'both protocols hold the real opponent party for BFL verification');
    check(vcProtocol.lastRandom.every((byte, i) => byte === gbRandom[i])
        && gbProtocol.lastRandom.every((byte, i) => byte === gbRandom[i]),
    'both protocols use the Game Boy random list as the shared battle seed');

    const expectedStream = Uint8Array.from([
        ...buildVcLoaderPrologue(),
        ...buildVcRomReadStream(VC_ROM_CHECKSUM_ADDRESS, VC_ROM_CHECKSUM_LENGTH),
        ...buildVcProfileStream(yellow, gbDecoded, gbRandom),
    ]);
    const expectedAt = containsSequence(link.bytes, expectedStream);
    check(expectedAt >= 1 && link.bytes[0] === 0x5A
        && link.bytes.slice(1, expectedAt).every((byte) => byte === NO_INPUT)
        && link.bytes.length === expectedAt + expectedStream.length,
    'the raw VC link receives the loader, checksum probe, party, Yellow overlay, and launch stream');
    check(link.loaderPollTotal >= 4 && link.maxLoaderOutstanding >= 1
        && link.maxLoaderOutstanding === 1 && link.batchCalls > 0 && link.pollCalls > 0
        && containsSequence(link.bytes, GEN1_UNIVERSAL_LOADER) === expectedAt,
        'the one-at-a-time loader wait flushes the pending byte without changing the stream');
    check(containsSequence(link.bytes, Uint8Array.of(FD, 0, 0x0A, 0, 0, 0)) > 0
        && containsSequence(link.bytes, profileBank(yellow, 0)) > 0,
    'the stream selects each SRAM bank before writing its overlay slice');
    check(containsSequence(link.bytes, Uint8Array.of(FD, 1, 0xF0, 0xC6, 1, 0)) > 0
        && containsSequence(link.bytes, yellow.overlayRuntime.subarray(0, 16)) > 0,
    'the paged stream carries the return map, SRAM pages, and fixed WRAM runtime');
    check(link.clears > 1 && link.refusals > link.bytes.length && link.stopped === 1,
        'each padded loader phase is acknowledged and raw mode is stopped afterwards');
    check(vcGameState.shift === NO_INPUT && statuses.some(([side]) => side === 'vc'),
        'the VC game is left ready for the normal action-sync clock');

    // Remaining in the Colosseum and sitting down again starts another real
    // table exchange. It must re-arm the board, run a fresh loader cycle, and
    // not reuse the first battle's resolved exchange.
    vcGameState.shift = 0x6B;
    await Promise.all([vcProtocol.sitToTable(), gbProtocol.sitToTable()]);
    const [fromVc2, fromGb2] = await Promise.all([
        vcProtocol.bufferedBattle(), gbProtocol.bufferedBattle(),
    ]);
    check(fromVc2 && fromGb2 && link.armed === 2 && link.stopped === 2
        && link.loaderPollTotal >= 8 && link.maxLoaderOutstanding === 1,
        'a same-room rematch re-arms raw mode and installs a second VC payload');
    check(vcProtocol.calls.length === 6 && gbProtocol.calls.length === 6,
        'the second battle exchanges all three table sections again on both sides');
    const secondBase = expectedAt + expectedStream.length;
    const secondAt = containsSequence(link.bytes.slice(secondBase), expectedStream);
    check(link.bytes[secondBase] === 0x6B && secondAt >= 1
        && link.bytes.slice(secondBase + 1, secondBase + secondAt).every((byte) => byte === NO_INPUT),
    'the second battle sends the complete VC loader and payload stream again');

    // Player 1 is the mirror image: capture the VC's own random list first,
    // seed the active Game Boy P2, and install the Player 1 return-seat setup.
    {
        const p1VcDecoded = sampleParty(2, 0xA1);
        const p1GbDecoded = sampleParty(3, 0xB2);
        const p1Vc = encodedParty(p1VcDecoded);
        const p1Gb = encodedParty(p1GbDecoded);
        const vcRandom = Uint8Array.of(0x18, 0x27, 0x36, 0x45, 0x54, 0x63, 0x72, 0x81, 0x90, 0xAF);
        const gbOwnRandom = new Uint8Array(10).fill(0x33);
        const vcGame = { parts: { 0: vcRandom, 1: p1Vc.wire, 2: p1Vc.patches }, shift: 0x77 };
        const gbGame = { parts: { 0: gbOwnRandom, 1: p1Gb.wire, 2: p1Gb.patches } };
        const p1Link = new FakeVcLink(0x047C);
        const p1VcProtocol = new FakeVcProtocol(vcGame);
        const p1GbProtocol = new FakeGbProtocol(gbGame);
        const p1State = { shift: 0x77, received: 4, lastAt: 0, afterBlocks: true };
        p1VcProtocol.isPlayer1 = true;
        p1VcProtocol.vcGame = p1State;
        p1GbProtocol.usb.passiveLink.master = false;

        const p1Battle = new Gen1VcBattle({
            vcLink: p1Link,
            vcProtocol: p1VcProtocol,
            gbProtocol: p1GbProtocol,
            commId: 0x00171010,
            log: () => {},
        });
        await p1Battle.arm();
        p1Battle.attach();
        await Promise.all([p1VcProtocol.sitToTable(), p1GbProtocol.sitToTable()]);
        const [p1FromVc, p1FromGb] = await Promise.all([
            p1VcProtocol.bufferedBattle(), p1GbProtocol.bufferedBattle(),
        ]);
        check(p1FromVc && p1FromGb && p1Battle.profile?.id === 'yellow_en',
            'Player 1 VC still identifies the ROM through the resident loader');
        check(p1VcProtocol.calls.length === 3 && p1GbProtocol.calls.length === 3
            && p1VcProtocol.calls[0].index === 0 && p1GbProtocol.calls[0].index === 0,
        'a Player 1 battle exchanges all three blocks in order on both sides');
        check(p1GbProtocol.keepAlive.length > 0 && p1GbProtocol.keepAlive.every((byte) => byte === NO_INPUT),
            'the active Game Boy P2 stays clocked with no-input units during the VC loader wait');
        check(p1VcProtocol.calls[0].source.every((byte) => byte === 0),
            'the VC Player 1 random section starts with the peer placeholder');
        check(p1GbProtocol.calls[0].source.every((byte, index) => byte === vcRandom[index]),
            'the active Game Boy P2 receives the 3DS Player 1 random list');
        const trigger = Uint8Array.from(GEN1_COLOSSEUM_PROFILES.en.party);
        RBYUtils.createPatchesData(trigger, new Uint8Array(197), false);
        check(p1VcProtocol.calls[1].source.every((byte, index) => byte === trigger[index])
            && p1GbProtocol.calls[1].source.every((byte, index) => byte === p1Vc.wire[index])
            && p1GbProtocol.calls[2].source.every((byte, index) => byte === p1Vc.patches[index]),
        'the trigger reaches the VC while the Game Boy receives the real VC party and patches');
        check(p1VcProtocol.lastRandom.every((byte, index) => byte === vcRandom[index])
            && p1GbProtocol.lastRandom.every((byte, index) => byte === vcRandom[index]),
        'both protocols use the 3DS Player 1 list as the shared battle seed');

        const phases = buildVcProfilePhases(yellow, p1GbDecoded, vcRandom, 1);
        const setupPhase = phases.find((phase) => phase.name === 'setup');
        const expectedP1 = Uint8Array.from([
            ...buildVcLoaderPrologue(),
            ...buildVcRomReadStream(VC_ROM_CHECKSUM_ADDRESS, VC_ROM_CHECKSUM_LENGTH),
            ...buildVcProfileStream(yellow, p1GbDecoded, vcRandom, 1),
        ]);
        check(setupPhase && containsSequence(setupPhase.bytes, yellow.setupP1) >= 1,
            'the profile phase writer selects the Player 1 setup image');
        check(containsSequence(p1Link.bytes, expectedP1) >= 1
            && containsSequence(p1Link.bytes, yellow.setupP1) >= 1,
        'the VC Player 1 stream installs the Player 1 return-seat payload and shared VC list');
        check(p1State.shift === NO_INPUT && p1Link.stopped === 1,
            'the VC Player 1 setup leaves the game ready for action sync');

        p1State.shift = 0x78;
        await Promise.all([p1VcProtocol.sitToTable(), p1GbProtocol.sitToTable()]);
        const [p1FromVc2, p1FromGb2] = await Promise.all([
            p1VcProtocol.bufferedBattle(), p1GbProtocol.bufferedBattle(),
        ]);
        const firstP1At = containsSequence(p1Link.bytes, expectedP1);
        check(p1FromVc2 && p1FromGb2 && firstP1At >= 0 && p1Link.armed === 2 && p1Link.stopped === 2
            && containsSequence(p1Link.bytes.slice(firstP1At + expectedP1.length), expectedP1) >= 0,
        'a same-room rematch also re-installs the VC Player 1 payload');
    }

    // Every commercial VC title must resolve through its room family, have a
    // unique inner-ROM checksum, receive the matching language trigger, and
    // build its own generated paged payload stream.
    for (const [profileId, titleId] of expectedProfiles) {
        const candidate = GEN1_VC_BATTLE_PROFILES[profileId];
        const candidateFamily = gen1VcProfilesForTitle((titleId << 8) | 0x10);
        const candidateProfileStream = buildVcProfileStream(candidate, gbDecoded, gbRandom);
        const candidateStream = buildVcLoaderStream(candidate, gbDecoded, null, gbRandom);
        const candidateTrigger = Uint8Array.from(GEN1_COLOSSEUM_PROFILES[candidate.language].party);
        RBYUtils.createPatchesData(candidateTrigger, new Uint8Array(197), false);
        check(candidateFamily.some((profile) => profile.id === profileId
            && profile.romChecksum === candidate.romChecksum)
            && candidateTrigger.length > 0
            && containsSequence(candidateStream, candidateProfileStream) >= 1,
        `${profileId} resolves from room 0x${titleId.toString(16)} and builds its own VC payload`);
    }

    // An unknown ROM is rejected before either the Game Boy party or an
    // overlay is sent, so a shared room ID can never install the wrong game.
    {
        const unknownLink = new FakeVcLink(0x1234);
        const unknownVc = new FakeVcProtocol(vcGame);
        unknownVc.vcGame.shift = 0x5A;
        const unknownGb = new FakeGbProtocol(gbGame);
        const unknown = new Gen1VcBattle({
            vcLink: unknownLink,
            vcProtocol: unknownVc,
            gbProtocol: unknownGb,
            commId: 0x00171010,
            log: () => {},
        });
        await unknown.arm();
        unknown.attach();
        await Promise.all([unknownVc.sitToTable(), unknownGb.sitToTable()]);
        const results = await Promise.allSettled([unknownVc.bufferedBattle(), unknownGb.bufferedBattle()]);
        check(results.every((result) => result.status === 'rejected'
            && /checksum 0x1234 is not supported/.test(result.reason.message)),
        'an unrecognised VC ROM is rejected by its checksum');
        check(unknownGb.calls.length === 1 && unknownGb.calls[0].index === 0,
            'the Game Boy is kept out of battle when the VC ROM cannot be identified');
        const prefix = Uint8Array.from([
            ...buildVcLoaderPrologue(),
            ...buildVcRomReadStream(VC_ROM_CHECKSUM_ADDRESS, VC_ROM_CHECKSUM_LENGTH),
        ]);
        const prefixAt = containsSequence(unknownLink.bytes, prefix);
        check(prefixAt >= 1 && unknownLink.bytes[0] === 0x5A
            && unknownLink.bytes.slice(1, prefixAt).every((byte) => byte === NO_INPUT)
            && unknownLink.bytes.length === prefixAt + prefix.length,
        'no game-specific overlay or launch bytes follow an unsupported checksum');
        await unknown.stop();
    }

    // The real VcTrading raw-section path keeps the trigger out of the sanity
    // checker and compacts a Japanese party to its 353-byte device form.
    {
        const calls = [];
        const game = {
            async exchangeBytes(block) {
                calls.push(Uint8Array.from(block));
                return new Uint8Array(block.length);
            },
        };
        const protocol = new RBYBattling({}, {}, () => {}, 'battle', true, true, { language: 1, inRoom: true });
        useVcForBattle(protocol, {}, 1, { game });
        const trigger = Uint8Array.from(GEN1_COLOSSEUM_PROFILES.ja.party);
        const patches = new Uint8Array(197);
        RBYUtils.createPatchesData(trigger, patches, false);
        await protocol.readVcSectionRaw(1, trigger, false);
        const device = colosseumPartyForCartridge(trigger, GEN1_COLOSSEUM_PROFILES.ja);
        check(calls[0].length === 6 + device.length
            && calls[0].slice(0, 6).every((byte) => byte === FD)
            && calls[0].slice(6).every((byte, i) => byte === device[i]),
        'the Japanese raw VC section sends six preamble bytes plus the compact 353-byte trigger party');
    }

    await testDamagedBlocks(check, yellow, gbDecoded, gbRandom);

    // A Japanese VC title compacts the enemy party in the launch buffer and
    // uses the same raw stream shape.
    const green = gen1VcProfilesForTitle(0x00170D10)
        .find((profile) => profile.id === 'green_ja');
    check(green?.romChecksum === 0xf547,
        'the Japanese family selects Green by its ROM checksum');
    const jpStream = buildVcLoaderStream(green, gbDecoded, null, gbRandom);
    check(containsSequence(jpStream, Uint8Array.of(FD, 1, 0x12, 0xD8, 355 & 0xFF, 355 >> 8)) > 0
        || containsSequence(jpStream, Uint8Array.of(FD, 1, 0x12, 0xD8, (355 & 0xFF), (355 >> 8))) > 0,
    'the Japanese VC envelope writes the compact 355-byte enemy party');
}

/** A pause of the wireless link damages the block it falls into: the block goes again, a written page with its bank. */
async function testDamagedBlocks(check, profile, party, random) {
    const page = profile.overlayBanks[2];
    const short = { ...profile, overlayBanks: [profile.overlayBanks[0], page] };
    const install = async (link) => {
        const log = [];
        const battle = new Gen1VcBattle({
            vcLink: link, vcProtocol: { vcGame: { shift: null }, language: 2 }, commId: 0x00171010, log: (line) => log.push(line),
        });
        await battle.arm();
        const error = await (async () => {
            await battle._beginVcPayload();
            battle.profile = short;
            await battle._finishVcPayload(party, random, 1);
        })().then(() => null, (caught) => caught);
        return { error, again: log.filter((line) => line.includes('sending it again')) };
    };
    const count = (bytes, needle) => {
        let found = 0;
        for (let at = 0; at + needle.length <= bytes.length; at++) if (needle.every((byte, i) => bytes[at + i] === byte)) found++;
        return found;
    };
    const link = new FakeVcLink(profile.romChecksum);
    link.probesLost = 1;
    link.damaged = [
        { address: profile.setupAddress, length: profile.setupP1.length },
        { address: page.address + 512, length: page.length - 512 },
        { address: page.address + 512, length: page.length - 512 },
    ];
    const broken = new FakeVcLink(profile.romChecksum);
    broken.damaged = Array.from({ length: 9 }, () => ({ address: page.address, length: 512 }));
    const [{ error, again }, failed] = await Promise.all([install(link), install(broken)]);
    check(error === null && again.length === 3, 'damaged blocks of the VC payload are sent again until they arrive whole');
    const write = (address, length) => [FD, 1, address & 0xFF, address >> 8, length & 0xFF, length >> 8];
    check(count(link.bytes, write(page.address, 512)) === 1 && count(link.bytes, write(page.address + 512, page.length - 512)) === 3,
        'only the damaged block of a page goes again');
    check(count(link.bytes, [FD, 0, 0x0A, page.bank, 0, 0]) === 3, 'a block goes again with its memory bank selected');
    check(count(link.bytes, [FD, 2, 0x4E, 0x01, 2, 0]) === 2, 'the ROM checksum is read again when no reply came');

    check(/did not acknowledge page-1 /.test(failed.error?.message ?? '') && failed.again.length === 4 && broken.stopped === 1,
        'a block that never arrives whole ends the setup');

    // The launched game answers the last byte with its first action: its player may think for minutes
    const slow = new FakeVcLink(profile.romChecksum), now = Date.now;
    const launch = [FD, 3, profile.launchAddress & 0xFF, profile.launchAddress >> 8, 0, 0];
    let queries = 0, skipped = 0;
    slow.onQuery = () => {
        const tail = slow.bytes.slice(-launch.length);
        if (!containsPart(slow.bytes, profile.launch) || !launch.every((byte, i) => tail[i] === byte) || queries > 5) return 0;
        queries++;
        skipped += 60000;
        return 1;
    };
    Date.now = () => now() + skipped;
    try {
        const { error: late } = await install(slow);
        check(late === null && queries > 5 && slow.stopped === 1, 'the first action of a battle may take its player minutes');
    } finally {
        Date.now = now;
    }
}

const containsPart = (bytes, part) => containsSequence(bytes, part.subarray(0, 32)) >= 0;

function profileBank(profile, bank) {
    const part = profile.overlayBanks.find((each) => each.bank === bank);
    return part ? profile.overlay.subarray(part.offset, part.offset + Math.min(16, part.length)) : new Uint8Array(0);
}
