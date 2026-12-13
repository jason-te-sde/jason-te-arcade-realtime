import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createReplayGuard, verifyTicket } from '../lib/tickets.js';

const SECRET = 'k'.repeat(32);

// Signed exactly the way the API signs tickets (jason-te-arcade-api/lib/tickets.js)
function sign(payload, secret = SECRET) {
	const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
	return `${body}.${createHmac('sha256', secret).update(body).digest('base64url')}`;
}

const NOW = 1_800_000_000_000;
const good = { sub: '65a1b2c3d4e5f60718293a4b', name: 'ana', exp: NOW + 30_000, jti: 'j-1' };

test('a ticket signed like the API signs it verifies', () => {
	assert.deepEqual(verifyTicket(sign(good), SECRET, NOW), {
		userId: good.sub,
		username: 'ana',
		jti: 'j-1',
		exp: NOW + 30_000
	});
});

test('a tampered payload does not verify', () => {
	const [, signature] = sign(good).split('.');
	const forged = Buffer.from(JSON.stringify({ ...good, sub: 'someone-else' })).toString('base64url');
	assert.equal(verifyTicket(`${forged}.${signature}`, SECRET, NOW), null);
});

test('a ticket signed with another secret does not verify', () => {
	assert.equal(verifyTicket(sign(good, 'x'.repeat(32)), SECRET, NOW), null);
});

test('an expired ticket does not verify', () => {
	assert.equal(verifyTicket(sign(good), SECRET, NOW + 30_001), null);
});

test('malformed tickets do not verify', () => {
	for (const bad of ['', 'abc', 'a.b.c', '.', 42, null, sign({ ...good, sub: 5 }), sign({ ...good, jti: undefined })]) {
		assert.equal(verifyTicket(bad, SECRET, NOW), null, `accepted ${bad}`);
	}
});

test('the replay guard rejects a reused jti and forgets it after it expires', () => {
	const guard = createReplayGuard();
	assert.equal(guard.use('j-1', NOW + 30_000, NOW), true);
	assert.equal(guard.use('j-1', NOW + 30_000, NOW + 1), false);
	assert.equal(guard.use('j-2', NOW + 30_000, NOW + 2), true);
	// after expiry the ticket itself is rejected anyway, so the guard can drop it
	assert.equal(guard.size(NOW + 30_001), 0);
});
