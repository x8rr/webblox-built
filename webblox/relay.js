// Stands in for WebTransport, which the engine reaches its game server with.
// It tries the direct connection, and where that fails sends the same traffic
// over a WebSocket to a relay (server/relay.ts), which makes the connection
// from there. It fails for any page not on localhost, since the game servers
// refuse its Origin, and on networks that block UDP; both end in error 279.
//
// sw.js puts this file in front of engine/WebClient.js, so the page and the
// engine's workers both get it. It is a classic script, not a module. The
// frame format is described in server/relay.ts.
(() => {
  const Native = self.WebTransport;
  const SAME_HOST = `${self.location.origin.replace(/^http/, "ws")}/relay/`;
  // The page gets { url, direct } from host.js. Workers have no localStorage,
  // so the page hands it on to the engine's through their script's address.
  let config;
  if (typeof document !== "undefined") {
    config = self.__bloxRelay ?? { url: SAME_HOST, direct: true };
    const Plain = self.Worker;
    self.Worker = class extends Plain {
      constructor(script, options) {
        if (options?.name === "em-pthread") {
          script = new URL(script, self.location.href);
          script.searchParams.set("relay", config.url);
          if (!config.direct) script.searchParams.set("direct", "0");
        }
        super(script, options);
      }
    };
  } else {
    const params = new URLSearchParams(self.location.search);
    config = { url: params.get("relay") ?? SAME_HOST, direct: params.get("direct") !== "0" };
  }
  const READY = 0, DATAGRAM = 1, OPEN = 2, DATA = 3, FIN = 4, RESET = 5, STOP = 6, CLOSE = 7, ACK = 8;
  // The engine gives up on a join after 10 s, so the direct attempt must leave
  // the relay time to connect.
  const DIRECT_MS = 3000, RELAY_MS = 12000;
  const CHUNK = 65536, WINDOW = 1024 * 1024, ACK_EVERY = 128 * 1024;
  // Once only the relay has worked, later joins (teleports) go straight to it.
  let blocked = false;

  const wrong = (message, source = "session", streamErrorCode = null) =>
    Object.assign(new Error(message), { name: "WebTransportError", source, streamErrorCode });
  const timeout = (ms) => {
    const { promise, reject } = Promise.withResolvers();
    const timer = setTimeout(() => reject(wrong("Opening handshake timed out.")), ms);
    return { promise, clear: () => clearTimeout(timer) };
  };
  const base64 = (value) => {
    const bytes = ArrayBuffer.isView(value) ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength) : new Uint8Array(value);
    return btoa(String.fromCharCode(...bytes));
  };

  // The parts of a WebTransport the engine uses, carried over one WebSocket.
  function relay(url, options) {
    const ws = new WebSocket(config.url);
    ws.binaryType = "arraybuffer";
    // The server's send streams being read, and ours being written, by id.
    const readers = new Map();
    const writers = new Map();
    let up = false, over = false, nextId = 1, unacked = 0, unreported = 0, waiting = [];
    let datagrams, streams;
    const { promise: ready, resolve: opened, reject: failed } = Promise.withResolvers();
    const { promise: closed, resolve: ended, reject: broke } = Promise.withResolvers();
    ready.catch(() => {});
    closed.catch(() => {});

    const wake = () => {
      for (const resume of waiting.splice(0)) resume();
    };
    const send = (type, id, body) => {
      if (ws.readyState !== WebSocket.OPEN) return;
      const at = id === null ? 1 : 5;
      const frame = new Uint8Array(at + (body ? body.byteLength : 0));
      frame[0] = type;
      if (id !== null) new DataView(frame.buffer).setUint32(1, id);
      if (body) frame.set(body, at);
      ws.send(frame);
    };
    // Without `error` the connection closed normally, as `info` says.
    const stop = (info, error) => {
      if (over) return;
      over = true;
      const cause = error ?? wrong("The connection closed.");
      if (!up) failed(cause);
      for (const stream of readers.values()) stream.error(cause);
      for (const stream of writers.values()) stream.error(cause);
      for (const stream of [datagrams, streams]) {
        if (error) stream.error(cause);
        else stream.close();
      }
      if (error) broke(cause);
      else ended(info);
      wake();
      ws.close(1000);
    };

    const transport = {
      ready,
      closed,
      datagrams: {
        maxDatagramSize: 0,
        readable: new ReadableStream({ start(controller) { datagrams = controller; } }),
        writable: new WritableStream({
          // Late ones are worthless, so a backed-up socket drops them, as UDP would.
          write(chunk) {
            if (ws.bufferedAmount < 262144) send(DATAGRAM, null, chunk);
          },
        }),
      },
      incomingUnidirectionalStreams: new ReadableStream({ start(controller) { streams = controller; } }),
      async createUnidirectionalStream() {
        if (over || !up) throw wrong("The connection is not open.");
        const id = nextId++;
        send(OPEN, id);
        return new WritableStream({
          start(controller) {
            writers.set(id, controller);
          },
          async write(chunk) {
            for (let at = 0; at < chunk.byteLength; at += CHUNK) {
              while (!over && unacked > WINDOW) {
                const { promise, resolve } = Promise.withResolvers();
                waiting.push(resolve);
                await promise;
              }
              if (over) throw wrong("The connection closed.");
              const part = chunk.subarray(at, at + CHUNK);
              unacked += part.byteLength;
              send(DATA, id, part);
            }
          },
          close() {
            writers.delete(id);
            send(FIN, id);
          },
          abort() {
            writers.delete(id);
            send(RESET, id);
          },
        });
      },
      close({ closeCode = 0, reason = "" } = {}) {
        if (over) return;
        send(CLOSE, closeCode >>> 0, new TextEncoder().encode(reason));
        stop({ closeCode, reason }, up ? undefined : wrong("Closed before it opened."));
      },
    };

    ws.onopen = () => {
      const hashes = (options.serverCertificateHashes ?? []).map((hash) => base64(hash.value));
      ws.send(JSON.stringify({ url, hashes }));
    };
    ws.onclose = (event) => {
      if (over) return;
      // The reason is the server's account of what went wrong.
      stop(null, wrong(event.reason ? `Relay: ${event.reason}` : "The relay connection was lost."));
    };
    ws.onmessage = ({ data }) => {
      if (over) return;
      const frame = new Uint8Array(data);
      const type = frame[0];
      const id = frame.length >= 5 ? new DataView(data).getUint32(1) : 0;
      if (type === ACK) {
        unacked -= id;
        return wake();
      }
      unreported += frame.byteLength;
      if (unreported >= ACK_EVERY) {
        send(ACK, unreported);
        unreported = 0;
      }
      if (type === DATAGRAM) {
        // Nobody reading: keep a few hundred, then drop.
        if (datagrams.desiredSize > -512) datagrams.enqueue(frame.subarray(1));
      } else if (type === READY) {
        up = true;
        transport.datagrams.maxDatagramSize = id;
        opened();
      } else if (type === CLOSE) {
        stop({ closeCode: id, reason: new TextDecoder().decode(frame.subarray(5)) });
      } else if (type === OPEN) {
        streams.enqueue(new ReadableStream({
          start(controller) {
            readers.set(id, controller);
          },
          cancel() {
            readers.delete(id);
            send(STOP, id);
          },
        }));
      } else if (type === STOP) {
        writers.get(id)?.error(wrong("The server stopped the stream.", "stream", 0));
        writers.delete(id);
      } else {
        const reader = readers.get(id);
        if (!reader) return;
        if (type === DATA) return reader.enqueue(frame.subarray(5));
        readers.delete(id);
        if (type === FIN) reader.close();
        else reader.error(wrong("The server reset the stream.", "stream", 0));
      }
    };
    return transport;
  }

  self.WebTransport = class {
    #inner = null;
    #over = false;
    #opened = false;
    #ready = Promise.withResolvers();
    #closed = Promise.withResolvers();

    constructor(url, options = {}) {
      let target;
      try {
        target = new URL(url);
      } catch {}
      if (target?.protocol !== "https:") throw new DOMException(`Invalid WebTransport URL: ${url}`, "SyntaxError");
      this.ready = this.#ready.promise;
      this.closed = this.#closed.promise;
      this.ready.catch(() => {});
      this.closed.catch(() => {});
      this.#connect(target.href, options);
    }

    get datagrams() {
      return this.#inner?.datagrams;
    }

    get incomingUnidirectionalStreams() {
      return this.#inner?.incomingUnidirectionalStreams;
    }

    get getStats() {
      const inner = this.#inner;
      return typeof inner?.getStats === "function" ? () => inner.getStats() : undefined;
    }

    createUnidirectionalStream(options) {
      return this.#inner ? this.#inner.createUnidirectionalStream(options) : Promise.reject(wrong("The connection is not open."));
    }

    close(info = {}) {
      if (this.#over) return;
      this.#over = true;
      try {
        this.#inner?.close(info);
      } catch {}
      if (this.#opened) {
        this.#closed.resolve({ closeCode: info.closeCode ?? 0, reason: info.reason ?? "" });
      } else {
        const error = wrong("Closed before it opened.");
        this.#ready.reject(error);
        this.#closed.reject(error);
      }
    }

    async #connect(url, options) {
      const direct = Native && config.direct && !blocked;
      const ways = [];
      if (direct) ways.push(["directly", () => new Native(url, options), DIRECT_MS]);
      ways.push(["through the relay", () => relay(url, options), RELAY_MS]);
      let last;
      for (const [name, make, ms] of ways) {
        if (this.#over) return;
        const limit = timeout(ms);
        let inner;
        try {
          inner = this.#inner = make();
          inner.closed.catch(() => {});
          await Promise.race([inner.ready, limit.promise]);
          if (this.#over) return;
          this.#opened = true;
          if (direct && name === "through the relay") blocked = true;
          console.info(`[relay] connected ${name}`);
          inner.closed.then(
            (info) => {
              this.#over = true;
              this.#closed.resolve(info);
            },
            (error) => {
              this.#over = true;
              this.#closed.reject(error);
            },
          );
          return this.#ready.resolve();
        } catch (error) {
          last = error;
          if (!this.#over) console.warn(`[relay] could not connect ${name}: ${error?.message || error}`);
          try {
            inner?.close();
          } catch {}
        } finally {
          limit.clear();
        }
      }
      if (this.#over) return;
      // Neither worked, so don't rule out the direct way next time.
      blocked = false;
      this.#over = true;
      this.#inner = null;
      this.#ready.reject(last);
      this.#closed.reject(last);
    }
  };
})();
