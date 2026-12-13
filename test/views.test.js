import { test } from 'node:test';
import assert from 'node:assert/strict';
import { presenceView, stateView } from '../lib/views.js';

const NOW = 1_800_000_000_000;

// members: [userId, username, connected, graceDeadline?]
function makeRoom({ status = 'in_progress', members, game = null, version = 2 }) {
	return {
		id: 'room-1',
		status,
		members: new Map(
			members.map(([userId, username, connected, graceDeadline = null]) => [
				userId,
				{ userId, username, conn: connected ? { id: `c-${userId}` } : null, graceDeadline, graceTimer: null }
			])
		),
		game,
		version
	};
}

function game(overrides = {}) {
	return {
		players: ['a', 'b', 'c'],
		removed: [],
		hands: { a: [17], b: [63, 88], c: [41] },
		pile: [9],
		discarded: [],
		lives: 3,
		level: 2,
		levels: 3,
		status: 'playing',
		lastPlay: { playerId: 'b', card: 9, mistake: false, discarded: [] },
		...overrides
	};
}

const everyone = [
	['a', 'ana', true],
	['b', 'ben', true],
	['c', 'cy', true]
];

test("stateView shows the viewer's own hand and only counts for others", () => {
	const view = stateView(makeRoom({ members: everyone, game: game() }), 'a', NOW);
	assert.deepEqual(view.game.yourHand, [17]);
	assert.deepEqual(view.game.players, [
		{ userId: 'a', username: 'ana', cardCount: 1, connected: true, removed: false },
		{ userId: 'b', username: 'ben', cardCount: 2, connected: true, removed: false },
		{ userId: 'c', username: 'cy', cardCount: 1, connected: true, removed: false }
	]);
	assert.equal(view.game.pileTop, 9);
	assert.equal(view.game.pileCount, 1);
	assert.deepEqual(view.game.lastPlay, { username: 'ben', card: 9, mistake: false, discarded: [] });
	assert.equal(view.version, 2);
	assert.equal(view.roomId, 'room-1');

	// none of the other players' cards appear anywhere in what is sent
	const text = JSON.stringify(view);
	for (const hidden of [63, 88, 41]) assert.doesNotMatch(text, new RegExp(`\\b${hidden}\\b`));
});

test('discarded cards after a mistake are shown with who held them', () => {
	const view = stateView(
		makeRoom({
			members: everyone,
			game: game({
				lastPlay: { playerId: 'a', card: 50, mistake: true, discarded: [{ playerId: 'c', card: 41 }] }
			})
		}),
		'b',
		NOW
	);
	assert.deepEqual(view.game.lastPlay, {
		username: 'ana',
		card: 50,
		mistake: true,
		discarded: [{ username: 'cy', card: 41 }]
	});
});

test('a removed or non-player viewer gets yourHand null', () => {
	const g = game({ players: ['a', 'b'], removed: ['c'], hands: { a: [17], b: [63] } });
	const room = makeRoom({ members: everyone, game: g });
	assert.equal(stateView(room, 'c', NOW).game.yourHand, null);
	assert.equal(stateView(room, 'zed', NOW).game.yourHand, null);
	const removed = stateView(room, 'a', NOW).game.players.find((p) => p.userId === 'c');
	assert.deepEqual(removed, { userId: 'c', username: 'cy', cardCount: 0, connected: true, removed: true });
});

test('paused lists disconnected players with secondsLeft rounded up', () => {
	const room = makeRoom({
		members: [
			['a', 'ana', true],
			['b', 'ben', false, NOW + 12_300],
			['c', 'cy', true]
		],
		game: game()
	});
	const view = stateView(room, 'a', NOW);
	assert.equal(view.game.paused, true);
	assert.deepEqual(view.game.waitingFor, [{ userId: 'b', username: 'ben', secondsLeft: 13 }]);
	assert.equal(view.game.players[1].connected, false);
});

test('a game everyone is connected to is not paused', () => {
	const view = stateView(makeRoom({ members: everyone, game: game() }), 'a', NOW);
	assert.equal(view.game.paused, false);
	assert.deepEqual(view.game.waitingFor, []);
});

test('a finished game is never paused and reports its outcome', () => {
	const room = makeRoom({
		status: 'finished',
		members: [
			['a', 'ana', true],
			['b', 'ben', false, NOW + 5000]
		],
		game: game({ players: ['a', 'b'], hands: { a: [], b: [] }, level: 3, status: 'won', lastPlay: null })
	});
	const view = stateView(room, 'a', NOW);
	assert.equal(view.status, 'finished');
	assert.equal(view.game.outcome, 'won');
	assert.equal(view.game.paused, false);
});

test('a waiting room has no game', () => {
	const view = stateView(makeRoom({ status: 'waiting', members: everyone }), 'a', NOW);
	assert.equal(view.game, null);
});

test('presenceView canStart needs two connected members in a waiting room', () => {
	const oneOnline = makeRoom({
		status: 'waiting',
		members: [
			['a', 'ana', true],
			['b', 'ben', false]
		]
	});
	assert.deepEqual(presenceView(oneOnline), {
		roomId: 'room-1',
		status: 'waiting',
		members: [
			{ userId: 'a', username: 'ana', connected: true },
			{ userId: 'b', username: 'ben', connected: false }
		],
		canStart: false,
		minPlayers: 2,
		maxPlayers: 4
	});
	assert.equal(presenceView(makeRoom({ status: 'waiting', members: everyone })).canStart, true);
	assert.equal(presenceView(makeRoom({ status: 'in_progress', members: everyone, game: game() })).canStart, false);
});
