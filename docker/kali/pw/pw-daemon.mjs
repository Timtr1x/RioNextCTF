#!/usr/bin/env node
import { createServer } from "node:http";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const DEFAULT_PORT = Number(process.env.RIONEXT_PW_PORT || 18765);
const DEFAULT_PROXY_URL = "http://127.0.0.1:18766";
const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const HEADER_VALUE_CTL_RE = /[\x00-\x08\x0a-\x1f\x7f]/;

let playwrightChromium = null;
try {
  ({ chromium: playwrightChromium } = await import("playwright"));
} catch {
  // Playwright is only installed inside the Kali container; unit tests pass opts.launchBrowser.
}

function sanitizeSessionId(raw) {
  return String(raw ?? "default").replace(/[^a-zA-Z0-9_-]/g, "_").replace(/^_+/, "") || "default";
}

function sanitizeIdentity(raw) {
  return String(raw || "default").replace(/[^a-zA-Z0-9_-]/g, "_").replace(/^_+/, "").slice(0, 64) || "default";
}

function isConfinedPath(candidate, allowedRoot) {
  const rel = relative(allowedRoot, candidate);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function confineDir(raw, fallback, allowedRoot, label) {
  const value = raw !== undefined && raw !== null && String(raw).length > 0 ? String(raw) : String(fallback);
  if (value.includes("\0")) {
    throw new Error(`${label} contains NUL byte`);
  }
  if (value.split(/[\\/]+/).includes("..")) {
    throw new Error(`${label} contains parent directory traversal`);
  }
  const resolved = resolve(allowedRoot, value);
  if (!isConfinedPath(resolved, allowedRoot)) {
    throw new Error(`${label} outside allowed root`);
  }
  return resolved;
}

function hasValidStorageState(stateFile) {
  if (!existsSync(stateFile)) return false;
  try {
    const parsed = JSON.parse(readFileSync(stateFile, "utf8"));
    return Boolean(parsed && typeof parsed === "object" && !Array.isArray(parsed) && Array.isArray(parsed.cookies));
  } catch {
    return false;
  }
}

function readHeadersFile(headersFile) {
  if (!existsSync(headersFile)) return null;
  try {
    const parsed = JSON.parse(readFileSync(headersFile, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const clean = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === "string" && HEADER_NAME_RE.test(k) && !HEADER_VALUE_CTL_RE.test(v)) {
        clean[k] = v;
      }
    }
    return Object.keys(clean).length > 0 ? clean : null;
  } catch {
    return null;
  }
}

async function detectProxyServer(opts) {
  const configured = opts.proxyUrl !== undefined ? opts.proxyUrl : process.env.RIONEXT_PW_PROXY;
  if (configured === "0" || configured === false) return null;
  if (typeof configured === "string" && configured.trim().length > 0) {
    return configured.trim();
  }
  const healthUrl = opts.proxyHealthUrl || `${DEFAULT_PROXY_URL}/__rionext_health`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 150);
  try {
    const res = await fetch(healthUrl, { signal: ctrl.signal });
    if (res.ok) return opts.defaultProxyUrl || DEFAULT_PROXY_URL;
  } catch {
    // Proxy not listening: fall back cleanly without proxy.
  } finally {
    clearTimeout(timer);
  }
  return null;
}

