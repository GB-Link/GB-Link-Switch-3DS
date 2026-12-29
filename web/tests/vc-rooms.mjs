
import { colosseumTitle, isKoreanTimeCapsule, languageFamily, roomFamily, roomKind } from '../js/vc/room-ids.js';
import { Gen1VcBattle } from '../src/services/Gen1VcBattle.js';

const GAMES = [ // [titles, language, its Gen 1 room or Time Capsule, Trade Center, Colosseum]
    [[0x170C, 0x170D, 0x170E, 0x170F], 1, 0x170C],
    [[0x1710, 0x1711, 0x1712], 2, 0x1710],
    [[0x1713, 0x1714, 0x1715], 5, 0x1710],
    [[0x1716, 0x1717, 0x1718], 3, 0x1710],
    [[0x1719, 0x171A, 0x171B], 7, 0x1710],
    [[0x171C, 0x171D, 0x171E], 4, 0x1710],
    [[0x1723, 0x1724, 0x1725], 1, 0x170C, 0x1723, 0x1724],
    [[0x1726, 0x1727, 0x1728], 2, 0x1710, 0x1726, 0x1727],
    [[0x1729, 0x172A, 0x172B], 5, 0x1710, 0x1726, 0x1727],
    [[0x172C, 0x172D, 0x172E], 3, 0x1710, 0x1726, 0x1727],
    [[0x172F, 0x1730, 0x1731], 7, 0x1710, 0x1726, 0x1727],
    [[0x1732, 0x1733, 0x1734], 4, 0x1710, 0x1726, 0x1727],
    [[0x1735, 0x1736], 6, 0x1725, 0x1735, 0x1736],
];

export function testVcRooms(check) {
    check(GAMES.reduce((sum, [titles]) => sum + titles.length, 0) === 39, 'the room table covers all 39 Virtual Console games');
    for (const [[title], lang, first, trade, battle] of GAMES) {
        const name = `the games from title ${title.toString(16)} on`;
        for (const byte of [0x10, 0x90]) {
            const id = (room) => (room << 8) | byte;
            check([first, trade, battle].filter(Boolean).every((room) => roomFamily(id(room)) === languageFamily(lang)), `${name}: every room is their language family's (${byte.toString(16)})`);
            check(roomKind(id(first)) === null, `${name}: the Gen 1 room does not say what is played (${byte.toString(16)})`);
            if (trade) check(roomKind(id(trade)) === 'link' && roomKind(id(battle)) === 'battle', `${name}: the Trade Center and the Colosseum (${byte.toString(16)})`);
            check(isKoreanTimeCapsule(id(first)) === (lang === 6), `${name}: only Korea's Time Capsule is its own (${byte.toString(16)})`);
        }
        check(colosseumTitle(battle ? 2 : 1, lang) === (battle ?? first), `${name}: the board hosts the Colosseum they look for`);
    }
    check(colosseumTitle(1, 6) === null, 'there is no Gen 1 Colosseum for a Korean game');
    check(roomFamily(null) === null && roomFamily(0x00180010) === null && roomKind(0) === null, 'another room is none of them');

    for (const [[title], lang, first, trade] of GAMES) {
        if (trade) continue;
        const battle = new Gen1VcBattle({ vcLink: { armRaw() {}, exchangeRaw() {} }, vcProtocol: { language: lang, vcGame: {} }, commId: (first << 8) | 0x10 });
        check(battle.profiles.length > 2 && battle.profiles[0].titleId === title && battle.profiles.every((each) => each.languageCode === lang),
            `a Gen 1 battle looks for the games of language ${lang}, whose room is ${first.toString(16)}`);
    }
}
