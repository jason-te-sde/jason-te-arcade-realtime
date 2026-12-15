import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRng } from '@jason-te-sde/arcade-core';
import { createRoomManager } from '../lib/rooms.js';
import { ROOM, fakeApi, fakeClock, fakeConn, flush, members } from './helpers.js';

const silent = { info() {}, warn() {}, error() {} };

function setup(names = ['ana', 'ben'], status = 'waiting') {
	const clock = fakeClock();
	const api = fakeApi({ [ROOM]: { status, members: members(...names), players: null } });
	const rooms = createRoomManager({
		api,
		random: createRng(1),
		timers: clock.timers,
		now: clock.now,
		log: silent
	});
	return { clock, api, rooms };
}

async function joinAll(rooms, names) {
	const conns = names.map((name) => fakeConn(`id-${name}`, name));
	for (const conn of conns) await rooms.join(conn, ROOM);
	return conns;
}

async function startedGame(names = ['ana', 'ben']) {
	const ctx = setup(names);
	const conns = await joinAll(ctx.rooms, names);
	await ctx.rooms.start(conns[0]);
	return { ...ctx, conns };
}

function hand(conn) {
	return conn.last('state').game.yourHand;
}

// Plays the highest card on the table (from what each player can see) until the game ends.
async function loseQuickly({ rooms, clock, conns }) {
	for (let guard = 0; guard < 20; guard++) {
		const game = conns[0].last('state').game;
		if (game.outcome) return;
		if (game.status === 'level-complete') {
			await clock.advance(3000);
			continue;
		}
		const holder = conns
			.filter((c) => hand(c)?.length)
			.sort((a, b) => hand(b).at(-1) - hand(a).at(-1))[0];
		rooms.play(holder, hand(holder)[0]);
		// play the rest of that hand from the top so a mistake happens
		await flush();
	}
	throw new Error('game did not end');
}

test('join loads the room from the API and broadcasts presence', async () => {
	const { rooms, api } = setup();
	const [ana, ben] = await joinAll(rooms, ['ana', 'ben']);
	assert.equal(api.count('getRoom'), 1);
	assert.equal(ana.roomId, ROOM);
	assert.deepEqual(ana.last('presence').members, [
		{ userId: 'id-ana', username: 'ana', connected: true },
		{ userId: 'id-ben', username: 'ben', connected: true }
	]);
	assert.equal(ana.last('presence').canStart, true);
	assert.equal(ben.last('state').game, null);
});

test('an unknown member triggers one API refresh, then not_member and close 4003', async () => {
	const { rooms, api } = setup();
	await joinAll(rooms, ['ana']);
	const stranger = fakeConn('id-zed', 'zed');
	await rooms.join(stranger, ROOM);
	assert.equal(api.count('getRoom'), 2);
	assert.deepEqual(stranger.errors(), ['not_member']);
	assert.equal(stranger.closedWith.code, 4003);
	assert.equal(stranger.roomId, null);
});

test('someone who joined through the API after the room was loaded can connect', async () => {
	const { rooms, api } = setup(['ana']);
	await joinAll(rooms, ['ana']);
	api.rooms[ROOM].members.push({ userId: 'id-cy', username: 'cy' });
	const cy = fakeConn('id-cy', 'cy');
	await rooms.join(cy, ROOM);
	assert.deepEqual(cy.errors(), []);
	assert.equal(cy.last('presence').members.length, 2);
});

test('an unknown room gets room_not_found and close 4004', async () => {
	const { rooms } = setup();
	const conn = fakeConn('id-ana', 'ana');
	await rooms.join(conn, '0123456789abcdef01234567');
	assert.deepEqual(conn.errors(), ['room_not_found']);
	assert.equal(conn.closedWith.code, 4004);
});

test('an unreachable API gets api_unavailable and close 1013 so the client retries', async () => {
	const { rooms, api } = setup();
	api.getRoom = async () => ({ ok: false, status: 0, data: null });
	const conn = fakeConn('id-ana', 'ana');
	await rooms.join(conn, ROOM);
	assert.deepEqual(conn.errors(), ['api_unavailable']);
	assert.equal(conn.closedWith.code, 1013);
});

test('the same user joining twice replaces the old connection and is listed once', async () => {
	const { rooms } = setup();
	const [first] = await joinAll(rooms, ['ana']);
	const second = fakeConn('id-ana', 'ana');
	await rooms.join(second, ROOM);
	assert.equal(first.closedWith.code, 4000);
	assert.equal(first.roomId, null);
	// the old socket's close event arrives later and must not disconnect the new one
	rooms.disconnect(first);
	const anas = second.last('presence').members.filter((m) => m.userId === 'id-ana');
	assert.deepEqual(anas, [{ userId: 'id-ana', username: 'ana', connected: true }]);
});

