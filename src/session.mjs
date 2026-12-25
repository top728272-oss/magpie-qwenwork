import {
  FILE_CACHE_TTL_MS,
  GATEWAY,
  MODE_ADOPT,
  MODE_PASTE,
  MINT_PATH,
  MINT_TIMEOUT_MS,
  MINT_TTL_MS,
  REFRESH_BEFORE_MS,
  SESSION_FRESH_MARGIN_MS,
} from "./constants.mjs";
import { readAuthDocument } from "./credentials.mjs";
import { HttpError, desktopHeaders, fetchJson } from "./http.mjs";
import { resolveLang, t } from "./i18n.mjs";
import { accountCacheKey } from "./modes.mjs";
import { isFresh, toNumber, tokenClaims, trimSlash } from "./util.mjs";

export function mintUrl(origin) {
  return `${trimSlash(origin || GATEWAY)}${MINT_PATH}`;
}

export function signInError(lang = "zh", { reason = "", path = "" } = {}) {
  const message = path
    ? t(lang, "errBadCredentials", { path, reason: reason || "invalid" })
    : t(lang, "errNoCredentials", { path: path || "-" });
  const err = new Error(message);
  err.name = "SignInError";
  err.status = 401;
  err.signIn = "expired";
  return err;
}

export function expiredError(lang = "zh") {
  const err = new Error(t(lang, "errSignInExpired"));
  err.name = "SignInError";
  err.status = 401;
  err.signIn = "expired";
  err.code = "ACCESS_TOKEN_EXPIRED";
  return err;
}

export function unsupportedError(lang = "zh") {
  const err = new Error(t(lang, "errMintUnsupported"));
  err.name = "UnsupportedError";
  err.status = 503;
  err.code = "DESKTOP_MAAS_UNSUPPORTED";
  return err;
}

function normalized(value) {
  return String(value ?? "")
    .trim()
    .toLowerCase();
}

function accountIdentity(settings) {
  const claims = tokenClaims(settings.key);
  return {
    email: normalized(settings.email || claims?.email),
    subject: String(claims?.subject ?? "").trim(),
  };
}

function diskMatchesAccount(state, settings) {
  const wanted = accountIdentity(settings);
  const claims = tokenClaims(state.token);
  const diskEmail = normalized(state.email || claims?.email);
  const diskSubject = String(state.userId || claims?.subject || "").trim();
  if (wanted.email) return wanted.email === diskEmail;
  if (wanted.subject) return wanted.subject === diskSubject;
  return true;
}

export function createSessionStore({ options = {}, deps = {} } = {}) {
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
  const now = deps.now ?? (() => Date.now());
  const readDoc = deps.readDoc ?? readAuthDocument;
  const onMint = deps.onMint;
  const lang = resolveLang(options);

  const mints = new Map();
  const inflights = new Map();
  const docs = new Map();

  async function readState(settings, { force = false } = {}) {
    const key = accountCacheKey(settings);
    const cached = docs.get(key);
    if (!force && cached && now() - cached.at < FILE_CACHE_TTL_MS)
      return cached.value;
    const value = await readDoc({
      explicitDir: settings.dataDir,
      env: deps.env ?? process.env,
      home: deps.home,
    });
    docs.set(key, { at: now(), value });
    return value;
  }

  async function sessionToken(settings, { force = false } = {}) {
    if (settings.mode === MODE_PASTE) {
      if (!settings.key) throw expiredError(lang);
      return {
        token: settings.key,
        expiresAt: 0,
        email: settings.email,
        plan: settings.plan,
        source: MODE_PASTE,
      };
    }

    const found = await readState(settings, { force });
    if (found.reason === "identity-unsupported") {
      const err = new Error(
        t(lang, "errIdentityVersion", { version: found.identityVersion ?? 0 }),
      );
      err.name = "SignInError";
      err.status = 401;
      err.signIn = "expired";
      err.code = "IDENTITY_UNSUPPORTED";
      err.identityVersion = found.identityVersion ?? 0;
      throw err;
    }
    if (
      found.ok &&
      isFresh(found.state.expiresAt, SESSION_FRESH_MARGIN_MS, now()) &&
      diskMatchesAccount(found.state, settings)
    ) {
      return {
        token: found.state.token,
        expiresAt: found.state.expiresAt,
        email: found.state.email || settings.email,
        plan: found.state.plan || settings.plan,
        source: MODE_ADOPT,
      };
    }
    if (settings.key) {
      return {
        token: settings.key,
        expiresAt: 0,
        email: settings.email,
        plan: settings.plan,
        source: "stored",
      };
    }
    const failure = found.ok ? { ...found, reason: "account-mismatch" } : found;
    throw signInError(lang, failure);
  }

  async function mint(settings) {
    const session = await sessionToken(settings);
    const payload = await fetchJson(mintUrl(settings.gatewayOrigin), {
      method: "POST",
      headers: {
        ...desktopHeaders(session.token),
        "Content-Type": "application/json",
      },
      body: {},
      fetchImpl,
      timeoutMs: MINT_TIMEOUT_MS,
    });
    const accessKey = String(payload?.access_token ?? "").trim();
    const baseUrl = trimSlash(payload?.base_url ?? "");
    if (!accessKey || !baseUrl) throw new Error("invalid-mint-response");
    const ttl = toNumber(payload?.ttl_ms, MINT_TTL_MS);
    return {
      accessKey,
      baseUrl,
      sessionId: String(payload?.session_id ?? "").trim(),
      expiresAtMs: toNumber(payload?.expires_at_ms, 0) || now() + ttl,
      sessionExpiresAt: session.expiresAt,
      email: session.email,
      plan: session.plan,
      source: session.source,
    };
  }

  async function ensureFreshAccessKey(settings, { force = false } = {}) {
    const key = accountCacheKey(settings);
    const cached = mints.get(key);
    if (
      !force &&
      cached &&
      isFresh(cached.expiresAtMs, REFRESH_BEFORE_MS, now())
    )
      return cached;
    const pending = inflights.get(key);
    if (pending) return pending;

    let task;
    task = (async () => {
      try {
        const value = await mint(settings);
        mints.set(key, value);
        try {
          onMint?.({
            baseUrl: value.baseUrl,
            expiresAtMs: value.expiresAtMs,
            sessionId: value.sessionId,
          });
        } catch {
          void 0;
        }
        return value;
      } catch (err) {
        if (err instanceof HttpError && err.status === 503)
          throw unsupportedError(lang);
        if (err instanceof HttpError && [401, 403].includes(err.status))
          throw expiredError(lang);
        throw err;
      } finally {
        if (inflights.get(key) === task) inflights.delete(key);
      }
    })();

    inflights.set(key, task);
    return task;
  }

  function peek(settings) {
    if (settings) {
      const cached = mints.get(accountCacheKey(settings));
      return cached && isFresh(cached.expiresAtMs, 0, now()) ? cached : null;
    }
    let found = null;
    for (const value of mints.values()) {
      if (isFresh(value.expiresAtMs, 0, now())) found = value;
    }
    return found;
  }

  function clear() {
    mints.clear();
    inflights.clear();
    docs.clear();
  }

  return { sessionToken, ensureFreshAccessKey, peek, clear };
}
