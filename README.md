# webblox-built

Roblox's official browser client (binary type `WebClientApp`, an Emscripten
build) running on your own server, already built. Drop it into your site or
run it as-is.

Roblox's engine files are **not** in this repo. `bun run fetch:webblox` pulls
them straight from Roblox's CDN.

> Prefer having your agent build it from scratch? See
> [x8rr/webblox](https://github.com/x8rr/webblox).

## Quick start

Needs [Bun](https://bun.sh), Node 18+ (for the fetch script) and
[Go](https://go.dev) 1.24+ (for the game traffic relay).

```sh
bun install
bun run fetch:webblox   # ~280 MB into vendor/webblox/engine/
bun run build:relay     # into vendor/bin/
bun start               # http://127.0.0.1:8080/blox/
```

`PORT` and `HOST` change where it listens. The page must be served over HTTPS
(or from `localhost`) for service workers and `SharedArrayBuffer`.

To update an existing install:

```sh
git pull
bun install
bun run build:relay
bun start            # restart a running server, then reload the page
```

Open `/blox/` for a small launcher (search, or paste a game link), or go
straight to a game with `/blox/?placeId=<id>` (`&gameInstanceId=<job id>` for
one server of it). Joining needs a signed-in Roblox session; see
[Signing in](#signing-in).

## How it works

```mermaid
flowchart LR
  E[Engine<br/>WasmPlayer.js + workers] -- fetch/XHR to *.roblox.com --> SW[sw.js]
  SW -- postMessage --> H[host.js<br/>epoxy, cookie jar]
  H -- TLS inside the browser --> W[Wisp server /wisp/]
  W --> R[Roblox HTTPS APIs]
  E -- WebTransport, localhost only --> Q[*.qdmux.roblox.com<br/>game servers]
  E -. otherwise: WebSocket .-> Y[Relay /relay/]
  Y -- WebTransport --> Q
```

- `/blox/` is served **cross-origin isolated** (COOP `same-origin` + COEP
  `require-corp`): the engine runs on pthreads over a shared
  `WebAssembly.Memory`. It must be a top-level page in its own tab or window,
  never an iframe inside a page without COEP.
- Every HTTP request the engine makes to Roblox (from the page or its
  workers) is caught by `sw.js` and handed to the page. `host.js` sends it
  over Wisp with [epoxy](https://github.com/MercuryWorkshop/epoxy-transport),
  which terminates TLS in the browser, so the Wisp server never sees the
  session. Cookies live in a jar in `localStorage`.
- Game traffic is WebTransport (UDP) to `*.qdmux.roblox.com`, not Wisp.
  `relay.js` tries it straight from the browser and otherwise sends it over a
  WebSocket (HTTPS) to `/relay/`, which makes the connection from the server.
  See [The game traffic relay](#the-game-traffic-relay).
- Join quirks handled in `host.js`: `gamejoin` is called with
  `rbx-user-agent: Roblox/Darwin` and the `*.qdmux.roblox.com` name is derived
  from the join response when Roblox leaves `gameFqdn` out; other requests get
  a native client user agent; `?gameInstanceId=` turns `/v1/join-game` into
  `/v1/join-game-instance`.
- The engine's feature flags are pinned next to it
  (`engine/PinnedFlags.json`, written by the fetch script) so a later Roblox
  flag push cannot break an older engine.

## Files

| Path | Role |
|---|---|
| `webblox/index.html`, `host.css` | Host page. Every DOM id in it is looked up by `WasmPlayer.js`; keep them. |
| `webblox/host.js` | HTTP forwarding (sw → epoxy → Wisp), cookie jar, session, launcher, engine boot. |
| `webblox/quicklogin.js` | Quick Login: create a code, wait for approval, trade it for a session. |
| `webblox/sw.js` | Service worker scoped to `/blox/` that hands cross-origin requests to the page, and puts `relay.js` in front of the engine's script. |
| `webblox/relay.js` | WebTransport fallback: direct first, then over a WebSocket to the relay. |
| `server/relay.ts` | `createRelay(program)`: the relay's WebSocket side, limited to Roblox's game servers. |
| `relay/main.go` | Makes one player's WebTransport connection to the game server. |
| `relay/internal/fakegame/` | Stand-in game server for the relay tests. |
| `server/blox.ts` | `createBloxHandler(paths)`: serves `/blox/*` with the isolation headers, sends the gzip copy of `WebClient.wasm`, falls back to Roblox's CDN for engine files missing on disk. |
| `server.ts` | Standalone server: `/blox/`, a Wisp server at `/wisp/` limited to Roblox hosts on port 443, and the relay at `/relay/`. |
| `scripts/fetch-webblox.mjs` | Downloads the engine from `setup.rbxcdn.com` (resumable, size-checked). |
| `integrations/scramjet/` | Optional: a Scramjet 2 frame plugin that turns Play on roblox.com into `/blox/`. |

## Engine

```sh
bun run fetch:webblox                            # current production version
bun run fetch:webblox version-f807b21caba84809   # a specific upload
```

It resolves the version from
`clientsettings.roblox.com/v2/client-version/WebClientApp`, downloads
`WasmPlayer.js`, `WebClient.js`, `WebClient.wasm` (~100 MB),
`audio-processor-fast.js`, the file index (`WebClient.fsindex.txt`, or
`WebClient.metadata.json` on older builds) and the ~2900 content files it
lists, gzips `WebClient.wasm`, and pins the live flags. Files already on disk
with the right size are skipped, so an interrupted run resumes. A new version
replaces the old one.

The engine does not update itself, and Roblox's servers stop accepting old
ones. Rerun the fetch script after a Roblox release, in every deployment: each
has its own copy of the engine. No server restart is needed; reload the page.

## The game traffic relay

Without it a join ends in **error 279** in two cases:

- **The page is not on localhost.** Roblox's game servers accept a
  WebTransport connection only from their own pages or `localhost`, and a
  browser cannot change the `Origin` it sends. So every hosted or tunnelled
  deployment plays through the relay.
- **The network blocks UDP**, as schools and offices often do.

The page tries the direct connection for up to 3 seconds, then uses the relay
over HTTPS. Nothing needs configuring when `server.ts` serves the page and
`bun run build:relay` has been run. The server needs outbound UDP, and logs
each connection it relays (`[webblox] relay …`).

| URL parameter | Effect |
|---|---|
| `?relay=wss://your.backend/relay/` | Use a relay on another host. Remembered, like `?wisp=`. |
| `?direct=0` | Skip the direct connection, to test the relay (with `?placeId=`). |

The browser console says which way connected (`[relay] connected …`), or why
the relay could not. Everything goes over one TCP connection, so expect more
lag than a direct connection when the network drops packets.

The relay makes the game connection itself, so **it can read and change game
traffic**, unlike the Wisp server. Only open `?relay=` links to a server you
trust.

The connection is made by a small Go program, `relay/main.go`, because the
JavaScript WebTransport clients cannot set `Origin`. It uses
[`webtransport-go`](https://github.com/quic-go/webtransport-go) 0.9.0: later
releases need QUIC features the game servers do not have.

## Hosting it

Any HTTPS reverse proxy or tunnel in front of `bun start` works, as long as it
passes WebSockets through on `/wisp/` and `/relay/`. With a Cloudflare quick
tunnel:

```sh
bun start
cloudflared tunnel --url http://localhost:8080   # open the printed URL + /blox/
```

The session and settings are stored per address, so a new tunnel URL means
signing in again. Everyone who plays through your server shares its IP (for
Roblox's rate limits) and its upload bandwidth.

## Embedding in your own server

1. Copy `webblox/`, `server/blox.ts`, `server/relay.ts`, `relay/` and
   `scripts/fetch-webblox.mjs`. Add `@mercuryworkshop/epoxy-transport` (3.x)
   and `ws`, and build the relay with `go build -C relay`.
2. Mount the handler (Bun):

   ```ts
   import { BLOX_PREFIX, createBloxHandler } from "./server/blox";

   const handleBlox = createBloxHandler({
     host: "webblox",
     engine: "vendor/webblox/engine",
     epoxy: Bun.resolveSync("@mercuryworkshop/epoxy-transport", import.meta.dir),
   });

   // in your fetch handler
   if (pathname.startsWith(BLOX_PREFIX)) return handleBlox(req, pathname);
   ```

   Not on Bun? The handler is ~130 lines of Request/Response; swap `Bun.file`
   for your runtime's file API. Whatever serves it must keep the
   COOP/COEP/CORP headers.
3. Give the page a Wisp server. It uses `/wisp/` on its own host unless
   opened with `?wisp=wss://…`, which it then remembers. If you run your own,
   restrict it to Roblox like `server.ts` does, or it is an open proxy.
   Roblox rate-limits per IP, and the IP it sees is the Wisp server's.
4. Mount the relay on your `node:http` server's `upgrade` event, and have any
   reverse proxy pass WebSockets on that path through:

   ```ts
   import { createRelay, RELAY_PATH } from "./server/relay";

   const relay = createRelay("path/to/built/relay");
   server.on("upgrade", (req, socket, head) => {
     if (req.url?.startsWith(RELAY_PATH)) relay(req, socket, head);
   });
   ```

5. Open `/blox/?placeId=…` in a new tab or popup, never an iframe.

A page served from a static host (a CDN such as jsDelivr) has no `/wisp/` or
`/relay/` of its own: open it with both `?wisp=` and `?relay=` pointing at your
backend. That host still has to provide the engine files and the isolation
headers; this repo does not include a static build.

## Scramjet integration

`integrations/scramjet/plugin.ts` is a Scramjet 2 frame plugin. Inside the
proxy it catches every way roblox.com launches the desktop app
(`roblox-player:` / `roblox://` URIs set as a hidden iframe `src`, passed to
`window.open` or used as a link, and `/games/start?placeId=` by link,
`window.open` or navigation) and opens `/blox/` on that place instead. "Join"
on a friend looks up their presence to find the server.

```ts
import { bloxUrl, createBloxLaunchPlugin } from "./integrations/scramjet/plugin";

// next to your other Scramjet controller plugins
createBloxLaunchPlugin(plugins.ManagedPlugin, {
  url: (launch) => bloxUrl("/blox/", launch, "wss://your.host/wisp/"),
  // optional: open(url) => Window | null, notify(message) => void
});
```

When `/blox/` shares an origin with the Scramjet 2 controller, `host.js` reads
`.ROBLOSECURITY` from the controller's cookie jar (IndexedDB
`__scramjet_controller` → `state` → `cookies`), so signing in to roblox.com in
the proxy signs in the player too.

## Signing in

Joining needs a `.ROBLOSECURITY` session (without one Roblox answers 524 "Not
authorized"). Three ways:

- **Quick Login:** press Use Quick Login in the sign-in prompt, then scan the
  QR code, or enter the code under Settings → Quick Login in the Roblox app on
  a signed-in phone. The session stays in that browser's `localStorage`. Roblox
  expects both devices to be near each other, and it sees the Wisp server's
  location as this browser's.
- **Through a Scramjet 2 proxy on the same origin:** sign in to roblox.com
  there with "Email me a One Time Code" (password sign-in does not get
  through the proxy). If you get a CAPTCHA, use audio mode; for 2FA, pick
  "More options" → "Email". Then press Sign in on `/blox/`.
- **Paste the cookie:** the sign-in prompt accepts the `.ROBLOSECURITY` value.
  It stays in that browser's `localStorage` and is only sent to Roblox, over
  TLS that ends in the browser.

Using a modified client carries a small risk of an account warning from
Roblox. Proceed with caution.

## Troubleshooting

**Error 280, "Disconnected from game, please reconnect".** Roblox uses 280 for
an out-of-date client. Compare the engine you have with the live one, and run
`bun run fetch:webblox` if they differ:

```sh
cat vendor/webblox/engine/version.json
curl https://clientsettings.roblox.com/v2/client-version/WebClientApp
```

**Error 279.** No connection to the game server. The browser console's
`[relay]` lines and the server's `[webblox] relay` lines say what each attempt
did; see [The game traffic relay](#the-game-traffic-relay). If the server
printed nothing, the browser never reached `/relay/`: check that the server is
running and that your proxy passes WebSockets. Otherwise:

| The server says | Fix |
|---|---|
| `the relay is not built` | `bun run build:relay` (needs Go). |
| `no answer in 10s` | The server's own network blocks outbound UDP; host it elsewhere. |
| `received status 403` | The game server refused the join. Rejoin, and update the engine. |

**CORS or `Cross-Origin-Resource-Policy` errors, or a `405` on a preflight.**
The page never calls Roblox directly: `sw.js` must catch every request. In
DevTools, under Application → Service workers, leave **Bypass for network**
unchecked. Then reload normally (not with Shift).

**`[wasm-cors] engine sent non-allowlisted request header`.** A warning from
Roblox's own engine. The request still goes through the relay.

**`WebAssembly.Memory(): could not allocate memory`.** The engine needs one
large block of memory. Close other tabs running it, or restart the browser.

## Tests

```sh
bun test                # needs Go and openssl for the relay tests
bun run typecheck
```

## Credits

- Roblox's `WebClientApp` engine belongs to Roblox and is downloaded from
  their CDN, not distributed here.
- [epoxy-transport](https://github.com/MercuryWorkshop/epoxy-transport) and
  [wisp-js](https://github.com/MercuryWorkshop/wisp-js) by MercuryWorkshop.