test('a connection that closed while the room was loading is not attached', async () => {
	const { rooms } = setup();
	const conn = fakeConn('id-ana', 'ana');
	const joining = rooms.join(conn, ROOM);
	conn.closed = true;
	rooms.disconnect(conn);
	await joining;
	assert.equal(rooms.rooms.get(ROOM)?.members.get('id-ana')?.conn ?? null, null);
});

test('start needs two connected members', async () => {
	const { rooms, api } = setup(['ana', 'ben', 'cy']);
	const [ana] = await joinAll(rooms, ['ana']);
	await rooms.start(ana);
	assert.deepEqual(ana.errors(), ['cannot_start']);
	assert.equal(api.count('startRoom'), 0);
});

test('start sends the connected members to the API and deals everyone their own hand', async () => {
	const { rooms, api } = setup(['ana', 'ben', 'cy']);
	const [ana, ben] = await joinAll(rooms, ['ana', 'ben']);
	const versionBefore = ana.last('state').version;
	await rooms.start(ben);
	assert.deepEqual(api.calls.find((c) => c[0] === 'startRoom')[2], ['id-ana', 'id-ben']);
	for (const conn of [ana, ben]) {
		const state = conn.last('state');
		assert.equal(state.status, 'in_progress');
		assert.equal(state.game.level, 1);
		assert.equal(state.game.lives, 2);
		assert.equal(state.game.yourHand.length, 1);
		assert.ok(state.version > versionBefore);
	}
	assert.notDeepEqual(hand(ana), hand(ben));
	assert.deepEqual(
		ana.last('presence').members.map((m) => m.username),
		['ana', 'ben']
	);
});

test('a second start while the first is in flight does nothing', async () => {
	const { rooms, api } = setup();
	const [ana, ben] = await joinAll(rooms, ['ana', 'ben']);
	await Promise.all([rooms.start(ana), rooms.start(ben)]);
	assert.equal(api.count('startRoom'), 1);
});

test('start after the game began is cannot_start', async () => {
	const { rooms, conns } = await startedGame();
	await rooms.start(conns[1]);
	assert.deepEqual(conns[1].errors(), ['cannot_start']);
});

test('play with the right card applies it and broadcasts', async () => {
	const { rooms, conns } = await startedGame();
	const [ana, ben] = conns;
	const card = hand(ana)[0];
	rooms.play(ana, card);
	assert.equal(ben.last('state').game.pileTop, card);
	assert.equal(ben.last('state').game.lastPlay.username, 'ana');
	assert.deepEqual(hand(ana), []);
});

test('a stale card gets not_your_lowest plus a fresh state and changes nothing', async () => {
	const { rooms, conns } = await startedGame();
	const [ana, ben] = conns;
	const before = ben.last('state');
	rooms.play(ana, hand(ana)[0] === 100 ? 99 : hand(ana)[0] + 1);
	assert.deepEqual(ana.errors(), ['not_your_lowest']);
	assert.equal(ana.last('state').version, before.version);
	assert.equal(ben.last('state').version, before.version);
	assert.equal(ben.last('state').game.pileCount, 0);
});

test('two plays in the same tick resolve by arrival order and everyone sees the same versions', async () => {
	const { rooms, conns } = await startedGame();
	const [ana, ben] = conns;
	const anaCard = hand(ana)[0];
	const benCard = hand(ben)[0];
	const startVersion = ana.last('state').version;
	rooms.play(ana, anaCard);
	rooms.play(ben, benCard);

	const game = ben.last('state').game;
	if (anaCard < benCard) {
		// both in order: the level is cleared without a mistake
		assert.equal(game.lives, 2);
		assert.equal(game.pileTop, benCard);
	} else {
		// ana's card arrived first while ben held a lower one: one life lost, ben's card discarded
		assert.equal(game.lives, 1);
		assert.equal(game.pileTop, anaCard);
		assert.deepEqual(game.lastPlay.discarded, [{ username: 'ben', card: benCard }]);
		assert.deepEqual(ben.errors(), ['not_playing']);
	}
	const versions = (conn) =>
		conn
			.all('state')
			.map((s) => s.version)
			.filter((v) => v > startVersion);
	assert.ok(versions(ana).length > 0);
	assert.deepEqual(versions(ana), versions(ben));
});

test('a disconnect during a game pauses it', async () => {
	const { rooms, conns } = await startedGame();
	const [ana, ben] = conns;
	rooms.disconnect(ben);
	const state = ana.last('state');
	assert.equal(state.game.paused, true);
	assert.deepEqual(state.game.waitingFor, [{ userId: 'id-ben', username: 'ben', secondsLeft: 30 }]);
	assert.equal(ana.last('presence').members[1].connected, false);
	rooms.play(ana, hand(ana)[0]);
	assert.deepEqual(ana.errors(), ['paused']);
});

