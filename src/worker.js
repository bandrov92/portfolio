export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/api/auth") {
      return handleAuth(request, env);
    }
    if (url.pathname === "/api/callback") {
      return handleCallback(request, env);
    }

    return env.ASSETS.fetch(request);
  },
};

// The repository is public, so Decap CMS only needs write access to public
// repositories. "repo" would grant access to every private repository too.
const OAUTH_SCOPE = "public_repo";
const STATE_COOKIE = "decap_oauth_state";
const STATE_MAX_AGE = 600; // seconds

// /api/* responses come from this Worker, not from static assets, so the
// rules in _headers do not apply to them. Set the equivalent headers here.
const NO_STORE = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  // The callback URL carries the one-time OAuth code: never leak it.
  "Referrer-Policy": "no-referrer",
};

function randomState() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function readCookie(request, name) {
  const header = request.headers.get("Cookie") || "";
  for (const part of header.split(";")) {
    const [key, ...rest] = part.trim().split("=");
    if (key === name) return rest.join("=");
  }
  return null;
}

function stateCookie(value, maxAge) {
  return `${STATE_COOKIE}=${value}; Path=/api/callback; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Lax`;
}

// Constant-time comparison so the state check does not leak timing.
function safeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function handleAuth(request, env) {
  if (!env.GITHUB_CLIENT_ID) {
    return new Response("Sign-in is not configured.", { status: 500, headers: NO_STORE });
  }
  try {
    const url = new URL(request.url);
    const state = randomState();
    const redirectUrl = new URL("https://github.com/login/oauth/authorize");
    redirectUrl.searchParams.set("client_id", env.GITHUB_CLIENT_ID);
    redirectUrl.searchParams.set("redirect_uri", url.origin + "/api/callback");
    redirectUrl.searchParams.set("scope", OAUTH_SCOPE);
    redirectUrl.searchParams.set("state", state);
    return new Response(null, {
      status: 302,
      headers: {
        ...NO_STORE,
        "Location": redirectUrl.href,
        "Set-Cookie": stateCookie(state, STATE_MAX_AGE),
      },
    });
  } catch (error) {
    return new Response("Authorization could not start.", { status: 500, headers: NO_STORE });
  }
}

// Serialises a value as a JavaScript string literal that is safe to place
// inside an inline <script> element.
function scriptString(value) {
  return JSON.stringify(String(value))
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

// The popup only talks to a window opened from this same site. The handshake
// message is sent to this origin only, and the token is sent only in reply to
// a message whose origin is this site.
function renderBody(origin, status, content, nonce) {
  const message = `authorization:github:${status}:${JSON.stringify(content)}`;
  return `<!doctype html>
<meta charset="utf-8">
<title>Signing in</title>
<script nonce="${nonce}">
  (function () {
    var origin = ${scriptString(origin)};
    var message = ${scriptString(message)};
    if (!window.opener) return;
    function receiveMessage(event) {
      if (event.origin !== origin || event.source !== window.opener) return;
      window.removeEventListener("message", receiveMessage, false);
      window.opener.postMessage(message, origin);
    }
    window.addEventListener("message", receiveMessage, false);
    window.opener.postMessage("authorizing:github", origin);
  })();
</script>`;
}

function htmlResponse(origin, status, content) {
  const nonce = randomState();
  return new Response(renderBody(origin, status === 200 ? "success" : "error", content, nonce), {
    status,
    headers: {
      ...NO_STORE,
      "content-type": "text/html;charset=UTF-8",
      "Content-Security-Policy": `default-src 'none'; script-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
      // Clear the one-time state cookie whatever the outcome.
      "Set-Cookie": stateCookie("", 0),
    },
  });
}

async function handleCallback(request, env) {
  const url = new URL(request.url);
  const origin = url.origin;

  const expectedState = readCookie(request, STATE_COOKIE);
  const returnedState = url.searchParams.get("state");
  if (!expectedState || !safeEqual(expectedState, returnedState)) {
    return htmlResponse(origin, 401, {
      error: "invalid_state",
      error_description: "Sign-in expired or was not started from this site. Please try again.",
    });
  }

  const code = url.searchParams.get("code");
  if (!code) {
    return htmlResponse(origin, 400, { error: "missing_code" });
  }

  try {
    const response = await fetch("https://github.com/login/oauth/access_token", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "user-agent": "bandarov-portfolio-decap-oauth",
        "accept": "application/json",
      },
      body: JSON.stringify({
        client_id: env.GITHUB_CLIENT_ID,
        client_secret: env.GITHUB_CLIENT_SECRET,
        code,
      }),
    });
    const result = await response.json();
    if (result.error || !result.access_token) {
      return htmlResponse(origin, 401, {
        error: result.error || "no_token",
        error_description: result.error_description || "",
      });
    }
    return htmlResponse(origin, 200, { token: result.access_token, provider: "github" });
  } catch (error) {
    return htmlResponse(origin, 500, { error: "token_exchange_failed" });
  }
}
