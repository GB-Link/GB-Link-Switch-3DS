/**
 * The 3DS and a Game Boy at one table in this page: each game gets the other's real blocks at the first table, one block after the
 * other. The 3DS sends its whole block before it needs ours (VcGame.blockAhead), so for every section
 *
 *     3DS's block -> Game Boy -> its own block -> 3DS
 *
 * whichever of the two is Player 1: the Game Boy's block is exchanged in one piece either way, and both games wait between blocks as
 * long as it takes. Everything else of the trade or battle stays the protocols' own, in their synchronous mode.
 */
import { sleep } from './Timers.js?v=148';

const POLL_MS = 10;
// A Game Boy whose clock this end drives is kept going meanwhile, as in a synchronous exchange (synchSynchSection)
const CLOCK_MS = 100;

/** `vc`: the 3DS's trade or battle (VcTrading). `gb`: the Game Boy's, of the same generation and kind. */
export function shareTable(vc, gb) {
    const blocks = { vc: new Map(), gb: new Map() };

    const put = (side, index, section) => {
        if (index === 1) blocks[side].clear();
        blocks[side].set(index, section);
    };
    const take = async (side, index, idle = null) => {
        let clockAt = 0;
        while (!blocks[side].has(index)) {
            if (vc.stopTrade || gb.stopTrade) throw new Error('Trade stopped');
            if (idle && performance.now() - clockAt >= CLOCK_MS) {
                clockAt = performance.now();
                await idle();
            }
            await sleep(POLL_MS);
        }
        const section = blocks[side].get(index);
        blocks[side].delete(index);
        return section;
    };

    for (const session of [vc, gb]) {
        session.sharesTable = true;
        session.isBuffered = false;
        session.forcesBuffered = false;
    }

    vc.swapSection = async function (index, own) {
        put('vc', index, own);
        const theirs = await take('gb', index);
        this.peerRawSections[index] = new Uint8Array(theirs);
        this.prepareChecksForSection?.();
        const fillers = this.SECTION_FILLERS?.[index] || {};
        return this.checkedSectionData(theirs, own.length, fillers, this.getSectionChecker(index, false), index);
    };

    const readSection = gb.readSection.bind(gb);
    gb.readSection = async function (index, dataToSend, skipSync = false) {
        if (this.isBuffered || skipSync || index === 0) return readSection(index, dataToSend, skipSync);
        const theirs = await take('vc', index, this.isDeviceMaster ? null : () => this.exchangeByte(this.NO_INPUT));
        this.peerRawSections[index] = new Uint8Array(theirs);
        const own = await readSection(index, theirs, true);
        put('gb', index, own);
        const checked = new Uint8Array(this.fedSections[index]);
        if (index === 1) this.peerPartyData = checked;
        else if (index === 2) this.peerPatchData = checked;
        else this.peerMailData = checked;
        return own;
    };
}
