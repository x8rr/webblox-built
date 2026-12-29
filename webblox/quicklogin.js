// Roblox's Quick Login: this page shows a code, a device already signed in to
// Roblox approves it, and the code is then traded for a session. The endpoints
// are not in Roblox's API docs:
// https://devforum.roblox.com/t/how-to-generate-a-roblosecurity-token-from-quick-login/3147931

const AUTH_TOKEN = "https://apis.roblox.com/auth-token-service";
const LOGIN = "https://auth.roblox.com/v2/login";
// Roblox allows 100 status checks a minute per IP, and the IP it sees is the
// Wisp server's, shared by everyone signing in through it.
const POLL_MS = 5000;

function sleep(ms, signal) {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done);
    if (signal.aborted) done();
  });
}

// JSON POST that answers Roblox's CSRF challenge: a 403 carrying the
// x-csrf-token to repeat the request with.
function poster(send) {
  let token = null;
  return async (url, payload) => {
    const attempt = () =>
      send({
        url,
        method: "POST",
        headers: [["content-type", "application/json"], ["accept", "application/json"], ...(token ? [["x-csrf-token", token]] : [])],
        body: payload ? new TextEncoder().encode(JSON.stringify(payload)).buffer : null,
      });
    let response = await attempt();
    const fresh = response.status === 403 && response.headers.find(([name]) => name === "x-csrf-token")?.[1];
    if (fresh && fresh !== token) {
      token = fresh;
      response = await attempt();
    }
    let data = null;
    try {
      data = JSON.parse(new TextDecoder().decode(response.body));
    } catch {
      // Not JSON: the status says enough.
    }
    return { status: response.status, data };
  };
}

function failure({ status, data }) {
  if (status === 429) return new Error("Roblox is rate-limiting this server. Try again in a minute.");
  return new Error(data?.errors?.[0]?.message || `Roblox answered HTTP ${status}`);
}

/**
 * Runs one code from creation to sign-in. `send` is host.js's upstream(), whose
 * cookie jar receives the session when this resolves "signed-in". Otherwise it
 * resolves "expired", "cancelled" (on the other device) or "aborted" (by
 * `signal`). A code that is still open on the way out is cancelled.
 *
 * `onApproved` runs right before the login request: from then on the attempt
 * can no longer be aborted.
 */
export async function quickLogin(send, { signal, onCode, onLinked, onApproved, pollMs = POLL_MS }) {
  const post = poster(send);
  let open = null;
  try {
    const created = await post(`${AUTH_TOKEN}/v1/login/create`);
    if (created.status !== 200 || !created.data?.code) throw failure(created);
    const { code, privateKey, imagePath } = created.data;
    open = code;
    // imagePath is relative to the service, not to the host.
    if (!signal.aborted) onCode({ code, image: `${AUTH_TOKEN}${imagePath}` });
    for (;;) {
      await sleep(pollMs, signal);
      if (signal.aborted) return "aborted";
      const checked = await post(`${AUTH_TOKEN}/v1/login/status`, { code, privateKey });
      if (signal.aborted) return "aborted";
      if (checked.status === 429) continue;
      // How a code that no longer exists answers. Its expirationTime is not
      // used: it is UTC without saying so.
      if (checked.status === 400 && checked.data === "CodeInvalid") {
        open = null;
        return "expired";
      }
      if (checked.status !== 200) throw failure(checked);
      const { status, accountName } = checked.data;
      if (status === "Cancelled") {
        open = null;
        return "cancelled";
      }
      if (status === "UserLinked") onLinked(accountName);
      if (status === "Validated") break;
    }
    onApproved();
    const login = await post(LOGIN, { ctype: "AuthToken", cvalue: code, password: privateKey });
    if (login.status !== 200) throw failure(login);
    open = null;
    return "signed-in";
  } finally {
    if (open) await post(`${AUTH_TOKEN}/v1/login/cancel`, { code: open }).catch(() => {});
  }
}
