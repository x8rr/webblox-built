// webblox/relay.js against server/relay.ts, relay/main.go and, standing in for
// Roblox's game server, relay/internal/fakegame. Needs Go and openssl.
import type { Subprocess } from "bun";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash, randomBytes, X509Certificate } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createRelay, isGameServer } from "./relay";

const shim = await readFile(resolve(import.meta.dir, "..", "webblox", "relay.js"), "utf8");

// What relay.js installs as WebTransport, as far as the tests use it.
type Relayed = {
  ready: Promise<void>;
  closed: Promise<{ closeCode: number; reason: string }>;
  datagrams: { maxDatagramSize: number; readable: ReadableStream<Uint8Array>; writable: WritableStream<Uint8Array> };
  incomingUnidirectionalStreams: ReadableStream<ReadableStream<Uint8Array>>;
  createUnidirectionalStream(): Promise<WritableStream<Uint8Array>>;
  close(info?: { closeCode: number; reason: string }): void;
};
type Scope = {
  WebTransport: unknown;
  location: { origin: string; search: string; href: string };
};

let game: Subprocess<"ignore", "pipe", "inherit">;
let gamePort: number;
let web: Server;
let strict: Server;
let hash: Uint8Array;
let directory: string;
let program: string;

async function listen(relay: ReturnType<typeof createRelay>): Promise<Server> {
  const server = createServer();
  server.on("upgrade", relay);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return server;
}

async function build(output: string, directory: string) {
  const go = Bun.spawn(["go", "build", "-o", output, directory], { cwd: resolve(import.meta.dir, "..", "relay"), stderr: "inherit" });
  expect(await go.exited).toBe(0);
}

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "relay-test-"));
  program = join(directory, "relay");
  const fakegame = join(directory, "fakegame");
  await build(program, ".");
  await build(fakegame, "./internal/fakegame");
  const key = join(directory, "key.pem");
  const certificate = join(directory, "cert.pem");
  // What serverCertificateHashes accepts: ECDSA, valid for under 14 days.
  const openssl = Bun.spawn(
    ["openssl", "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-days", "10", "-nodes", "-subj", "/CN=localhost", "-keyout", key, "-out", certificate],
    { stderr: "ignore" },
  );
  expect(await openssl.exited).toBe(0);
  const cert = await readFile(certificate, "utf8");
  hash = createHash("sha256").update(new X509Certificate(cert).raw).digest();
  game = Bun.spawn([fakegame, certificate, key], { stdin: "ignore", stdout: "pipe", stderr: "inherit" });
  const { value } = await game.stdout.getReader().read();
  gamePort = Number(new TextDecoder().decode(value));
  web = await listen(createRelay(program, async (url) => url.hostname === "127.0.0.1"));
  strict = await listen(createRelay(program));
}, 120_000);

afterAll(async () => {
  web.close();
  strict.close();
  game.kill();
  await rm(directory, { recursive: true, force: true });
});

// The WebTransport relay.js installs, as an engine worker would see it.
function transport({ server = web, direct = false, native = undefined as unknown, pinned = hash } = {}): Relayed {
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const search = direct ? "" : "?direct=0";
  const scope: Scope = { WebTransport: native, location: { origin, search, href: `${origin}/blox/engine/WebClient.js${search}` } };
  new Function("self", shim)(scope);
  const Installed = scope.WebTransport as new (url: string, options: WebTransportOptions) => Relayed;
  return new Installed(`https://127.0.0.1:${gamePort}/wt`, { serverCertificateHashes: [{ algorithm: "sha-256", value: new Uint8Array(pinned) }] });
}

async function echoDatagram(wt: Relayed, text: string): Promise<string> {
  const writer = wt.datagrams.writable.getWriter();
  const reader = wt.datagrams.readable.getReader();
  await writer.write(new TextEncoder().encode(text));
  const { value } = await reader.read();
  writer.releaseLock();
  reader.releaseLock();
  return new TextDecoder().decode(value!);
}

describe("game traffic relay", () => {
  test("carries datagrams, and streams far larger than any buffer, without losing bytes", async () => {
    const wt = transport();
    await wt.ready;
    expect(wt.datagrams.maxDatagramSize).toBeGreaterThan(1000);
    expect(await echoDatagram(wt, "ping")).toBe("ping");

    // Past the 16 MB at which Bun's ws starts dropping messages.
    const sent = randomBytes(40 * 1024 * 1024);
    const send = (async () => {
      const writer = (await wt.createUnidirectionalStream()).getWriter();
      for (let at = 0; at < sent.length; at += 1_000_000) await writer.write(sent.subarray(at, at + 1_000_000));
      await writer.close();
    })();
    const { value: stream } = await wt.incomingUnidirectionalStreams.getReader().read();
    const received = createHash("sha256");
    let length = 0;
    for await (const chunk of stream!) {
      received.update(chunk);
      length += chunk.byteLength;
    }
    await send;
    expect(length).toBe(sent.length);
    expect(received.digest("hex")).toBe(createHash("sha256").update(sent).digest("hex"));
    wt.close();
  }, 60_000);

  test("passes the game server's close code and reason on", async () => {
    const wt = transport();
    await wt.ready;
    await wt.datagrams.writable.getWriter().write(new TextEncoder().encode("bye"));
    expect(await wt.closed).toEqual({ closeCode: 42, reason: "server done" });
  });

  test("falls back when the direct connection fails", async () => {
    class Blocked {
      ready = Promise.reject(new Error("Opening handshake failed."));
      closed = new Promise(() => {});
      close() {}
    }
    const wt = transport({ direct: true, native: Blocked });
    await wt.ready;
    expect(await echoDatagram(wt, "relayed")).toBe("relayed");
    wt.close();
  });

  test("leaves a working direct connection alone", async () => {
    let closedWith: unknown;
    class Open {
      ready = Promise.resolve();
      closed = new Promise(() => {});
      datagrams = { maxDatagramSize: 7 };
      close(info: unknown) {
        closedWith = info;
      }
    }
    // A relay attempt would be refused by this server and reject `ready`.
    const wt = transport({ server: strict, direct: true, native: Open });
    await wt.ready;
    expect(wt.datagrams.maxDatagramSize).toBe(7);
    wt.close({ closeCode: 3, reason: "leaving" });
    expect(closedWith).toEqual({ closeCode: 3, reason: "leaving" });
    expect(await wt.closed).toEqual({ closeCode: 3, reason: "leaving" });
  });

  test("says why it could not connect", async () => {
    const refused = transport({ server: strict });
    await expect(refused.ready).rejects.toThrow("not a Roblox game server");
    const impostor = transport({ pinned: new Uint8Array(32) });
    await expect(impostor.ready).rejects.toThrow("Relay:");
  });

  test("says when the relay has not been built", async () => {
    const server = await listen(createRelay(join(directory, "missing"), async () => true));
    await expect(transport({ server }).ready).rejects.toThrow("build:relay");
    server.close();
  });

  test("only reaches Roblox's game servers", async () => {
    for (const url of ["https://example.com/wt", "https://qdmux.roblox.com.example.com/wt", "http://a.qdmux.roblox.com/wt", "https://user@a.qdmux.roblox.com/wt", "https://127.0.0.1/wt"]) {
      expect(await isGameServer(new URL(url))).toBe(false);
    }
  });
});
