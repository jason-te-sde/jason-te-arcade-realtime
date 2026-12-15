import {
	MIND_MIN_PLAYERS,
	createMindGame,
	isGameOver,
	lowestCard,
	playCard,
	removePlayer,
	startNextLevel
} from '@jason-te-sde/arcade-core';
import { retryUntilSaved } from './api.js';
import { missingPlayers, presenceView, stateView } from './views.js';

/**
 * A connection, as the room manager sees it. The server wraps each WebSocket in one.
 * @typedef {object} Conn
 * @property {string} id
 * @property {string} userId
 * @property {string} username
 * @property {string | null} roomId
 * @property {boolean} closed
 * @property {(type: string, payload: object) => void} send
 * @property {(code: number, reason: string) => void} close
 */

const MESSAGES = {
	not_member: 'You are not in this room. Join it from the room page first.',
	already_started: 'This game has already started.',
	room_not_found: "That room doesn't exist.",
	not_in_room: 'Join a room first.',
	cannot_start: 'You need at least 2 connected players to start.',
	not_player: 'You are not playing in this game.',
	paused: 'The game is paused until everyone is back.',
	not_playing: 'There is no card to play right now.',
	not_your_lowest: 'That is no longer your lowest card.',
	interrupted: 'The game server restarted, so this game was stopped.',
	api_unavailable: "The game server can't reach the arcade right now. Trying again..."
};

// Close codes: 4000 replaced by a newer tab, 4003 not allowed in this room,
// 4004 no such room, 1013 try again later (API unreachable).

// Room timers never keep the process alive by themselves (the server does that)
const unrefTimers = {
	setTimeout: (fn, ms) => setTimeout(fn, ms).unref(),
	clearTimeout: (timer) => clearTimeout(timer)
};

/**
 * Owns every live room. Node runs one message at a time, and every handler
 * makes its changes without awaiting in between, so messages for a room are
 * applied one by one in the order they arrived.
 */
