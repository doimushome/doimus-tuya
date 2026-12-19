"use strict";

/**
 * Minimal JSON-over-HTTP helper.
 *
 * Redirects are deliberately NOT followed: every call here carries a
 * credential or a signature, and a redirect to another host would replay it.
 * A 3xx therefore comes back as an ordinary response (a status, not `ok`).
 */
async function requestJson({
  url,
  method = "GET",
  headers = {},
  body = null,
  timeout = 15000,
}) {
  const payload =
    body === null || body === undefined
      ? null
      : Buffer.from(JSON.stringify(body), "utf8");
  const h = { ...headers };
  if (payload) h["Content-Type"] = "application/json; charset=utf-8";

  const res = await fetch(url, {
    method,
    headers: h,
    body: payload || undefined,
    redirect: "manual",
    signal: AbortSignal.timeout(timeout),
  });

  const raw = await res.text();
  let parsed = null;
  try {
    parsed = JSON.parse(raw);
  } catch (_) {
    parsed = null;
  }
  return {
    status: res.status,
    ok: res.ok,
    body: parsed,
    raw,
  };
}

module.exports = { requestJson };
