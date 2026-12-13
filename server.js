import { createRealtimeServer } from './app.js';
import { createApiClient } from './lib/api.js';
import { createRoomManager } from './lib/rooms.js';

const required = ['API_URL', 'TICKET_SECRET', 'SERVICE_SECRET', 'ALLOWED_ORIGINS'];
const missing = required.filter((name) => !process.env[name]);
if (missing.length > 0) {
	console.error(`Missing environment variables: ${missing.join(', ')} (see .env.example)`);
	process.exit(1);
}

const port = Number(process.env.PORT) || 3001;
const allowedOrigins = process.env.ALLOWED_ORIGINS.split(',')
	.map((origin) => origin.trim().replace(/\/+$/, ''))
	.filter(Boolean);

const api = createApiClient({ baseUrl: process.env.API_URL, serviceSecret: process.env.SERVICE_SECRET });
const rooms = createRoomManager({ api });
const server = createRealtimeServer({ ticketSecret: process.env.TICKET_SECRET, allowedOrigins, rooms });

server.listen(port, function () {
	console.log(`Arcade realtime service listening on port ${port} (origins: ${allowedOrigins.join(', ')})`);
});

for (const signal of ['SIGTERM', 'SIGINT']) {
	process.on(signal, function () {
		console.log(`${signal}: closing sockets`);
		server.shutdown().then(() => process.exit(0));
	});
}
