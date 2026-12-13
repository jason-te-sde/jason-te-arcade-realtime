// Calls from the realtime service to the API's /internal routes. Every call
// carries the service secret. None of them throw: a network error or timeout
// comes back as status 0, so callers can tell "asleep" from "said no".

/**
 * @param {{ baseUrl: string, serviceSecret: string, fetch?: typeof globalThis.fetch, timeoutMs?: number }} options
 */
export function createApiClient({ baseUrl, serviceSecret, fetch = globalThis.fetch, timeoutMs = 10_000 }) {
	const base = baseUrl.replace(/\/+$/, '');

	async function request(method, path, body) {
		/** @type {Record<string, string>} */
		const headers = { 'x-service-secret': serviceSecret };
		if (body !== undefined) headers['content-type'] = 'application/json';
		let res;
		try {
			res = await fetch(base + path, {
				method,
				headers,
				body: body === undefined ? undefined : JSON.stringify(body),
				signal: AbortSignal.timeout(timeoutMs)
			});
		} catch {
			return { ok: false, status: 0, data: null };
		}
		let data = null;
		try {
			data = await res.json();
		} catch {
			// not JSON
		}
		return { ok: res.ok, status: res.status, data };
	}

	return {
		/** @param {string} id */
		getRoom: (id) => request('GET', `/internal/mind/${id}`),
		/** @param {string} id @param {string[]} playerIds */
		startRoom: (id, playerIds) => request('POST', `/internal/mind/${id}/start`, { playerIds }),
		/** @param {string} id @param {object} body */
		saveResult: (id, body) => request('PUT', `/internal/mind/${id}/result`, body)
	};
}

function isWorthRetrying(status) {
	return status === 0 || status === 429 || status >= 500;
}

/**
 * Keeps calling `attempt` until it succeeds. Waits 1 s, 2 s, 4 s ... (at most
 * 60 s) between tries, for up to 15 minutes, which covers the API waking up on
 * Render's free tier. Any other 4xx means the request itself is wrong, so it
 * is logged and not retried.
 * @param {() => Promise<{ ok: boolean, status: number, data: any }>} attempt
 * @returns {Promise<boolean>} whether it was saved
 */
export async function retryUntilSaved(
	attempt,
	{
		timers = globalThis,
		now = Date.now,
		log = console,
		label = 'request',
		firstDelayMs = 1000,
		maxDelayMs = 60_000,
		giveUpAfterMs = 900_000
	} = {}
) {
	const started = now();
	let delay = firstDelayMs;
	for (let tries = 1; ; tries++) {
		const res = await attempt();
		if (res.ok) {
			if (tries > 1) log.info(`${label}: saved after ${tries} tries`);
			return true;
		}
		if (!isWorthRetrying(res.status)) {
			log.error(`${label}: the API refused it with ${res.status}, not retrying`, res.data);
			return false;
		}
		if (now() - started + delay > giveUpAfterMs) {
			log.error(`${label}: giving up after ${tries} tries`);
			return false;
		}
		log.warn(`${label}: API not reachable (status ${res.status}), retrying in ${delay / 1000}s`);
		await new Promise((resolve) => timers.setTimeout(resolve, delay));
		delay = Math.min(delay * 2, maxDelayMs);
	}
}
