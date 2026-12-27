// Tests for the VC-side Gen 1 battle payload controller; no hardware:
// node web/tests/gen1-vc-battle.mjs (also run by web/tests/run.mjs)

import {
    buildVcLoaderPrologue,
    buildVcLoaderStream,
    buildVcProfileStream,
    buildVcRomReadStream,
    decodeVcRomRead,
    Gen1VcBattle,
    supportsGen1VcBattle,
    VC_ROM_CHECKSUM_ADDRESS,
    VC_ROM_CHECKSUM_LENGTH,
} from '../src/services/Gen1VcBattle.js?v=127';
import {
    GEN1_VC_BATTLE_PROFILES,
    gen1VcProfilesForTitle,
} from '../src/services/Gen1VcBattlePayload.js?v=126';
import {
    GEN1_COLOSSEUM_PROFILES,
    GEN1_UNIVERSAL_LOADER,
} from '../src/services/Gen1BattlePayload.js?v=112';
import { RBYUtils } from '../src/services/RBYUtils.js?v=108';
import { RBYBattling } from '../src/services/RBYBattling.js?v=108';
import { useVcForBattle } from '../src/services/VcTrading.js?v=110';
import { colosseumPartyForCartridge } from '../src/services/Gen1CartBattle.js?v=112';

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

class FakeVcLink {
    constructor(romChecksum = 0x047c) {
        this.armed = 0;
        this.stopped = 0;
        this.bytes = [];
        this.outstandingCalls = 0;
        this.refusals = 0;
        this.clears = 0;
        this.romChecksum = romChecksum;
        this.phaseBytes = [];
        this.pendingReplies = [];
        this.loaderReadyReplies = [];
        this.loaderPolls = 0;
        this.loaderOutstanding = 0;
        this.loaderOutstandingCalls = 0;
        this.maxLoaderOutstanding = 0;
        this.loaderReady = false;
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
            this.loaderOutstanding++;
            this.maxLoaderOutstanding = Math.max(this.maxLoaderOutstanding, this.loaderOutstanding);
        }
        this.bytes.push(byte);
        this.phaseBytes.push(byte);
        this.refusals++;
        return { byte: NO_INPUT, phase: RAW_ACCEPTED };
    }

    async rawOutstanding() {
        this.outstandingCalls++;
        if (!this.loaderReady && this.loaderOutstanding && ++this.loaderOutstandingCalls >= 2) {
            this.loaderOutstanding = 0;
            this.loaderOutstandingCalls = 0;
            if (this.loaderPolls === 2) this.loaderReadyReplies.push(0x00);
            if (this.loaderPolls === 4) {
                this.loaderReady = true;
                this.loaderReadyReplies.push(0xFF);
            }
        }
        return Math.max(this.outstandingCalls < 3 ? 3 : 0, this.loaderOutstanding);
    }

    async clearRawReplies() {
        this.clears++;
        this.phaseBytes = [];
        this.pendingReplies = [];
    }

    async rawReply() {
        if (this.loaderReadyReplies.length) return this.loaderReadyReplies.shift();
        if (!this.pendingReplies.length) this._parsePhase();
        return this.pendingReplies.length ? this.pendingReplies.shift() : null;
    }

    _parsePhase() {
        const bytes = this.phaseBytes;
        for (let at = 0; at + 5 < bytes.length; at++) {
            if (bytes[at] !== FD) continue;
            const kind = bytes[at + 1];
            if (kind === 1) {
                const length = bytes[at + 4] | (bytes[at + 5] << 8);
                const dataAt = at + 6 + 32 + 1;
                if (dataAt + length > bytes.length) return;
                let sum = 0;
                for (let i = 0; i < length; i++) sum = (sum + bytes[dataAt + i]) & 0xFFFF;
                this.pendingReplies = [NO_INPUT, NO_INPUT, 0, sum & 0xFF, sum >> 8, 0, NO_INPUT];
                return;
            }
            if (kind === 2) {
                const address = bytes[at + 2] | (bytes[at + 3] << 8);
                const length = bytes[at + 4] | (bytes[at + 5] << 8);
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

    async stopRaw() { this.stopped++; }
}

class FakeVcProtocol {
    constructor(game) {
        this.SPECIAL_SECTIONS_LEN = [10, 418, 197];
        this.SECTION_FILLERS = [{}, {}, {}];
        this.language = 2;
        this.isJapanese = false;
        this.stopTrade = false;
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
        this.game = game;
    }

    get isDeviceMaster() { return this.usb.passiveLink.master; }
    async sitToTable() { return true; }
    prepareChecksForSection() {}
    getSectionLength(index) { return this.SPECIAL_SECTIONS_LEN[index]; }
    getSectionChecker() { return new Array(418).fill((value) => value); }

    async exchangeSectionAsFollower(index, length, fillers, source, checker, starter) {
        this.calls.push({ index, length, source: Uint8Array.from(source), starter });
        const value = this.game.parts[index];
        return new Uint8Array(value);
    }

    createPartyReader(bytes) { return { party: new Uint8Array(bytes) }; }
}

export async function testGen1VcBattle(check) {
    check(supportsGen1VcBattle(0x00171010) && supportsGen1VcBattle(0x00171110)
        && supportsGen1VcBattle(0x00171210) && supportsGen1VcBattle(0x00170D10)
        && !supportsGen1VcBattle(0x00171310),
    'the web client accepts every implemented VC family and leaves others to the cartridge fallback');
    const english = gen1VcProfilesForTitle(0x00171010);
    check(english.length === 3 && english.map((profile) => profile.id).join(',') === 'red_en,blue_en,yellow_en',
        'the shared English room resolves to Red, Blue, and Yellow candidates for the ROM probe');
    const yellow = GEN1_VC_BATTLE_PROFILES.yellow_en;
    check(Object.keys(GEN1_VC_BATTLE_PROFILES).length === 4,
        'the generated VC catalogue contains the four built profiles');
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
    const link = new FakeVcLink(0x047c);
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
    check(link.loaderPolls >= 4 && link.maxLoaderOutstanding === 1
        && containsSequence(link.bytes, GEN1_UNIVERSAL_LOADER) === expectedAt,
        'the pending patch-list byte is flushed before the universal loader');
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

    // A Japanese VC title compacts the enemy party in the launch buffer and
    // uses the same raw stream shape.
    const green = gen1VcProfilesForTitle(0x00170D10)[0];
    const jpStream = buildVcLoaderStream(green, gbDecoded, null, gbRandom);
    check(containsSequence(jpStream, Uint8Array.of(FD, 1, 0x12, 0xD8, 355 & 0xFF, 355 >> 8)) > 0
        || containsSequence(jpStream, Uint8Array.of(FD, 1, 0x12, 0xD8, (355 & 0xFF), (355 >> 8))) > 0,
    'the Japanese VC envelope writes the compact 355-byte enemy party');
}

function profileBank(profile, bank) {
    const part = profile.overlayBanks.find((each) => each.bank === bank);
    return part ? profile.overlay.subarray(part.offset, part.offset + Math.min(16, part.length)) : new Uint8Array(0);
}
