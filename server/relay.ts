// /relay/: the browser cannot reach Roblox's game servers itself from a hosted
// page (they refuse its Origin), or at all where UDP is blocked. The page sends
// the game traffic here over a WebSocket (webblox/relay.js), and relay/main.go,
// one process per player, makes the WebTransport connection. Only Roblox's game
// servers can be reached.
//
// Frames are binary: one type byte, then
//   READY u32 maxDatagramSize          DATAGRAM bytes
//   OPEN u32 id                        DATA u32 id, bytes
//   FIN u32 id                         RESET u32 id (the sender aborted)
//   STOP u32 id (the reader gave up)   CLOSE u32 code, UTF-8 reason
//   ACK u32 bytes
// Stream ids belong to whoever sent OPEN. Both directions are flow controlled
// with ACK, between the browser and relay/main.go: Bun's ws server drops
// messages once enough are queued, and proxies in between buffer without limit.
//
// The one text message is the client's first: { url, hashes: [base64] }. This
// file checks the address and passes messages through.
import { spawn, type ChildProcessByStdio } from "node:child_process";
import { lookup } from "node:dns/promises";
import type { IncomingMessage } from "node:http";
import { BlockList } from "node:net";
import type { Duplex, Readable, Writable } from "node:stream";
import { WebSocketServer, type WebSocket } from "ws";

export const RELAY_PATH = "/relay/";

/** From relay/main.go only: why there is no connection, in UTF-8. */
const FAILED = 9;
const MAX_MESSAGE = 65_536 + 5;

const PRIVATE = new BlockList();
for (const [net, prefix] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.168.0.0", 16], ["224.0.0.0", 3]] as const) {
  PRIVATE.addSubnet(net, prefix, "ipv4");
}
// Everything outside global unicast, which includes ::1 and IPv4-mapped forms.
for (const [net, prefix] of [["::", 3], ["fc00::", 7], ["fe80::", 10], ["ff00::", 8]] as const) PRIVATE.addSubnet(net, prefix, "ipv6");

/**
 * A Roblox game server's WebTransport address. The name encodes the IP it
 * resolves to, so a made-up one must not reach into this host's network.
 */
export async function isGameServer(url: URL): Promise<boolean> {
  if (url.protocol !== "https:" || url.username || url.password || !/^[a-z0-9.-]+\.qdmux\.roblox\.com$/.test(url.hostname)) return false;
  const addresses = await lookup(url.hostname, { all: true }).catch(() => []);
  return addresses.length > 0 && addresses.every(({ address, family }) => !PRIVATE.check(address, family === 6 ? "ipv6" : "ipv4"));
}

function carry(ws: WebSocket, program: string, allow: (url: URL) => Promise<boolean>): void {
  let child: ChildProcessByStdio<Writable, Readable, null> | null = null;
  let started = false;

  const fail = (reason: string) => {
    // A close reason is limited to 123 bytes.
    ws.close(4000, Buffer.from(reason).subarray(0, 123).toString().replace(/\uFFFD+$/, ""));
  };
  const write = (message: Buffer) => {
    const length = Buffer.allocUnsafe(4);
    length.writeUInt32BE(message.length);
    child!.stdin.write(length);
    child!.stdin.write(message);
  };

  async function connect(first: Buffer) {
    let url: URL;
    try {
      url = new URL(JSON.parse(first.toString()).url);
    } catch {
      return fail("bad request");
    }
    if (!(await allow(url))) return fail("that address is not a Roblox game server");
    if (ws.readyState !== ws.OPEN) return;
    child = spawn(program, [], { stdio: ["pipe", "pipe", "inherit"] });
    child.on("error", (error) => {
      console.warn(`[webblox] relay: cannot run ${program}: ${error.message}`);
      fail("the relay is not built on this server (bun run build:relay)");
    });
    // After its output has been read; a no-op if a close was already sent.
    child.on("close", () => ws.close(1000));
    child.stdin.on("error", () => {});
    let pending: Buffer = Buffer.alloc(0);
    child.stdout.on("data", (output: Buffer) => {
      pending = pending.length ? Buffer.concat([pending, output]) : output;
      while (pending.length >= 4) {
        const end = 4 + pending.readUInt32BE(0);
        if (pending.length < end) break;
        const frame = pending.subarray(4, end);
        pending = pending.subarray(end);
        if (frame[0] === FAILED) fail(frame.toString("utf8", 1));
        else if (ws.readyState === ws.OPEN) ws.send(frame);
      }
    });
    write(first);
  }

  ws.on("message", (data: Buffer, isBinary: boolean) => {
    // Checked here: Bun's ws ignores maxPayload.
    if (data.length > MAX_MESSAGE) return fail("message too large");
    if (isBinary) return child ? write(data) : fail("not connected");
    if (started) return fail("bad request");
    started = true;
    void connect(data);
  });
  ws.on("error", () => {});
  // The end of its input tells relay/main.go to close the game connection.
  ws.on("close", () => child?.stdin.end());
}

/**
 * Handles the `upgrade` requests for RELAY_PATH. `program` is the built
 * relay/main.go.
 */
export function createRelay(program: string, allow: (url: URL) => Promise<boolean> = isGameServer) {
  const server = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE });
  return (req: IncomingMessage, socket: Duplex, head: Buffer): void => {
    server.handleUpgrade(req, socket, head, (ws) => carry(ws, program, allow));
  };
}
