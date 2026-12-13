import { createHmac, timingSafeEqual } from 'node:crypto';

// Tickets are made by the API (POST /api/tickets):
//   base64url(JSON { sub, name, exp, jti }) + "." + base64url(HMAC-SHA256(first part, TICKET_SECRET))
// They live 30 seconds and can be used once.

const MAX_TICKET_LENGTH = 2048;

/**
 * @param {unknown} ticket
 * @param {string} secret
 * @param {number} [now]
 * @returns {{ userId: string, username: string, jti: string, exp: number } | null}
 */
export function verifyTicket(ticket, secret, now = Date.now()) {
	if (typeof ticket !== 'string' || ticket.length > MAX_TICKET_LENGTH) return null;
	const parts = ticket.split('.');
	if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
	const [body, signature] = parts;

	const expected = createHmac('sha256', secret).update(body).digest();
	const given = Buffer.from(signature, 'base64url');
	if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;

	let payload;
	try {
		payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
	} catch {
		return null;
	}
	const { sub, name, exp, jti } = payload ?? {};
	if (typeof sub !== 'string' || typeof name !== 'string' || typeof jti !== 'string') return null;
	if (!Number.isFinite(exp) || exp < now) return null;
	return { userId: sub, username: name, jti, exp };
}

// Remembers every ticket id until the ticket expires, so a ticket works only once
export function createReplayGuard() {
	/** @type {Map<string, number>} jti -> exp */
	const seen = new Map();

	function prune(now) {
		for (const [jti, exp] of seen) if (exp < now) seen.delete(jti);
	}

	return {
		/** @returns {boolean} false if this ticket was used before */
		use(jti, exp, now = Date.now()) {
			prune(now);
			if (seen.has(jti)) return false;
			seen.set(jti, exp);
			return true;
		},
		size(now = Date.now()) {
			prune(now);
			return seen.size;
		}
	};
}
