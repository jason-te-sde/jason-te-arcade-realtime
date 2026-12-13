import { test } from 'node:test';
import assert from 'node:assert/strict';
import { encode, parseClientMessage } from '../lib/protocol.js';

const ROOM = '65a1b2c3d4e5f60718293a4b';

test('valid messages parse', () => {
	assert.deepEqual(parseClientMessage(JSON.stringify({ type: 'auth', payload: { ticket: 'abc.def' } })), {
		ok: true,
		message: { type: 'auth', payload: { ticket: 'abc.def' } }
	});
	assert.deepEqual(parseClientMessage(JSON.stringify({ type: 'join', payload: { roomId: ROOM } })), {
		ok: true,
		message: { type: 'join', payload: { roomId: ROOM } }
	});
	assert.deepEqual(parseClientMessage(JSON.stringify({ type: 'start' })), {
		ok: true,
		message: { type: 'start', payload: {} }
	});
	assert.deepEqual(parseClientMessage(JSON.stringify({ type: 'play', payload: { card: 37 } })), {
		ok: true,
		message: { type: 'play', payload: { card: 37 } }
	});
});

test('a room id in upper case is read in lower case, so it names the same room', () => {
	const parsed = parseClientMessage(JSON.stringify({ type: 'join', payload: { roomId: ROOM.toUpperCase() } }));
	assert.deepEqual(parsed.message.payload, { roomId: ROOM });
});

test('extra payload fields are dropped', () => {
	const parsed = parseClientMessage(JSON.stringify({ type: 'play', payload: { card: 5, won: true } }));
	assert.deepEqual(parsed.message.payload, { card: 5 });
});

test('bad JSON is bad_json', () => {
	assert.equal(parseClientMessage('{nope').code, 'bad_json');
});

test('anything that is not a known message is bad_message', () => {
	const bad = [
		'[]',
		'"play"',
		'null',
		JSON.stringify({ type: 'win' }),
		JSON.stringify({ type: 'auth', payload: {} }),
		JSON.stringify({ type: 'auth', payload: { ticket: 'x'.repeat(2049) } }),
		JSON.stringify({ type: 'join', payload: { roomId: 'abc' } }),
		JSON.stringify({ type: 'play' }),
		JSON.stringify({ type: 'play', payload: { card: 0 } }),
		JSON.stringify({ type: 'play', payload: { card: 101 } }),
		JSON.stringify({ type: 'play', payload: { card: 1.5 } }),
		JSON.stringify({ type: 'play', payload: { card: '5' } }),
		JSON.stringify({ type: 'start', payload: 'now' })
	];
	for (const text of bad) {
		const parsed = parseClientMessage(text);
		assert.equal(parsed.ok, false, `accepted ${text}`);
		assert.equal(parsed.code, 'bad_message', text);
		assert.equal(typeof parsed.message, 'string');
	}
});

test('encode makes a { type, payload } JSON string', () => {
	assert.deepEqual(JSON.parse(encode('error', { code: 'paused', message: 'Wait' })), {
		type: 'error',
		payload: { code: 'paused', message: 'Wait' }
	});
});
