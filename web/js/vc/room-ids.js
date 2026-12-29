// The rooms the 3DS's Virtual Console games open and look for, by the comm id they go on the air with (0x00tttt__, a title number and a
// byte of the console's). Read from the code of all 39 games: a room tells the game's language family, as every Western game opens the
// English ones. A Gen 1 room does not say whether it trades or battles, and a Gen 2 game in the Time Capsule opens one too, Korean Gold
// and Silver one of their own.

const JAPANESE = 1;
const KOREAN = 6;

const ROOM_TITLES = {
    japanese: { 1: 0x170C, link: 0x1723, battle: 0x1724 },
    western: { 1: 0x1710, link: 0x1726, battle: 0x1727 },
    korean: { 1: 0x1725, link: 0x1735, battle: 0x1736 },
};

// The comm id's last byte is the console's, whatever the game: 10 on a retail 3DS, 90 on one that reports itself as a development unit,
// which a Luma3DS setting makes any 3DS do. A 3DS finds only rooms with its own.
export const RETAIL_BYTE = 0x10;

const titleOf = (commId) => ((commId ?? 0) >>> 8) & 0xFFFF;

/** A language (as the trade code numbers them) as the family its rooms are shared by: 'japanese', 'western' or 'korean'. */
export const languageFamily = (lang) => (lang === JAPANESE ? 'japanese' : lang === KOREAN ? 'korean' : 'western');

/** The language family of the game whose room it is, or null for a room that is not among them. */
export const roomFamily = (commId) =>
    Object.keys(ROOM_TITLES).find((family) => Object.values(ROOM_TITLES[family]).includes(titleOf(commId))) ?? null;

/** 'link' for a Gen 2 Trade Center, 'battle' for a Gen 2 Colosseum, null for any other room. */
export const roomKind = (commId) =>
    ['link', 'battle'].find((kind) => Object.values(ROOM_TITLES).some((rooms) => rooms[kind] === titleOf(commId))) ?? null;

/** The title number of the Colosseum room a game looks for, or null: Korea has no Gen 1 games, and the Time Capsule only trades. */
export const colosseumTitle = (gen, lang) =>
    (gen === 1 && lang === KOREAN ? null : ROOM_TITLES[languageFamily(lang)][gen === 1 ? 1 : 'battle']);

export const isKoreanTimeCapsule = (commId) => titleOf(commId) === ROOM_TITLES.korean[1];
