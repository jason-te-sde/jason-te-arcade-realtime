# jason-te-arcade-realtime

The WebSocket service for [Jason Te's arcade](https://jason-te-arcade.onrender.com). It owns the live state of every game of **The Mind** in progress: who is connected, every hand, the pile, lives and levels. Each player only ever receives their own hand.

It is one of four pieces:

| Piece | What it does |
| --- | --- |
| [`@jason-te-sde/arcade-core`](https://github.com/jason-te-sde/arcade-core) | Pure game rules (`dealLevel`, `playCard`, `isLevelComplete`, `isGameOver`, …), used here and by the API |
| [`arcade`](https://github.com/jason-te-sde/arcade) | SvelteKit frontend. The browser talks HTTP to it, and WebSocket to this service |
| [`jason-te-arcade-api`](https://github.com/jason-te-sde/jason-te-arcade-api) | Hono + MongoDB API: users, rooms, tickets, finished games |
| **jason-te-arcade-realtime** (this repo) | Live rooms over WebSockets (`ws`), no framework |

## Run it locally

Needs Node 22.17 or newer and the API running (see its README).

```bash
npm install
cp .env.example .env   # then fill in the same TICKET_SECRET and SERVICE_SECRET as the API
npm run dev            # http://localhost:3001, sockets at ws://localhost:3001/
npm test
```

| Variable | Meaning |
| --- | --- |
| `PORT` | Port to listen on (Render sets it) |
| `API_URL` | The API, e.g. `http://localhost:3000` |
| `TICKET_SECRET` | Checks socket tickets. Same value as the API's |
| `SERVICE_SECRET` | Sent as `x-service-secret` on every call to the API's `/internal` routes. Same value as the API's, different from `TICKET_SECRET` |
| `ALLOWED_ORIGINS` | Comma-separated sites allowed to open sockets, e.g. `https://jason-te-arcade.onrender.com` |

`GET /health` answers `ok`. The frontend calls it once when someone opens the site, to wake this service up on Render's free tier. Nothing calls it on a timer.

## How a connection works

1. The browser asks the SvelteKit server for a ticket (`POST /realtime/ticket`). SvelteKit gets it from the API (`POST /api/tickets`) using the session cookie.
   - A ticket is signed with HMAC-SHA256, lives 30 seconds, and works once.
2. The browser opens `wss://…/` and sends `auth` with the ticket as its **first** message.
   - Anything else first, a bad, expired or reused ticket, or no `auth` within 10 seconds closes the socket with code 4001.
3. It sends `join` with the room id. The service asks the API who is in the room (`GET /internal/mind/:id`), and only members get in.
4. A room's players click Start. The service tells the API (`POST /internal/mind/:id/start`), which locks the room (later visitors get 409), and deals level 1.
5. When the game ends, the final state is sent to the API (`PUT /internal/mind/:id/result`). The API checks it with `isGameOver` from the package before saving it.

## Messages

Every message, both ways, is JSON: `{ "type": "...", "payload": { ... } }`. Messages from the browser are checked against this table. Anything else gets an `error` and changes nothing, and only the fields listed are read. A client never sends lives, hands or results: the server works all of those out.

**Browser → service**

| type | payload | |
| --- | --- | --- |
| `auth` | `{ ticket }` | Must be the first message |
| `join` | `{ roomId }` | 24-character room id; you must be a member |
| `start` | `{}` | Any member, once at least 2 members are connected |
| `play` | `{ card }` | The card you believe is your lowest (1–100) |

**Service → browser**

| type | payload |
| --- | --- |
| `welcome` | `{ userId, username }` |
| `presence` | `{ roomId, status, members: [{ userId, username, connected }], canStart, minPlayers, maxPlayers }` |
| `state` | `{ roomId, version, status, game }`. `game` is `null` before the start, otherwise `{ level, levels, lives, status, outcome, pileTop, pileCount, lastPlay, yourHand, players: [{ userId, username, cardCount, connected, removed }], paused, waitingFor: [{ userId, username, secondsLeft }] }` |
| `error` | `{ code, message }` |
| `closing` | `{ code, reason }`: sent right before the service closes the socket with one of the close codes below |

Error codes: `bad_json`, `bad_message`, `not_member`, `already_started`, `room_not_found`, `not_in_room`, `cannot_start`, `not_player`, `paused`, `not_playing`, `not_your_lowest`, `interrupted`, `api_unavailable`.

Close codes:

| Code | Meaning |
| --- | --- |
| 4000 | Replaced by a newer tab |
| 4001 | Not authenticated |
| 4003 | Not allowed in this room |
| 4004 | No such room |
| 1013 | The API can't be reached; try again |

**Why `closing` exists.** On Render the proxy in front of the service passes data frames through but drops control frames that the service sends: close frames and pings never reach the browser, which only sees a 1006 about 20 seconds later. So every coded close is announced first in an ordinary `closing` message, and the browser acts on that code and closes the socket itself. (The proxy also answers the service's pings itself, so on Render the heartbeat checks the link to the proxy, not to the browser.)

**Hidden information.** `state` is built separately for each person, one field at a time. `yourHand` is your own hand, or `null` if you aren't playing. For everyone else you only get `cardCount`. Discarded cards are shown after a mistake, because in the real game they are turned face up too.

**Staying in step.** Every change bumps `version`, and every connected player gets the same sequence of states. The browser ignores a `state` whose `version` is not newer than the last one it applied.

## Rules this service enforces

- **Variant:** 2–4 players, 3 levels (level *n* deals *n* cards from 1 to 100 to everyone), lives equal to the number of players. No throwing stars, no reward lives. Only your lowest card can be played.
- **Two plays at the same moment.** Node handles one message at a time, and a play is applied without waiting on anything. Plays are therefore applied in exactly the order they reach the server.
  - A `play` names the card the player saw as their lowest. If that card was just discarded by someone else's mistake, the play is refused with `not_your_lowest` and the player gets the fresh state; it is never turned into a different card.
  - Whichever play arrives first is the one that lands first. That is what putting your card down first means in the real game.
- **Disconnects.**
  - Closing a tab sends a close frame, so the others see "disconnected" at once.
  - A connection that dies without one (Wi-Fi off, laptop closed) is caught by the heartbeat: a ping every 10 seconds, and a socket that missed the last one is cut off. Behind Render's proxy the pings only reach the proxy, which answers them itself, so there such a drop is noticed when the proxy closes its side.
  - While a player is missing, the game is **paused**: `play` is refused with `paused`, and everyone sees who is missing and a countdown.
  - Back within **30 seconds**: the game goes on, and they get their hand back.
  - Not back in time: they are removed, their cards are discarded (no life lost), and the game goes on.
  - With fewer than 2 players left, the game ends as `abandoned` and is saved. The game can never wait forever.
- **Saving results.** If the API is asleep or unreachable when a game ends, the service retries after 1 s, 2 s, 4 s … (at most 60 s apart) for up to 15 minutes, which covers a Render cold start. The API's result route is idempotent, so a retry can't record a game twice. A 4xx other than 429 is a bug, not an outage: it is logged and not retried.
- **Restarts.** Games in progress live in memory, so a restart (a deploy, or Render's free tier going to sleep) loses them.
  - When someone comes back to such a room, the service sees that the API still has it `in_progress`, saves it as `abandoned` (reason `restart`), and tells the players.
  - Finished games are in MongoDB and survive restarts.
- **Rooms** are kept apart by id. A connection is in at most one room, and a second tab for the same user in the same room replaces the first (code 4000).

## Code

| File | |
| --- | --- |
| `server.js` | Reads the environment and starts everything |
| `app.js` | HTTP server, origin check, ticket handshake, heartbeat |
| `lib/rooms.js` | Rooms: join, start, play, disconnect, grace timers, saving |
| `lib/views.js` | What each person may see |
| `lib/protocol.js` | Message validation |
| `lib/tickets.js` | Ticket check and the one-use guard |
| `lib/api.js` | Calls to the API, with the service secret and retries |
