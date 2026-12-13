import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { WebSocket } from 'ws';
import { createRealtimeServer } from '../app.js';
import { createRoomManager } from '../lib/rooms.js';
import { ROOM, fakeApi, members } from './helpers.js';

const SECRET = 'k'.repeat(32);
const ORIGIN = 'http://localhost:5173';
const silent = { info() {}, warn() {}, error() {} };

function ticketFor(name, { exp = Date.now() + 30_000, jti = randomUUID() } = {}) {
	const body = Buffer.from(JSON.stringify({ sub: `id-${name}`, name, exp, jti })).toString('base64url');
	return `${body}.${createHmac('sha256', SECRET).update(body).digest('base64url')}`;
}

async function startServer(options = {}) {
	const api = fakeApi({ [ROOM]: { status: 'waiting', members: members('ana', 'ben'), players: null } });
	const rooms = createRoomManager({ api, log: silent });
	const server = createRealtimeServer({
		ticketSecret: SECRET,
		allowedOrigins: [ORIGIN],
		rooms,
		log: silent,
		...options
	});
	await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
	return { server, port: server.address().port, api };
}

// A client that keeps every message and can wait for one
function connect(port, { origin = ORIGIN, autoPong = true } = {}) {
	const ws = new WebSocket(`ws://127.0.0.1:${port}/`, { origin, autoPong });
	const messages = [];
	let listeners = [];
	ws.on('message', (data) => {
		messages.push(JSON.parse(data.toString()));
		listeners.forEach((check) => check());
	});
	const closed = new Promise((resolve) => ws.on('close', (code, reason) => resolve({ code, reason: reason.toString() })));
	const failed = new Promise((resolve) => ws.on('error', resolve));
	const opened = new Promise((resolve, reject) => {
		ws.on('open', resolve);
		ws.on('error', reject);
	});
	opened.catch(() => {}); // a refused socket is awaited through `failed` instead

	function waitFor(predicate, timeoutMs = 2000) {
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error('timed out waiting for a message')), timeoutMs);
			function check() {
				const found = messages.find(predicate);
				if (found) {
					clearTimeout(timer);
					listeners = listeners.filter((l) => l !== check);
					resolve(found);
				}
			}
			listeners.push(check);
			check();
		});
	}

	return {
		ws,
		messages,
		closed,
		failed,
		opened,
		waitFor,
		send: (type, payload) => ws.send(JSON.stringify({ type, payload })),
		last: (type) => messages.findLast((m) => m.type === type)?.payload
	};
}

let main;

before(async () => {
	main = await startServer();
});

after(async () => {
	await main.server.shutdown();
});

test('health answers 200, with CORS for the frontend', async () => {
	const res = await fetch(`http://127.0.0.1:${main.port}/health`, { headers: { origin: ORIGIN } });
	assert.equal(res.status, 200);
	assert.equal(await res.text(), 'ok');
	assert.equal(res.headers.get('access-control-allow-origin'), ORIGIN);

	const other = await fetch(`http://127.0.0.1:${main.port}/health`, { headers: { origin: 'https://evil.example' } });
	assert.equal(other.headers.get('access-control-allow-origin'), null);
	assert.equal((await fetch(`http://127.0.0.1:${main.port}/nope`)).status, 404);
});

test('a socket from another origin is refused', async () => {
	const client = connect(main.port, { origin: 'https://evil.example' });
	const err = await client.failed;
	assert.match(String(err.message), /403/);
});

test('auth then join gets welcome and presence, and start gets everyone their state', async () => {
	const ana = connect(main.port);
	const ben = connect(main.port);
	await Promise.all([ana.opened, ben.opened]);

	ana.send('auth', { ticket: ticketFor('ana') });
	assert.deepEqual((await ana.waitFor((m) => m.type === 'welcome')).payload, { userId: 'id-ana', username: 'ana' });
	ana.send('join', { roomId: ROOM });
	await ana.waitFor((m) => m.type === 'presence');

	ben.send('auth', { ticket: ticketFor('ben') });
	await ben.waitFor((m) => m.type === 'welcome');
	ben.send('join', { roomId: ROOM });
	await ana.waitFor((m) => m.type === 'presence' && m.payload.canStart);

	ana.send('start');
	const state = await ben.waitFor((m) => m.type === 'state' && m.payload.game);
	assert.equal(state.payload.game.yourHand.length, 1);

	ana.send('play', { card: 'not a number' });
	assert.equal((await ana.waitFor((m) => m.type === 'error')).payload.code, 'bad_message');

	// closing a socket shows that player as disconnected to the others
	ben.ws.close();
	const presence = await ana.waitFor(
		(m) => m.type === 'presence' && m.payload.members.some((p) => p.username === 'ben' && !p.connected)
	);
	assert.ok(presence);
	ana.ws.close();
});

// Render's proxy passes data frames through but drops close frames from the service,
// so every coded close is first announced in an ordinary message.
test('a coded close is announced first with a closing message', async () => {
	const client = connect(main.port);
	await client.opened;
	client.send('auth', { ticket: 'not-a-ticket' });
	const { code } = await client.closed;
	assert.equal(code, 4001);
	assert.deepEqual(client.messages.at(-1), { type: 'closing', payload: { code: 4001, reason: 'Invalid ticket' } });
});

test('a tab replaced by a newer one is told so in a closing message', async () => {
	const older = connect(main.port);
	await older.opened;
	older.send('auth', { ticket: ticketFor('ana') });
	await older.waitFor((m) => m.type === 'welcome');
	older.send('join', { roomId: ROOM });
	await older.waitFor((m) => m.type === 'presence');

	const newer = connect(main.port);
	await newer.opened;
	newer.send('auth', { ticket: ticketFor('ana') });
	await newer.waitFor((m) => m.type === 'welcome');
	newer.send('join', { roomId: ROOM });

	assert.equal((await older.closed).code, 4000);
	assert.deepEqual(older.messages.at(-1), {
		type: 'closing',
		payload: { code: 4000, reason: 'Opened in another tab' }
	});
	newer.ws.close();
});

test('a message before auth closes the socket with 4001', async () => {
	const client = connect(main.port);
	await client.opened;
	client.send('join', { roomId: ROOM });
	assert.equal((await client.closed).code, 4001);
});

test('a replayed ticket closes the socket with 4001', async () => {
	const ticket = ticketFor('ana');
	const first = connect(main.port);
	await first.opened;
	first.send('auth', { ticket });
	await first.waitFor((m) => m.type === 'welcome');

	const second = connect(main.port);
	await second.opened;
	second.send('auth', { ticket });
	assert.equal((await second.closed).code, 4001);
	assert.ok(!second.messages.some((m) => m.type === 'welcome'));
	first.ws.close();
});

test('an expired ticket closes the socket with 4001', async () => {
	const client = connect(main.port);
	await client.opened;
	client.send('auth', { ticket: ticketFor('ana', { exp: Date.now() - 1 }) });
	assert.equal((await client.closed).code, 4001);
});

test('no auth within the time limit closes the socket with 4001', async () => {
	const quick = await startServer({ authTimeoutMs: 50 });
	try {
		const client = connect(quick.port);
		await client.opened;
		assert.equal((await client.closed).code, 4001);
	} finally {
		await quick.server.shutdown();
	}
});

test('a socket that stops answering pings is cut off', async () => {
	const quick = await startServer({ heartbeatMs: 30 });
	try {
		const client = connect(quick.port, { autoPong: false });
		await client.opened;
		const { code } = await client.closed;
		assert.equal(code, 1006); // terminated, no close frame
	} finally {
		await quick.server.shutdown();
	}
});
