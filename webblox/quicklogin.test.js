import { describe, expect, test } from "bun:test";
import { quickLogin } from "./quicklogin.js";

const reply = (status, data, headers = []) => ({ status, headers, body: new TextEncoder().encode(JSON.stringify(data)).buffer });
const created = () => reply(200, { code: "ABC123", privateKey: "secret", imagePath: "/v1/login/qr-code-image?key=secret&code=ABC123" });
const state = (status, accountName = null) => () => reply(200, { status, accountName });
const csrf = () => reply(403, { errors: [{ message: "XSRF token invalid" }] }, [["x-csrf-token", "tok"]]);

// A Roblox that answers each endpoint from a queue of replies.
function fake(script) {
  const calls = [];
  const send = async ({ url, headers, body }) => {
    const name = url.split("/").pop();
    calls.push({ name, token: new Map(headers).get("x-csrf-token"), body: body && JSON.parse(new TextDecoder().decode(body)) });
    if (name === "cancel") return reply(200, {});
    const next = script[name]?.shift();
    if (!next) throw new Error(`unexpected ${name}`);
    return next();
  };
  return { send, calls, names: () => calls.map((call) => call.name) };
}

function run(roblox, options = {}) {
  const events = [];
  const controller = new AbortController();
  const outcome = quickLogin(roblox.send, {
    signal: controller.signal,
    pollMs: 1,
    onCode: ({ code, image }) => events.push(["code", code, image]),
    onLinked: (name) => events.push(["linked", name]),
    onApproved: () => events.push(["approved"]),
    ...options,
  });
  return { outcome, events, controller };
}

describe("quickLogin", () => {
  test("answers the CSRF challenge, waits for approval, then trades the code for a session", async () => {
    const roblox = fake({
      create: [created],
      status: [csrf, state("Created"), state("UserLinked", "me***"), state("Validated", "me***")],
      login: [() => reply(200, {})],
    });
    const { outcome, events } = run(roblox);
    expect(await outcome).toBe("signed-in");
    expect(events).toEqual([
      ["code", "ABC123", "https://apis.roblox.com/auth-token-service/v1/login/qr-code-image?key=secret&code=ABC123"],
      ["linked", "me***"],
      ["approved"],
    ]);
    expect(roblox.names()).toEqual(["create", "status", "status", "status", "status", "login"]);
    expect(roblox.calls.at(-1)).toEqual({ name: "login", token: "tok", body: { ctype: "AuthToken", cvalue: "ABC123", password: "secret" } });
  });

  test("keeps waiting through a rate limit", async () => {
    const roblox = fake({ create: [created], status: [() => reply(429, {}), state("Validated")], login: [() => reply(200, {})] });
    expect(await run(roblox).outcome).toBe("signed-in");
  });

  test.each([
    ["expired", () => reply(400, "CodeInvalid")],
    ["cancelled", state("Cancelled")],
  ])("stops on a code that %s, without logging in or cancelling it", async (expected, answer) => {
    const roblox = fake({ create: [created], status: [answer] });
    expect(await run(roblox).outcome).toBe(expected);
    expect(roblox.names()).toEqual(["create", "status"]);
  });

  test("abort while waiting cancels the code at once", async () => {
    const roblox = fake({ create: [created] });
    const { outcome, controller } = run(roblox, { pollMs: 60_000, onCode: () => queueMicrotask(() => controller.abort()) });
    expect(await outcome).toBe("aborted");
    expect(roblox.calls.at(-1)).toMatchObject({ name: "cancel", body: { code: "ABC123" } });
  });

  test("abort while the code is being created shows nothing and cancels it", async () => {
    const roblox = fake({ create: [created] });
    const { outcome, events, controller } = run(roblox);
    controller.abort();
    expect(await outcome).toBe("aborted");
    expect(events).toEqual([]);
    expect(roblox.names()).toEqual(["create", "cancel"]);
  });

  test("an approval that arrives after abort never signs in", async () => {
    let controller;
    const roblox = fake({
      create: [created],
      status: [
        () => {
          controller.abort();
          return state("Validated")();
        },
      ],
    });
    const attempt = run(roblox);
    controller = attempt.controller;
    expect(await attempt.outcome).toBe("aborted");
    expect(roblox.names()).toEqual(["create", "status", "cancel"]);
  });

  test("reports a refused login with Roblox's message and cancels the code", async () => {
    const roblox = fake({
      create: [created],
      status: [state("Validated")],
      login: [() => reply(403, { errors: [{ message: "Challenge is required." }] })],
    });
    await expect(run(roblox).outcome).rejects.toThrow("Challenge is required.");
    expect(roblox.names().at(-1)).toBe("cancel");
  });
});
