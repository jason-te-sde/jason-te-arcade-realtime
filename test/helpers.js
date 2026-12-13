// Test doubles for the room manager: a clock you move by hand, connections
// that record what they were sent, and an API that answers from memory.

export async function flush() {
	for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
}

export function fakeClock(start = 1_800_000_000_000) {
	let current = start;
	let seq = 0;
	const queue = [];
	return {
		now: () => current,
		timers: {
			setTimeout(fn, ms) {
				const timer = { at: current + ms, fn, id: ++seq };
				queue.push(timer);
				return timer;
			},
			clearTimeout(timer) {
				const i = queue.indexOf(timer);
				if (i >= 0) queue.splice(i, 1);
			}
		},
		// runs every timer due in the next `ms`, in order, letting promises settle in between
		async advance(ms) {
			const end = current + ms;
			await flush();
			for (;;) {
				queue.sort((a, b) => a.at - b.at || a.id - b.id);
				const next = queue[0];
				if (!next || next.at > end) break;
				queue.shift();
				current = next.at;
				next.fn();
				await flush();
			}
			current = end;
			await flush();
		},
		pending: () => queue.length
	};
}

let connCount = 0;

export function fakeConn(userId, username = userId) {
	return {
		id: `conn-${++connCount}`,
		userId,
		username,
		roomId: null,
		closed: false,
		closedWith: null,
		sent: [],
		send(type, payload) {
			this.sent.push({ type, payload: structuredClone(payload) });
		},
		close(code, reason) {
			this.closed = true;
			this.closedWith = { code, reason };
		},
		last(type) {
			return this.sent.findLast((m) => m.type === type)?.payload;
		},
		all(type) {
			return this.sent.filter((m) => m.type === type).map((m) => m.payload);
		},
		errors() {
			return this.all('error').map((e) => e.code);
		}
	};
}

// rooms: { [roomId]: { status, members: [{ userId, username }], players } }
export function fakeApi(rooms) {
	const api = {
		calls: [],
		rooms,
		saveResponses: [],
		startResponse: null,
		async getRoom(id) {
			api.calls.push(['getRoom', id]);
			const key = id.toLowerCase(); // like ObjectId in the real API
			const room = rooms[key];
			if (!room) return { ok: false, status: 404, data: { error: 'Room not found' } };
			return { ok: true, status: 200, data: { id: key, ...structuredClone(room) } };
		},
		async startRoom(id, playerIds) {
			api.calls.push(['startRoom', id, [...playerIds]]);
			if (api.startResponse) return api.startResponse;
			const room = rooms[id];
			room.status = 'in_progress';
			room.players = room.members.filter((m) => playerIds.includes(m.userId));
			room.members = room.players;
			return { ok: true, status: 200, data: { id, ...structuredClone(room) } };
		},
		async saveResult(id, body) {
			api.calls.push(['saveResult', id, structuredClone(body)]);
			return api.saveResponses.shift() ?? { ok: true, status: 200, data: { recorded: true } };
		},
		count(name) {
			return api.calls.filter((c) => c[0] === name).length;
		}
	};
	return api;
}

export const ROOM = '65a1b2c3d4e5f60718293a4b';

export function members(...names) {
	return names.map((name) => ({ userId: `id-${name}`, username: name }));
}
