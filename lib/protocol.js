// Every message, both ways, is JSON: { type, payload }.
// Client messages are checked here before anything else looks at them;
// only the fields listed below ever get through.

const ROOM_ID = /^[0-9a-f]{24}$/i;

function isObject(value) {
	return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** @type {Record<string, (payload: any) => object | null>} */
const PAYLOADS = {
	auth(p) {
		return isObject(p) && typeof p.ticket === 'string' && p.ticket.length > 0 && p.ticket.length <= 2048
			? { ticket: p.ticket }
			: null;
	},
	join(p) {
		// lower case, as MongoDB writes ids, so one room can't be reached under two names
		return isObject(p) && typeof p.roomId === 'string' && ROOM_ID.test(p.roomId)
			? { roomId: p.roomId.toLowerCase() }
			: null;
	},
	start(p) {
		return p === undefined || isObject(p) ? {} : null;
	},
	play(p) {
		return isObject(p) && Number.isInteger(p.card) && p.card >= 1 && p.card <= 100 ? { card: p.card } : null;
	}
};

/**
 * @param {string} text
 * @returns {{ ok: true, message: { type: string, payload: object } } | { ok: false, code: 'bad_json' | 'bad_message', message: string }}
 */
export function parseClientMessage(text) {
	let data;
	try {
		data = JSON.parse(text);
	} catch {
		return { ok: false, code: 'bad_json', message: 'Messages must be JSON' };
	}
	if (!isObject(data) || typeof data.type !== 'string' || !Object.hasOwn(PAYLOADS, data.type)) {
		return { ok: false, code: 'bad_message', message: 'Unknown message type' };
	}
	const payload = PAYLOADS[data.type](data.payload);
	if (!payload) return { ok: false, code: 'bad_message', message: `Invalid payload for ${data.type}` };
	return { ok: true, message: { type: data.type, payload } };
}

/**
 * @param {string} type
 * @param {object} payload
 */
export function encode(type, payload) {
	return JSON.stringify({ type, payload });
}