test('rejoining within the grace period resumes and resends the hand', async () => {
	const { rooms, clock, conns } = await startedGame();
	const [ana, ben] = conns;
	const benHand = hand(ben);
	rooms.disconnect(ben);
	await clock.advance(20_000);
	const back = fakeConn('id-ben', 'ben');
	await rooms.join(back, ROOM);
	assert.deepEqual(hand(back), benHand);
	assert.equal(ana.last('state').game.paused, false);
	await clock.advance(20_000); // the old grace timer must not fire
	assert.equal(ana.last('state').game.players.find((p) => p.username === 'ben').removed, false);
});

test('no return within the grace period removes the player and the game goes on', async () => {
	const { rooms, clock, conns } = await startedGame(['ana', 'ben', 'cy']);
	const [ana, , cy] = conns;
	rooms.disconnect(cy);
	await clock.advance(30_000);
	const game = ana.last('state').game;
	assert.equal(game.paused, false);
	assert.equal(game.lives, 3);
	assert.deepEqual(
		game.players.filter((p) => p.removed).map((p) => p.username),
		['cy']
	);
	rooms.play(ana, hand(ana)[0]);
	assert.deepEqual(ana.errors(), []);
});

test('a removed player who comes back can watch but not play', async () => {
	const { rooms, clock } = await startedGame(['ana', 'ben', 'cy']);
	const cy = rooms.rooms.get(ROOM).members.get('id-cy').conn;
	rooms.disconnect(cy);
	await clock.advance(30_000);
	const back = fakeConn('id-cy', 'cy');
	await rooms.join(back, ROOM);
	assert.equal(back.last('state').game.yourHand, null);
	rooms.play(back, 50);
	assert.deepEqual(back.errors(), ['not_player']);
});

test('dropping below two players ends the game as abandoned and saves it', async () => {
	const { rooms, clock, api, conns } = await startedGame();
	rooms.disconnect(conns[1]);
	await clock.advance(30_000);
	assert.equal(conns[0].last('state').status, 'finished');
	assert.equal(conns[0].last('state').game.outcome, 'abandoned');
	assert.equal(api.count('saveResult'), 1);
	assert.deepEqual(api.calls.find((c) => c[0] === 'saveResult')[2].state.removed, ['id-ben']);
});

test('a completed level deals the next one after 3 seconds', async () => {
	const { rooms, clock, conns } = await startedGame();
	const [ana, ben] = conns;
	const order = [ana, ben].sort((a, b) => hand(a)[0] - hand(b)[0]);
	rooms.play(order[0], hand(order[0])[0]);
	rooms.play(order[1], hand(order[1])[0]);
	assert.equal(ana.last('state').game.status, 'level-complete');
	await clock.advance(2_999);
	assert.equal(ana.last('state').game.level, 1);
	await clock.advance(1);
	assert.equal(ana.last('state').game.level, 2);
	assert.equal(hand(ana).length, 2);
	assert.equal(hand(ben).length, 2);
});

test('game over saves once, retrying while the API is asleep, and marks the room finished', async () => {
	const ctx = await startedGame();
	ctx.api.saveResponses.push({ ok: false, status: 0, data: null }, { ok: false, status: 503, data: null });
	await loseQuickly(ctx);
	const final = ctx.conns[0].last('state');
	assert.equal(final.status, 'finished');
	assert.equal(final.game.outcome, 'lost');
	await ctx.clock.advance(10_000);
	assert.equal(ctx.api.count('saveResult'), 3);
	const body = ctx.api.calls.find((c) => c[0] === 'saveResult')[2];
	assert.equal(body.state.lives, 0);
	await ctx.clock.advance(60_000);
	assert.equal(ctx.api.count('saveResult'), 3);
});

test('a room in progress in the API but unknown here is saved as abandoned, and joiners hear why', async () => {
	const { rooms, api } = setup(['ana', 'ben'], 'in_progress');
	api.rooms[ROOM].players = api.rooms[ROOM].members;
	const ana = fakeConn('id-ana', 'ana');
	await rooms.join(ana, ROOM);
	await flush();
	assert.deepEqual(api.calls.find((c) => c[0] === 'saveResult')[2], { abandoned: true, reason: 'restart' });
	assert.ok(ana.errors().includes('interrupted'));
	assert.equal(ana.last('presence').status, 'finished');

	const ben = fakeConn('id-ben', 'ben');
	await rooms.join(ben, ROOM);
	assert.equal(api.count('saveResult'), 1);
	assert.ok(ben.errors().includes('interrupted'));
});

