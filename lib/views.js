import { MIND_MAX_PLAYERS, MIND_MIN_PLAYERS, isGameOver, mindOutcome } from '@jason-te-sde/arcade-core';

// What each person may see. Every field is copied one by one: the game state
// holds every hand, and only the viewer's own hand may leave the server.

/**
 * @typedef {object} Member
 * @property {string} userId
 * @property {string} username
 * @property {object | null} conn the open socket, or null while disconnected
 * @property {number | null} graceDeadline when a missing player will be removed
 * @property {any} graceTimer
 */
/**
 * @typedef {object} Room
 * @property {string} id
 * @property {'waiting' | 'in_progress' | 'finished'} status
 * @property {Map<string, Member>} members
 * @property {import('@jason-te-sde/arcade-core').MindState | null} game
 * @property {number} version goes up on every change
 */

/** @param {Room} room */
function nameOf(room, userId) {
	return room.members.get(userId)?.username ?? 'someone';
}

/** @param {Room} room */
function isConnected(room, userId) {
	return Boolean(room.members.get(userId)?.conn);
}

/**
 * Who is in the room and who is connected.
 * @param {Room} room
 */
export function presenceView(room) {
	const members = [...room.members.values()].map((m) => ({
		userId: m.userId,
		username: m.username,
		connected: Boolean(m.conn)
	}));
	const connected = members.filter((m) => m.connected).length;
	return {
		roomId: room.id,
		status: room.status,
		members,
		canStart: room.status === 'waiting' && connected >= MIND_MIN_PLAYERS,
		minPlayers: MIND_MIN_PLAYERS,
		maxPlayers: MIND_MAX_PLAYERS
	};
}

/**
 * Players still in the game who are disconnected (the game waits for them).
 * @param {Room} room
 */
export function missingPlayers(room) {
	if (!room.game || isGameOver(room.game)) return [];
	return room.game.players.filter((id) => !isConnected(room, id));
}

/**
 * The game as one viewer may see it.
 * @param {Room} room
 * @param {string} viewerId
 * @param {number} [now]
 */
export function stateView(room, viewerId, now = Date.now()) {
	const game = room.game;
	if (!game) return { roomId: room.id, version: room.version, status: room.status, game: null };

	const missing = missingPlayers(room);
	const last = game.lastPlay;
	return {
		roomId: room.id,
		version: room.version,
		status: room.status,
		game: {
			level: game.level,
			levels: game.levels,
			lives: game.lives,
			status: game.status,
			outcome: mindOutcome(game),
			pileTop: game.pile.length > 0 ? game.pile[game.pile.length - 1] : null,
			pileCount: game.pile.length,
			lastPlay: last
				? {
						username: nameOf(room, last.playerId),
						card: last.card,
						mistake: last.mistake,
						discarded: last.discarded.map((d) => ({ username: nameOf(room, d.playerId), card: d.card }))
					}
				: null,
			yourHand: game.players.includes(viewerId) ? [...game.hands[viewerId]] : null,
			players: [...game.players, ...game.removed].map((id) => ({
				userId: id,
				username: nameOf(room, id),
				cardCount: game.players.includes(id) ? game.hands[id].length : 0,
				connected: isConnected(room, id),
				removed: game.removed.includes(id)
			})),
			paused: missing.length > 0,
			waitingFor: missing.map((id) => {
				const deadline = room.members.get(id)?.graceDeadline;
				return {
					userId: id,
					username: nameOf(room, id),
					secondsLeft: deadline ? Math.max(0, Math.ceil((deadline - now) / 1000)) : null
				};
			})
		}
	};
}