export function createRoomManager({
	api,
	random = Math.random,
	timers = unrefTimers,
	now = Date.now,
	graceMs = 30_000,
	levelPauseMs = 3_000,
	cleanupMs = 10 * 60_000,
	log = console,
	saveOptions = {}
}) {
	/** @type {Map<string, import('./views.js').Room & { starting: boolean, levelTimer: any, cleanupTimer: any, interrupted: boolean }>} */
	const rooms = new Map();

	function reject(conn, code, message = MESSAGES[code]) {
		conn.send('error', { code, message });
	}

	function newRoom(data) {
		const people = data.status === 'waiting' ? data.members : (data.players ?? data.members);
		return {
			id: data.id,
			status: data.status,
			members: new Map(
				people.map((p) => [
					p.userId,
					{ userId: p.userId, username: p.username, conn: null, graceDeadline: null, graceTimer: null }
				])
			),
			game: null,
			version: 0,
			starting: false,
			levelTimer: null,
			cleanupTimer: null,
			interrupted: false
		};
	}

	function broadcast(room) {
		room.version++;
		const presence = presenceView(room);
		const at = now();
		for (const member of room.members.values()) {
			if (!member.conn) continue;
			member.conn.send('presence', presence);
			member.conn.send('state', stateView(room, member.userId, at));
		}
	}

	function save(room, body, label) {
		retryUntilSaved(() => api.saveResult(room.id, body), {
			timers,
			now,
			log,
			label: `${label} ${room.id}`,
			...saveOptions
		}).catch((err) => log.error(`${label} ${room.id}:`, err));
	}

	function scheduleCleanup(room) {
		if (room.cleanupTimer) return;
		room.cleanupTimer = timers.setTimeout(() => {
			if (rooms.get(room.id) === room) rooms.delete(room.id);
		}, cleanupMs);
	}

	function clearTimers(room) {
		if (room.levelTimer) timers.clearTimeout(room.levelTimer);
		room.levelTimer = null;
		for (const member of room.members.values()) {
			if (member.graceTimer) timers.clearTimeout(member.graceTimer);
			member.graceTimer = null;
			member.graceDeadline = null;
		}
	}

	function finish(room) {
		room.status = 'finished';
		clearTimers(room);
		broadcast(room);
		save(room, { state: room.game }, 'save result');
		scheduleCleanup(room);
	}

	// After any change to the game: end it, or line up the next level, then tell everyone
	function afterChange(room) {
		if (isGameOver(room.game)) return finish(room);
		if (room.game.status === 'level-complete' && !room.levelTimer) {
			room.levelTimer = timers.setTimeout(() => {
				room.levelTimer = null;
				if (room.status !== 'in_progress' || room.game.status !== 'level-complete') return;
				room.game = startNextLevel(room.game, random);
				broadcast(room);
			}, levelPauseMs);
		}
		broadcast(room);
	}

	function startGrace(room, userId) {
		const member = room.members.get(userId);
		if (!member || member.graceTimer) return;
		member.graceDeadline = now() + graceMs;
		member.graceTimer = timers.setTimeout(() => {
			member.graceTimer = null;
			member.graceDeadline = null;
			if (member.conn || room.status !== 'in_progress' || !room.game.players.includes(userId)) return;
			log.info(`room ${room.id}: ${member.username} did not come back, removing them`);
			room.game = removePlayer(room.game, userId);
			afterChange(room);
		}, graceMs);
	}

	function stopGrace(member) {
		if (member.graceTimer) timers.clearTimeout(member.graceTimer);
		member.graceTimer = null;
		member.graceDeadline = null;
	}

	/** Adds someone the API lists who this server hasn't seen yet. */
	function addMember(room, person) {
		if (room.members.has(person.userId)) return;
		room.members.set(person.userId, {
			userId: person.userId,
			username: person.username,
			conn: null,
			graceDeadline: null,
			graceTimer: null
		});
	}

	/** Loads a room from the API, or refreshes the members of a waiting one. */
	async function loadRoom(conn, roomId) {
		const res = await api.getRoom(roomId);
		if (!res.ok) {
			if (res.status === 404) {
				reject(conn, 'room_not_found');
				conn.close(4004, 'Room not found');
			} else {
				reject(conn, 'api_unavailable');
				conn.close(1013, 'Try again later');
			}
			return null;
		}

		// the API's id is the room's one name (the caller may have typed it another way)
		let room = rooms.get(res.data.id);
		if (!room) {
			room = newRoom(res.data);
			if (res.data.status === 'in_progress') {
				// Not one of its players: refuse them (in join) and remember nothing, so a
				// stranger can't end someone else's game by opening its link.
				if (!room.members.has(conn.userId)) return room;
				// The API thinks a game is going on, but it isn't in this server's memory:
				// this service restarted mid-game. Record it as abandoned.
				room.status = 'finished';
				room.interrupted = true;
				save(room, { abandoned: true, reason: 'restart' }, 'save interrupted game');
				scheduleCleanup(room);
			} else if (res.data.status === 'finished') {
				scheduleCleanup(room);
			}
			rooms.set(room.id, room);
		} else if (room.status === 'waiting' && res.data.status === 'waiting') {
			for (const p of res.data.members) addMember(room, p);
		}
		return room;
	}

	function roomOf(conn) {
		return conn.roomId ? (rooms.get(conn.roomId) ?? null) : null;
	}

	/**
	 * @param {Conn} conn
	 * @param {string} roomId
	 */
	async function join(conn, roomId) {
		if (conn.roomId) disconnect(conn);
		// only the newest join of a connection counts, so a socket is never in two rooms
		const request = (conn.joinRequest = (conn.joinRequest ?? 0) + 1);

		let room = rooms.get(roomId);
		if (!room || (room.status === 'waiting' && !room.members.has(conn.userId))) {
			room = await loadRoom(conn, roomId);
			if (!room) return;
			// the socket went away, or asked for another room, while we waited for the API
			if (conn.closed || conn.joinRequest !== request) return;
			if (conn.roomId) disconnect(conn);
		}

		const member = room.members.get(conn.userId);
		if (!member) {
			reject(conn, room.status === 'waiting' ? 'not_member' : 'already_started');
			conn.close(4003, 'Not allowed in this room');
			return;
		}

		if (member.conn && member.conn !== conn) {
			const old = member.conn;
			old.roomId = null;
			old.close(4000, 'Opened in another tab');
		}
		member.conn = conn;
		conn.roomId = room.id;
		stopGrace(member);
		broadcast(room);
		if (room.interrupted) reject(conn, 'interrupted');
	}

	/** @param {Conn} conn */
	async function start(conn) {
		const room = roomOf(conn);
		if (!room) return reject(conn, 'not_in_room');
		if (room.status !== 'waiting') return reject(conn, 'cannot_start', MESSAGES.already_started);
		if (room.starting) return;
		const connected = [...room.members.values()].filter((m) => m.conn).map((m) => m.userId);
		if (connected.length < MIND_MIN_PLAYERS) return reject(conn, 'cannot_start');

		room.starting = true;
		let res = await api.startRoom(room.id, connected);
		if (res.status === 409) {
			// An earlier Start may have reached the API after this server stopped
			// waiting for it. Only this server starts games, so a room the API has
			// in progress while it is still waiting here is that start: take it up.
			const current = await api.getRoom(room.id);
			if (current.ok && current.data.status === 'in_progress') res = current;
		}
		room.starting = false;
		if (!res.ok) {
			if (res.status === 0 || res.status >= 500) return reject(conn, 'api_unavailable');
			return reject(conn, 'cannot_start', res.data?.error ?? MESSAGES.cannot_start);
		}
		if (room.status !== 'waiting') return;

		const playerIds = res.data.players.map((p) => p.userId);
		for (const p of res.data.players) addMember(room, p);
		room.status = 'in_progress';
		for (const [id, member] of room.members) {
			if (playerIds.includes(id)) continue;
			// a member who wasn't connected when the game started is out of the room
			if (member.conn) {
				reject(member.conn, 'already_started');
				member.conn.roomId = null;
				member.conn.close(4003, 'Not allowed in this room');
			}
			room.members.delete(id);
		}
		room.game = createMindGame(playerIds, random);
		for (const id of playerIds) {
			if (!room.members.get(id)?.conn) startGrace(room, id);
		}
		log.info(`room ${room.id}: started with ${playerIds.length} players`);
		broadcast(room);
	}

	/**
	 * @param {Conn} conn
	 * @param {number} card the card the player believes is their lowest
	 */
	function play(conn, card) {
		const room = roomOf(conn);
		if (!room) return reject(conn, 'not_in_room');
		if (room.status !== 'in_progress' || !room.game) return reject(conn, 'not_playing');
		if (!room.game.players.includes(conn.userId)) return reject(conn, 'not_player');
		if (missingPlayers(room).length > 0) return reject(conn, 'paused');
		if (room.game.status !== 'playing') return reject(conn, 'not_playing');
		if (lowestCard(room.game, conn.userId) !== card) {
			reject(conn, 'not_your_lowest');
			conn.send('state', stateView(room, conn.userId, now()));
			return;
		}
		room.game = playCard(room.game, conn.userId);
		afterChange(room);
	}

	/** @param {Conn} conn */
	function disconnect(conn) {
		const room = roomOf(conn);
		conn.roomId = null;
		if (!room) return;
		const member = room.members.get(conn.userId);
		if (!member || member.conn !== conn) return; // already replaced by a newer connection
		member.conn = null;

		if (room.status === 'waiting' && ![...room.members.values()].some((m) => m.conn)) {
			// nobody is looking at this room; it is reloaded from the API on the next join
			rooms.delete(room.id);
			return;
		}
		if (room.status === 'in_progress' && room.game.players.includes(conn.userId)) startGrace(room, conn.userId);
		broadcast(room);
	}

	return { join, start, play, disconnect, rooms };
}
