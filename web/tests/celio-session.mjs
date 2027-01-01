// The page's Celio session against a stand-in server with protocol version 1: which server it
// goes to, who leads, players coming and going, and sessions it turns down.

import { CELIO_SERVERS, CelioSession } from '../js/cable/celio.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(ready, ms = 2500) {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(5)) if (ready()) return true;
    return false;
}

// One server for every socket: `answer` is what it says to sessionCreate and sessionJoin.
function fakeServer({ answer, version = 1, pings = {} }) {
    const server = { sockets: [], log: [] };
    class Socket {
        constructor(url) { this.url = url; server.sockets.push(this); queueMicrotask(() => this.say('0{}')); }
        say(text) { this.onmessage({ data: text }); }
        event(name, data) { this.say(`421${JSON.stringify([name, { uuid: crypto.randomUUID(), ...data }])}`); }
        close() { server.log.push('closed'); }
        send(text) {
            if (text.startsWith('40')) {
                this.auth = JSON.parse(text.slice(2));
                queueMicrotask(() => this.say(this.auth.protocolVersion === version ? '40{}'
                    : `44${JSON.stringify({ message: 'Incompatible protocol version', data: { code: 'INCOMPATIBLE_PROTOCOL_VERSION', required: version } })}`));
            } else if (text.startsWith('42')) {
                const [, id, body] = /^42(\d*)(.*)$/.exec(text);
                const [name, data] = JSON.parse(body);
                server.log.push(name === 'deviceStatus' ? data.linkStatus : name);
                if (id) queueMicrotask(() => this.say(`43${id}${JSON.stringify([name.startsWith('session') ? answer : true])}`));
            }
        }
    }
    const fetch = async (url) => {
        const ping = pings[new URL(url).host.split('-')[2]];
        if (ping === undefined) throw new Error('no answer');
        await sleep(ping);
        return { ok: true };
    };
    return Object.assign(server, { Socket, fetch });
}

const ok = (value) => ({ variant: 'Ok', value: { id: '0042', currentPlayers: 1, ...value } });

async function visit(options, work) {
    const real = { WebSocket: globalThis.WebSocket, fetch: globalThis.fetch };
    const server = fakeServer(options);
    globalThis.WebSocket = server.Socket;
    globalThis.fetch = server.fetch;
    const board = Object.assign(new EventTarget(), { attached: true, sendAdapter() {}, setAdapterPort: async () => true });
    const session = new CelioSession(board, options.servers ? { servers: options.servers } : {});
    const notes = [];
    session.addEventListener('notice', (event) => notes.push(event.detail.text));
    try { await work({ session, server, notes }); } finally { await session.end(); Object.assign(globalThis, real); }
}
const refusal = (promise) => promise.then(() => null, (error) => error.message);

export async function testCelioSession(check) {
    const [us, asia] = CELIO_SERVERS;
    check(us.from === 0 && asia.to === 9999 && us.to + 1 === asia.from, 'Celio: its servers share out every Session Id');

    const created = ok({ slot: 0, currentStates: [2, 1, 0, 0] }), joined = ok({ slot: 1, currentStates: [3, 2, 0, 0] });
    for (const [pings, server, what] of [[{ us: 30, asia: 2 }, asia, 'on the nearest server'], [{ us: 30 }, us, 'not on one that does not answer'], [{}, us, 'on the first if none answers']]) {
        await visit({ answer: created, pings }, async ({ session, server: fake }) => {
            await session.create();
            check(fake.sockets.length === 1 && fake.sockets[0].url.startsWith(server.url), `Celio: a session is created ${what}`);
            check(fake.sockets[0].auth.protocolVersion === 1 && Boolean(fake.sockets[0].auth.clientId), 'Celio: the page names itself and the protocol version');
        });
    }
    for (const [id, server] of [['4999', us], ['5000', asia]]) {
        await visit({ answer: joined }, async ({ session, server: fake }) => {
            await session.join(id);
            check(fake.sockets[0].url.startsWith(server.url), `Celio: session ${id} is joined on its own server`);
        });
    }

    await visit({ answer: created, pings: {} }, async ({ session, server, notes }) => {
        await session.create();
        const [socket] = server.sockets;
        check(!session.partner, 'Celio: whoever creates a session is alone in it');
        socket.event('partyReady');
        socket.event('playerStateChanged', { slot: 1, state: 3 });
        check(session.partner, 'Celio: the other player came in');
        socket.event('playerStateChanged', { slot: 0, state: 7 });
        check(session.partner, 'Celio: a change of the page\'s own state is not theirs');
        socket.event('playerStateChanged', { slot: 1, state: 7 });
        check(!session.partner && notes.at(-1) === 'The other player left the session.', 'Celio: and left');
        socket.event('partyReady');
        check(session.partner && notes.at(-1) === '', 'Celio: the next one came in, and the note went');

        await session.start();
        socket.event('deviceCommand', { command: 0x10, args: { playerCount: 2, playerIndex: 0 } });
        check(session.role === 'parent', 'Celio: who created the session leads');
        session.translator.groupSeen = true;
        check(await until(() => server.log.includes(0xff03)), 'Celio: ready once the Switch is');
        socket.event('deviceCommand', { command: 0x12 });
        await sleep(300);
        check(!server.log.includes(0xff05), 'Celio: the other player\'s adapter gets time for the handshake');
        check(await until(() => server.log.includes(0xff05)), 'Celio: then the link is up');
        socket.event('playerStateChanged', { slot: 1, state: 7 });
        check(session.partner, 'Celio: a link closing is not a player leaving');

        server.log.length = 0;
        await session.leave();
        await sleep(50);
        check(server.log.includes('sessionLeft') && !server.log.includes('closed'), 'Celio: leaving is said before the connection closes');
        check(await until(() => server.log.includes('closed')), 'Celio: and then it closes');
    });

    await visit({ answer: joined }, async ({ session, server }) => {
        await session.join('0042');
        check(session.partner, 'Celio: who joins finds the other player there');
        await session.start();
        server.sockets[0].event('deviceCommand', { command: 0x10, args: { playerCount: 2, playerIndex: 1 } });
        check(session.role === 'child' && session.needsRoom, 'Celio: and the Switch joins, in a room to pick');
    });

    for (const [options, text, what] of [
        [{ answer: ok({ slot: 1, currentStates: [2, 2, 1, 0] }) }, 'for 3 players', 'a session for three'],
        [{ answer: ok({ full: true }) }, 'The Server refused', 'a server with the earlier protocol'],
        [{ answer: joined, version: 2 }, 'out of date', 'a server with a later protocol'],
        [{ answer: { variant: 'Err', error: 'Session is full' } }, 'Session is full', 'a full session'],
    ]) {
        await visit(options, async ({ session }) => {
            const said = await refusal(session.join('0042'));
            check(said?.includes(text) && session.sessionId === null, `Celio: ${what} is turned down (${said})`);
        });
    }
}