test('someone who is not a player cannot connect to a started game', async () => {
	const { rooms } = await startedGame(['ana', 'ben']);
	const late = fakeConn('id-zed', 'zed');
	await rooms.join(late, ROOM);
	assert.deepEqual(late.errors(), ['already_started']);
	assert.equal(late.closedWith.code, 4003);
});

test('play before joining a room is not_in_room', async () => {
	const { rooms } = setup();
	const conn = fakeConn('id-ana', 'ana');
	rooms.play(conn, 5);
	await rooms.start(conn);
	assert.deepEqual(conn.errors(), ['not_in_room', 'not_in_room']);
});

test('a room id in another case reaches the same room', async () => {
	const { rooms } = setup();
	const ana = fakeConn('id-ana', 'ana');
	await rooms.join(ana, ROOM);
	const ben = fakeConn('id-ben', 'ben');
	await rooms.join(ben, ROOM.toUpperCase());
	assert.equal(rooms.rooms.size, 1);
	assert.deepEqual(
		ana.last('presence').members.map((m) => [m.username, m.connected]),
		[
			['ana', true],
			['ben', true]
		]
	);
});

test('a stranger opening a game this server does not know saves nothing', async () => {
	const { rooms, api } = setup(['ana', 'ben'], 'in_progress');
	api.rooms[ROOM].players = api.rooms[ROOM].members;
	const eve = fakeConn('id-eve', 'eve');
	await rooms.join(eve, ROOM.toUpperCase());
	await flush();
	assert.equal(api.count('saveResult'), 0);
	assert.equal(eve.closedWith.code, 4003);

	// a real player arriving afterwards is still the one who finds out it was interrupted
	const ana = fakeConn('id-ana', 'ana');
	await rooms.join(ana, ROOM);
	await flush();
	assert.equal(api.count('saveResult'), 1);
	assert.ok(ana.errors().includes('interrupted'));
});

test('a second join while the first is still loading wins, and closing the socket leaves no ghost', async () => {
	const OTHER = '0123456789abcdef01234567';
	const clock = fakeClock();
	const api = fakeApi({
		[ROOM]: { status: 'waiting', members: members('ana', 'ben'), players: null },
		[OTHER]: { status: 'waiting', members: members('ana', 'cy'), players: null }
	});
	let release;
	const slow = new Promise((resolve) => (release = resolve));
	const fastGetRoom = api.getRoom;
	api.getRoom = async (id) => {
		if (id === OTHER) await slow;
		return fastGetRoom(id);
	};
	const rooms = createRoomManager({ api, random: createRng(1), timers: clock.timers, now: clock.now, log: silent });

	const ben = fakeConn('id-ben', 'ben');
	await rooms.join(ben, ROOM);
	const ana = fakeConn('id-ana', 'ana');
	const first = rooms.join(ana, OTHER); // waits on the API
	await rooms.join(ana, ROOM); // the newer request
	release();
	await first;

	assert.equal(ana.roomId, ROOM);
	assert.equal(rooms.rooms.get(OTHER)?.members.get('id-ana')?.conn ?? null, null);
	rooms.disconnect(ana);
	assert.equal(rooms.rooms.get(ROOM).members.get('id-ana').conn, null);
	assert.equal(ben.last('presence').members.find((m) => m.username === 'ana').connected, false);
});

test('a start the API recorded after timing out is picked up by the next start', async () => {
	const { rooms, api } = setup(['ana', 'ben', 'cy']);
	const [ana, ben] = await joinAll(rooms, ['ana', 'ben']);
	// the API records the start, but its answer never arrives (the call times out)
	const recordStart = api.startRoom;
	api.startRoom = async (id, playerIds) => {
		await recordStart(id, playerIds);
		return { ok: false, status: 0, data: null };
	};
	await rooms.start(ana);
	assert.deepEqual(ana.errors(), ['api_unavailable']);

	// pressing Start again: the API answers that the game already started
	api.startResponse = { ok: false, status: 409, data: { error: 'This game has already started' } };
	api.startRoom = recordStart;
	await rooms.start(ben);
	assert.deepEqual(ben.errors(), []);
	for (const conn of [ana, ben]) {
		const state = conn.last('state');
		assert.equal(state.status, 'in_progress');
		assert.equal(state.game.yourHand.length, 1);
	}
	assert.deepEqual(
		ana.last('presence').members.map((m) => m.username),
		['ana', 'ben']
	);
});

test('a start the API refuses while the room is still waiting stays cannot_start', async () => {
	const { rooms, api } = setup();
	const [ana] = await joinAll(rooms, ['ana', 'ben']);
	api.startResponse = { ok: false, status: 409, data: { error: 'Players must be different' } };
	await rooms.start(ana);
	assert.deepEqual(ana.errors(), ['cannot_start']);
	assert.equal(ana.last('error').message, 'Players must be different');
	assert.equal(ana.last('state').status, 'waiting');
});