export function createPlaywrightController(opts = {}) {
  const customLaunchBrowser = opts.launchBrowser || null;
  const allowedRoot = resolve(
    opts.allowedRoot ??
      process.env.RIONEXT_WORKSPACE_ROOT ??
      (opts.defaultSharedDir ? dirname(resolve(opts.defaultSharedDir)) : "/workspace"),
  );
  const defaultSharedDir = opts.defaultSharedDir
    ? resolve(opts.defaultSharedDir)
    : resolve(allowedRoot, "shared", "sessions");
  let browser = null;
  /** One launch in flight at a time: concurrent first-uses join the same promise. */
  let browserLaunch = null;
  /** Keyed by `${sharedDir}::${sessionId}__${safeIdentity}` */
  const sessions = new Map();
  /** Per-key session creation in flight. */
  const sessionStarts = new Map();

  async function ensureBrowser() {
    if (browser) return browser;
    if (!browserLaunch) {
      if (customLaunchBrowser) {
        browserLaunch = Promise.resolve()
          .then(() => customLaunchBrowser())
          .then(
            (b) => {
              browser = b;
              return b;
            },
            (err) => {
              browserLaunch = null; // a failed launch must not poison later retries
              throw err;
            },
          );
      } else {
        const chromium = playwrightChromium;
        if (!chromium) throw new Error("playwright is not installed");
        browserLaunch = chromium
          .launch({
            headless: true,
            args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu", "--disable-extensions"],
          })
          .then(
            (b) => {
              browser = b;
              return b;
            },
            (err) => {
              browserLaunch = null; // a failed launch must not poison later retries
              throw err;
            },
          );
      }
    }
    return browserLaunch;
  }

  function attachPageListeners(page, s) {
    if (!page || s.attachedPages.has(page)) return;
    s.attachedPages.add(page);
    if (typeof page.on !== "function") return;
    page.on("dialog", async (d) => {
      s.dialogs.push({
        type: typeof d.type === "function" ? d.type() : String(d.type ?? "alert"),
        message: typeof d.message === "function" ? d.message() : String(d.message ?? ""),
        defaultValue: typeof d.defaultValue === "function" ? d.defaultValue() : String(d.defaultValue ?? ""),
        url: typeof page.url === "function" ? page.url() : "",
        ts: new Date().toISOString(),
      });
      if (s.dialogs.length > 50) s.dialogs.shift();
      if (typeof d.dismiss === "function") {
        await d.dismiss().catch(() => {});
      }
    });
    page.on("response", (res) => {
      try {
        const req = typeof res.request === "function" ? res.request() : null;
        s.network.push({
          url: typeof res.url === "function" ? res.url() : "",
          method: req && typeof req.method === "function" ? req.method() : "GET",
          resourceType: req && typeof req.resourceType === "function" ? req.resourceType() : "other",
          status: typeof res.status === "function" ? res.status() : 0,
          reqHeaders: req && typeof req.headers === "function" ? req.headers() : {},
          resHeaders: typeof res.headers === "function" ? res.headers() : {},
          ts: new Date().toISOString(),
        });
        if (s.network.length > 100) s.network.shift();
      } catch {
        // ignore listener errors on closing pages
      }
    });
  }

  async function persistState(s, fallbackSharedDir) {
    const dir = s.sharedDir || fallbackSharedDir;
    if (!dir || !s.context || typeof s.context.storageState !== "function") return;
    try {
      mkdirSync(dir, { recursive: true });
      const stateFile = `${dir}/${s.identity}.json`;
      await s.context.storageState({ path: stateFile });
    } catch {
      // best effort
    }
  }

  async function ensurePage(sessionId, safeIdentity, sharedDir) {
    const b = await ensureBrowser();
    const key = `${sharedDir}::${sessionId}__${safeIdentity}`;
    let s = sessions.get(key);
    if (!s) {
      let starting = sessionStarts.get(key);
      if (!starting) {
        starting = (async () => {
          const contextOpts = {
            ignoreHTTPSErrors: true,
            viewport: { width: 1280, height: 720 },
          };
          const stateFile = `${sharedDir}/${safeIdentity}.json`;
          if (hasValidStorageState(stateFile)) {
            contextOpts.storageState = stateFile;
          }
          const headersFile = `${sharedDir}/${safeIdentity}.headers.json`;
          const extraHTTPHeaders = readHeadersFile(headersFile);
          if (extraHTTPHeaders) {
            contextOpts.extraHTTPHeaders = extraHTTPHeaders;
          }
          const proxyServer = await detectProxyServer(opts);
          if (proxyServer) {
            const campaignSharedRoot = dirname(sharedDir);
            contextOpts.proxy = {
              server: proxyServer,
              username: Buffer.from(campaignSharedRoot, "utf8").toString("base64url"),
              password: "pw",
            };
          }
          const context = await b.newContext(contextOpts);
          const created = {
            context,
            page: null,
            refs: new Map(),
            identity: safeIdentity,
            sharedDir,
            dialogs: [],
            network: [],
            extraHeaders: extraHTTPHeaders ? { ...extraHTTPHeaders } : {},
            attachedPages: new WeakSet(),
          };
          if (typeof context.on === "function") {
            context.on("page", (newPage) => attachPageListeners(newPage, created));
          }
          const page = await context.newPage();
          attachPageListeners(page, created);
          created.page = page;
          return created;
        })().then((created) => {
          sessions.set(key, created);
          return created;
        });
        sessionStarts.set(key, starting);
        try {
          s = await starting;
        } finally {
          if (sessionStarts.get(key) === starting) {
            sessionStarts.delete(key);
          }
        }
      } else {
        s = await starting;
      }
    } else if (sharedDir) {
      s.sharedDir = sharedDir;
    }
    if (!s.page || (typeof s.page.isClosed === "function" && s.page.isClosed())) {
      s.page = await s.context.newPage();
      attachPageListeners(s.page, s);
    }
    return s;
  }

  async function snapshot(s) {
    const p = s.page;
    s.refs.clear();
    const items = await p.evaluate(() => {
      const sel = 'a, button, input, textarea, select, [role="button"], [role="link"], [role="textbox"]';
      const nodes = [...document.querySelectorAll(sel)].slice(0, 80);
      const pathOf = (el) => {
        if (el.id) return `#${CSS.escape(el.id)}`;
        const parts = [];
        let cur = el;
        while (cur && cur.nodeType === 1 && parts.length < 6) {
          let i = 1;
          let sib = cur.previousElementSibling;
          while (sib) {
            if (sib.tagName === cur.tagName) i += 1;
            sib = sib.previousElementSibling;
          }
          parts.unshift(`${cur.tagName.toLowerCase()}:nth-of-type(${i})`);
          cur = cur.parentElement;
        }
        return parts.join(" > ");
      };
      return nodes.map((el, i) => ({
        ref: `e${i + 1}`,
        tag: el.tagName.toLowerCase(),
        type: el.getAttribute("type"),
        name: el.getAttribute("name"),
        href: el.getAttribute("href"),
        text: String(el.innerText || el.value || el.getAttribute("aria-label") || "").slice(0, 80),
        css: pathOf(el),
      }));
    });
    const list = Array.isArray(items) ? items : [];
    for (const it of list) s.refs.set(it.ref, it.css);
    return {
      url: p.url(),
      title: await p.title(),
      identity: s.identity,
      elements: list.map(({ css: _css, ...rest }) => rest),
      ...(s.dialogs.length > 0
        ? {
            dialogs_triggered: s.dialogs.length,
            recent_dialogs: s.dialogs.slice(-3),
          }
        : {}),
    };
  }

  function resolveLocator(s, cmd) {
    if (cmd.selector) return s.page.locator(String(cmd.selector)).first();
    const css = s.refs.get(String(cmd.ref ?? ""));
    if (!css) throw new Error(`unknown ref ${cmd.ref}; call snapshot first`);
    return s.page.locator(css).first();
  }

  async function handle(cmd) {
    const op = String(cmd.op ?? "");
    const sessionId = sanitizeSessionId(cmd.session_id);
    const safeIdentity = sanitizeIdentity(cmd.identity);
    const hasExplicitSharedDir =
      cmd.shared_dir !== undefined && cmd.shared_dir !== null && String(cmd.shared_dir).length > 0;
    const sharedDir = confineDir(cmd.shared_dir, defaultSharedDir, allowedRoot, "shared_dir");
    const sessionKey = `${sharedDir}::${sessionId}__${safeIdentity}`;
    const timeout = Number(cmd.timeout_ms ?? 15_000);

    if (op === "status") {
      const s = sessions.get(sessionKey);
      return {
        browser: Boolean(browser),
        session: sessionId,
        identity: safeIdentity,
        url: s && s.page && !s.page.isClosed() ? s.page.url() : null,
        refs: s ? s.refs.size : 0,
      };
    }

    if (op === "close") {
      const matchesCloseKey = (key) =>
        hasExplicitSharedDir
          ? key.startsWith(`${sharedDir}::${sessionId}__`)
          : key.startsWith(`${sharedDir}::${sessionId}__`) || key.includes(`::${sessionId}__`);
      const inFlight = [];
      for (const [key, startPromise] of sessionStarts.entries()) {
        if (matchesCloseKey(key)) {
          inFlight.push(startPromise);
        }
      }
      if (inFlight.length > 0) {
        await Promise.allSettled(inFlight);
      }
      const matched = [];
      for (const [key, sess] of sessions.entries()) {
        if (matchesCloseKey(key)) {
          matched.push([key, sess]);
        }
      }
      for (const [key, sess] of matched) {
        sessions.delete(key);
        await persistState(sess, sharedDir);
        if (sess.context && typeof sess.context.close === "function") {
          await sess.context.close().catch(() => {});
        }
      }
      return { closed: true, session: sessionId, closed_count: matched.length };
    }

    const s = await ensurePage(sessionId, safeIdentity, sharedDir);
    const p = s.page;

    switch (op) {
      case "goto": {
        const url = String(cmd.url ?? "");
        if (!url) throw new Error("url required");
        const resp = await p.goto(url, { waitUntil: "domcontentloaded", timeout });
        await persistState(s, sharedDir);
        const snap = await snapshot(s);
        return { status: resp?.status() ?? null, finalUrl: p.url(), ...snap };
      }
      case "snapshot":
        return snapshot(s);
      case "click": {
        await resolveLocator(s, cmd).click({ timeout });
        await persistState(s, sharedDir);
        return snapshot(s);
      }
      case "type": {
        await resolveLocator(s, cmd).fill(String(cmd.text ?? ""), { timeout });
        await persistState(s, sharedDir);
        return { typed: true, url: p.url(), identity: s.identity };
      }
      case "press": {
        await p.keyboard.press(String(cmd.key ?? "Enter"));
        await persistState(s, sharedDir);
        return snapshot(s);
      }
      case "wait":
        await p.waitForTimeout(Math.min(timeout, 10_000));
        return snapshot(s);
      case "back":
        await p.goBack({ timeout });
        return snapshot(s);
      case "content": {
        const text = await p.locator("body").innerText().catch(() => "");
        return { url: p.url(), title: await p.title(), identity: s.identity, text: text.slice(0, 8000) };
      }
      case "html": {
        const rawHtml = String(await p.content());
        const limit = 50_000;
        return {
          url: p.url(),
          title: await p.title(),
          identity: s.identity,
          html: rawHtml.slice(0, limit),
          truncated: rawHtml.length > limit,
          total_chars: rawHtml.length,
        };
      }
      case "network": {
        return {
          url: p.url(),
          identity: s.identity,
          total: s.network.length,
          entries: s.network.slice(-50),
        };
      }
      case "dialogs": {
        return {
          url: p.url(),
          identity: s.identity,
          total: s.dialogs.length,
          dialogs: [...s.dialogs],
        };
      }
      case "cookies": {
        const cookies = await s.context.cookies();
        return {
          url: p.url(),
          identity: s.identity,
          count: cookies.length,
          cookies,
        };
      }
      case "set_cookies": {
        const list = Array.isArray(cmd.cookies) ? cmd.cookies : [];
        if (list.length === 0) throw new Error("cookies array required");
        await s.context.addCookies(list);
        await persistState(s, sharedDir);
        const cookies = await s.context.cookies();
        return {
          set: list.length,
          count: cookies.length,
          identity: s.identity,
          cookies,
        };
      }
      case "set_headers": {
        const rawHeaders = cmd.headers;
        if (!rawHeaders || typeof rawHeaders !== "object" || Array.isArray(rawHeaders)) {
          throw new Error("headers object required");
        }
        const cleanHeaders = {};
        for (const [k, v] of Object.entries(rawHeaders)) {
          const ks = String(k);
          const vs = String(v);
          if (!HEADER_NAME_RE.test(ks)) {
            throw new Error(`invalid header name: ${ks}`);
          }
          if (HEADER_VALUE_CTL_RE.test(vs)) {
            throw new Error("header value contains CR/LF or control character");
          }
          cleanHeaders[ks] = vs;
        }
        await s.context.setExtraHTTPHeaders(cleanHeaders);
        s.extraHeaders = cleanHeaders;
        if (sharedDir) {
          mkdirSync(sharedDir, { recursive: true });
          writeFileSync(`${sharedDir}/${safeIdentity}.headers.json`, JSON.stringify(cleanHeaders, null, 2), "utf8");
        }
        return {
          set: Object.keys(cleanHeaders).length,
          headers: cleanHeaders,
          identity: s.identity,
        };
      }
      case "evaluate": {
        const script = typeof cmd.script === "string" ? cmd.script : "";
        if (!script.trim()) throw new Error("script required");
        const evalResult = await p.evaluate((code) => {
          let fn;
          try {
            fn = new Function(`return (${code})`);
          } catch {
            fn = new Function(code);
          }
          const val = fn();
          return typeof val === "function" ? val() : val;
        }, script);
        await persistState(s, sharedDir);
        let safeValue;
        try {
          safeValue = JSON.parse(JSON.stringify(evalResult === undefined ? null : evalResult));
        } catch {
          safeValue = String(evalResult);
        }
        return {
          url: p.url(),
          identity: s.identity,
          value: safeValue,
        };
      }
      case "screenshot": {
        const dir = confineDir(cmd.run_dir, resolve(allowedRoot, "runs", sessionId), allowedRoot, "run_dir");
        mkdirSync(dir, { recursive: true });
        const path = `${dir}/pw-last.png`;
        const buf = await p.screenshot({ fullPage: false });
        writeFileSync(path, buf);
        return { path, bytes: buf.length, url: p.url(), identity: s.identity };
      }
      default:
        throw new Error(`unknown playwright op ${op}`);
    }
  }

  return {
    handle,
    sessions,
    async shutdown() {
      for (const [key, sess] of [...sessions.entries()]) {
        sessions.delete(key);
        if (sess.context && typeof sess.context.close === "function") {
          await sess.context.close().catch(() => {});
        }
      }
      if (browser && typeof browser.close === "function") {
        await browser.close().catch(() => {});
        browser = null;
        browserLaunch = null;
      }
    },
  };
}

function readBody(req) {
  return new Promise((resolveBody, reject) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => resolveBody(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

export function createPlaywrightServer(opts = {}) {
  const controller = createPlaywrightController(opts);
  const server = createServer(async (req, res) => {
    if (req.method === "GET") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, service: "rionext-playwright", sessions: controller.sessions.size }));
      return;
    }
    try {
      const cmd = JSON.parse((await readBody(req)) || "{}");
      const result = await controller.handle(cmd);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, ...result }));
    } catch (err) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }));
    }
  });
  return { server, controller };
}

const isMain = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isMain) {
  const { server } = createPlaywrightServer();
  server.listen(DEFAULT_PORT, "127.0.0.1", () => {
    process.stdout.write(`rionext-playwright listening on 127.0.0.1:${DEFAULT_PORT}\n`);
  });
}
