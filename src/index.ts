// src/index.ts — Read-only WebDAV Worker over Backblaze B2
//
// Env vars (wrangler.toml [vars] or `wrangler secret put`):
//   B2_BASE_URL   — e.g. https://b2.yekub2026.com/file/ediddy  (no trailing slash)
//   DAV_ROOT      — mount prefix, e.g. "/files" or "/" or "/whatever"  (default: "/")
//   DAV_USERNAME  — optional basic-auth username
//   DAV_PASSWORD  — optional basic-auth password

import { PROPFIND, encodePath, fetchIndex, guessMime } from "./dav_data";

export interface Env {
  B2_BASE_URL?: string;
  DAV_ROOT?: string;
  DAV_USERNAME?: string;
  DAV_PASSWORD?: string;
}

const WRITE_METHODS = new Set(["PUT", "DELETE", "MKCOL", "COPY", "MOVE", "LOCK", "UNLOCK", "PATCH", "POST"]);

const DAV_CAPS = {
  "DAV": "1, 2",
  "MS-Author-Via": "DAV",
  "Allow": "OPTIONS, GET, HEAD, PROPFIND",
};

// ── mount-prefix helpers ──────────────────────────────────────────────────────

// Normalize DAV_ROOT to a prefix without trailing slash.
// "/" and "" both become "" (meaning the worker owns everything from root).
// "/files" stays "/files", "/files/" becomes "/files".
function normalizeDavRoot(raw: string | undefined): string {
  if (!raw) return "";
  const s = raw.trim().replace(/\/+$/, "");
  if (!s || s === "/") return "";
  return s.startsWith("/") ? s : `/${s}`;
}

// True when pathname is exactly the DAV root or is under it.
function isInDavScope(pathname: string, davRoot: string): boolean {
  if (!davRoot) return true; // root — everything belongs to us
  return pathname === davRoot || pathname.startsWith(`${davRoot}/`);
}

// Strip the mount prefix and decode to get the virtual B2 path.
// e.g. davRoot="/files", pathname="/files/music/track.mp3" → "music/track.mp3"
//      davRoot="",        pathname="/music/track.mp3"      → "music/track.mp3"
function extractVPath(pathname: string, davRoot: string): string {
  const stripped = davRoot ? pathname.slice(davRoot.length) : pathname;
  return decodeURIComponent(stripped).replace(/^\/+|\/+$/g, "");
}

// ── browser detection ─────────────────────────────────────────────────────────

// Browsers send Accept: text/html,... on page loads.
// WebDAV clients and programmatic fetch() calls send Accept: */* (or omit it).
function isBrowser(request: Request): boolean {
  return (request.headers.get("Accept") ?? "").includes("text/html");
}

// ── method handlers ───────────────────────────────────────────────────────────

function unixToRfc(ts: number): string { return new Date(ts * 1000).toUTCString(); }

async function handleGet(request: Request, baseUrl: string, vPath: string): Promise<Response> {
  if (!vPath) return new Response("WebDAV root.", { status: 200 });

  const fileUrl = `${baseUrl}/${encodePath(vPath)}`;
  const range = request.headers.get("Range");
  const upstream = await fetch(fileUrl, { headers: range ? { Range: range } : {} });

  if (upstream.ok || upstream.status === 206) {
    const headers = new Headers(upstream.headers);
    headers.set("Content-Type", guessMime(vPath.split("/").pop() ?? ""));
    headers.set("Accept-Ranges", "bytes");
    headers.set("Access-Control-Allow-Origin", "*");
    return new Response(upstream.body, { status: upstream.status, headers });
  }

  return new Response("Not Found", { status: 404 });
}

async function handleHead(baseUrl: string, vPath: string): Promise<Response> {
  if (!vPath) return new Response(null, { status: 200 });

  const segs = vPath.split("/");
  const fileName = segs.pop()!;
  const parentPath = segs.join("/");
  const parentIndex = await fetchIndex(baseUrl, parentPath);

  if (parentIndex) {
    const f = parentIndex.files?.find(f => f.name === fileName);
    if (f) {
      return new Response(null, {
        status: 200,
        headers: {
          "Content-Length": String(f.size),
          "Content-Type": guessMime(fileName),
          "Last-Modified": unixToRfc(f.mtime),
          "Accept-Ranges": "bytes",
        },
      });
    }
  }

  return new Response(null, { status: 404 });
}

async function handleJsonListing(baseUrl: string, vPath: string): Promise<Response> {
  const index = await fetchIndex(baseUrl, vPath);
  if (!index) {
    return new Response(JSON.stringify({ error: "not found" }), {
      status: 404,
      headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" },
    });
  }
  return new Response(JSON.stringify(index), {
    status: 200,
    headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" },
  });
}

// ── entry point ───────────────────────────────────────────────────────────────

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const method  = request.method.toUpperCase();
    const url     = new URL(request.url);
    const davRoot = normalizeDavRoot(env.DAV_ROOT);
    const baseUrl = (env.B2_BASE_URL ?? "https://b2.yekub2026.com/file/ediddy").replace(/\/$/, "");

    // Redirect browsers to the website — must come before everything else so that
    // a browser navigating to any path on this worker lands on yekub2026.com.
    // WebDAV clients and programmatic fetch() calls do not send Accept: text/html,
    // so they pass straight through.
    if (method === "GET" && isBrowser(request)) {
      return Response.redirect("https://yekub2026.com/", 302);
    }

    // OPTIONS at any path — Windows WebClient probes the root before the mount
    // point, so we must respond here regardless of DAV_ROOT scope.
    if (method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: { ...DAV_CAPS, "Content-Length": "0" },
      });
    }

    // Paths outside the configured mount prefix are not our concern.
    if (!isInDavScope(url.pathname, davRoot)) {
      return new Response("Not Found", { status: 404 });
    }

    // Basic auth (optional)
    if (env.DAV_USERNAME) {
      const auth = request.headers.get("Authorization") ?? "";
      if (!auth.startsWith("Basic ")) {
        return new Response("Unauthorized", {
          status: 401,
          headers: { "WWW-Authenticate": 'Basic realm="WebDAV"' },
        });
      }
      const [u, p] = atob(auth.slice(6)).split(":");
      if (u !== env.DAV_USERNAME || p !== env.DAV_PASSWORD) {
        return new Response("Unauthorized", { status: 401 });
      }
    }

    // Block writes
    if (WRITE_METHODS.has(method)) {
      return new Response("Read-only — writes not permitted.", {
        status: 403,
        headers: { Allow: "OPTIONS, GET, HEAD, PROPFIND" },
      });
    }

    const vPath = extractVPath(url.pathname, davRoot);

    // ?listing=1 — JSON index consumed by browser UI via fetch() (not a page load,
    // so isBrowser() is false and this is reached normally).
    if (method === "GET" && url.searchParams.has("listing")) {
      return handleJsonListing(baseUrl, vPath);
    }

    switch (method) {
      case "PROPFIND": return PROPFIND(baseUrl, vPath, request.headers.get("Depth") ?? "1", davRoot);
      case "GET":      return handleGet(request, baseUrl, vPath);
      case "HEAD":     return handleHead(baseUrl, vPath);
      default:         return new Response("Method Not Allowed", { status: 405 });
    }
  },
} satisfies ExportedHandler<Env>;
