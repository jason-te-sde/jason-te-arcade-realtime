import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApiClient, retryUntilSaved } from '../lib/api.js';

const silent = { info() {}, warn() {}, error() {} };

// A clock whose setTimeout runs the callback right away and moves time forward
function instantTimers() {
	let now = 0;
	const delays = [];
	return {
		delays,
		now: () => now,
		timers: {
			setTimeout(fn, ms) {
				delays.push(ms);
				now += ms;
				queueMicrotask(fn);
				return {};
			},
			clearTimeout() {}
		}
	};
}

function answers(...statuses) {
	let calls = 0;
	const attempt = async () => {
		const status = statuses[Math.min(calls, statuses.length - 1)];
		calls++;
		return { ok: status >= 200 && status < 300, status, data: null };
	};
	return { attempt, calls: () => calls };
}

test('retryUntilSaved returns true at the first success', async () => {
	const clock = instantTimers();
	const { attempt, calls } = answers(0, 503, 200);
	assert.equal(await retryUntilSaved(attempt, { ...clock, log: silent }), true);
	assert.equal(calls(), 3);
	assert.deepEqual(clock.delays, [1000, 2000]);
});

test('retryUntilSaved stops at a 4xx other than 429 without retrying', async () => {
	const clock = instantTimers();
	const { attempt, calls } = answers(422);
	assert.equal(await retryUntilSaved(attempt, { ...clock, log: silent }), false);
	assert.equal(calls(), 1);
});

test('retryUntilSaved retries 429', async () => {
	const clock = instantTimers();
	const { attempt, calls } = answers(429, 200);
	assert.equal(await retryUntilSaved(attempt, { ...clock, log: silent }), true);
	assert.equal(calls(), 2);
});

test('retryUntilSaved doubles the delay up to the cap and gives up after the time limit', async () => {
	const clock = instantTimers();
	const { attempt, calls } = answers(503);
	const saved = await retryUntilSaved(attempt, { ...clock, log: silent, giveUpAfterMs: 300_000 });
	assert.equal(saved, false);
	assert.deepEqual(clock.delays, [1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000, 60000]);
	assert.equal(calls(), 10);
});

test('the API client sends the service secret and JSON, and reports status', async () => {
	const requests = [];
	const fetch = async (url, init) => {
		requests.push({ url, init });
		return new Response(JSON.stringify({ recorded: true }), { status: 200 });
	};
	const client = createApiClient({ baseUrl: 'http://api.test/', serviceSecret: 'sss', fetch });
	const res = await client.saveResult('abc', { abandoned: true, reason: 'restart' });
	assert.deepEqual(res, { ok: true, status: 200, data: { recorded: true } });
	assert.equal(requests[0].url, 'http://api.test/internal/mind/abc/result');
	assert.equal(requests[0].init.method, 'PUT');
	assert.equal(requests[0].init.headers['x-service-secret'], 'sss');
	assert.deepEqual(JSON.parse(requests[0].init.body), { abandoned: true, reason: 'restart' });

	await client.getRoom('abc');
	assert.equal(requests[1].url, 'http://api.test/internal/mind/abc');
	assert.equal(requests[1].init.method, 'GET');
	await client.startRoom('abc', ['u1', 'u2']);
	assert.deepEqual(JSON.parse(requests[2].init.body), { playerIds: ['u1', 'u2'] });
});

test('the API client turns a network error into status 0', async () => {
	const client = createApiClient({
		baseUrl: 'http://api.test',
		serviceSecret: 'sss',
		fetch: async () => {
			throw new TypeError('fetch failed');
		}
	});
	assert.deepEqual(await client.getRoom('abc'), { ok: false, status: 0, data: null });
});
