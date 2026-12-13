import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { WebSocketServer } from 'ws';
import { encode, parseClientMessage } from './lib/protocol.js';
import { createReplayGuard, verifyTicket } from './lib/tickets.js';

/**
 * The HTTP server (only GET /health) with the WebSocket server on it.
 *
 * A socket must send { type: 'auth', payload: { ticket } } first, within
 * authTimeoutMs, or it is closed with 4001. After that, join/start/play go to
 * the room manager. The server pings every socket every heartbeatMs and cuts
 * off any that didn't answer the previous ping, so a dropped connection is
 * noticed even when no close frame ever arrives.
 */
export function createRealtimeServer({
	ticketSecret,
	allowedOrigins,
	rooms,
	heartbeatMs = 10_000,
	authTimeoutMs = 10_000,
	replayGuard = createReplayGuard(),
	now = Date.now,
	log = console
}) {
	const origins = new Set(allowedOrigins);
	const wss = new WebSocketServer({ noServer: true, maxPayload: 4096 });

	const server = createServer(function (req, res) {
		const path = new URL(req.url ?? '/', 'http://localhost').pathname;
		if (req.method === 'GET' && path === '/health') {
			const origin = req.headers.origin;
			/** @type {Record<string, string>} */
			const headers = { 'content-type': 'text/plain', 'cache-control': 'no-store', vary: 'Origin' };
			if (origin && origins.has(origin)) headers['access-control-allow-origin'] = origin;
			res.writeHead(200, headers).end('ok');
			return;
		}
		res.writeHead(404, { 'content-type': 'text/plain' }).end('Not found');
	});

	server.on('upgrade', function (req, socket, head) {
		const path = new URL(req.url ?? '/', 'http://localhost').pathname;
		const origin = req.headers.origin;
		if (path !== '/' || !origin || !origins.has(origin)) {
			socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
			return;
		}
		wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
	});

	wss.on('connection', function (ws) {
		/** @type {import('./lib/rooms.js').Conn} */
		const conn = {
			id: randomUUID(),
			userId: null,
			username: null,
			roomId: null,
			closed: false,
			send(type, payload) {
				if (ws.readyState === ws.OPEN) ws.send(encode(type, payload));
			},
			// Render's proxy drops close frames sent by the service (data frames get
			// through), so the code and reason also go out first as a 'closing' message.
			close(code, reason) {
				conn.send('closing', { code, reason });
				ws.close(code, reason);
			}
		};

		ws.isAlive = true;
		ws.on('pong', () => {
			ws.isAlive = true;
		});

		const authTimer = setTimeout(() => {
			if (!conn.userId) conn.close(4001, 'Authenticate first');
		}, authTimeoutMs);

		ws.on('message', function (data, isBinary) {
			const parsed = isBinary
				? { ok: false, code: 'bad_message', message: 'Messages must be text' }
				: parseClientMessage(data.toString());

			if (!conn.userId) {
				if (!parsed.ok || parsed.message.type !== 'auth') return conn.close(4001, 'Authenticate first');
				const at = now();
				const ticket = verifyTicket(parsed.message.payload.ticket, ticketSecret, at);
				if (!ticket || !replayGuard.use(ticket.jti, ticket.exp, at)) return conn.close(4001, 'Invalid ticket');
				clearTimeout(authTimer);
				conn.userId = ticket.userId;
				conn.username = ticket.username;
				conn.send('welcome', { userId: conn.userId, username: conn.username });
				return;
			}

			if (!parsed.ok) return conn.send('error', { code: parsed.code, message: parsed.message });
			const { type, payload } = parsed.message;
			if (type === 'auth') return conn.send('error', { code: 'bad_message', message: 'Already authenticated' });
			if (type === 'join') return void rooms.join(conn, payload.roomId).catch((err) => log.error('join failed', err));
			if (type === 'start') return void rooms.start(conn).catch((err) => log.error('start failed', err));
			if (type === 'play') return rooms.play(conn, payload.card);
		});

		ws.on('close', function () {
			conn.closed = true;
			clearTimeout(authTimer);
			rooms.disconnect(conn);
		});

		ws.on('error', (err) => log.warn('socket error', err.message));
	});

	const heartbeat = setInterval(function () {
		for (const ws of wss.clients) {
			if (!ws.isAlive) {
				ws.terminate();
				continue;
			}
			ws.isAlive = false;
			ws.ping();
		}
	}, heartbeatMs);

	/** Stops the heartbeat, drops every socket and closes the server. */
	server.shutdown = function () {
		clearInterval(heartbeat);
		for (const ws of wss.clients) ws.terminate();
		return new Promise((resolve) => server.close(() => resolve()));
	};
	server.on('close', () => clearInterval(heartbeat));

	return server;
}
