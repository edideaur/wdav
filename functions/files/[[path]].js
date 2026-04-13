/**
 * Cloudflare Pages Function — Read-only WebDAV over B2 (index.json navigation)
 * Mount path: /files/  (catches /files and /files/anything/deep)
 *
 * Env vars (set in Pages → Settings → Environment Variables):
 *   B2_BASE_URL   — e.g. https://b2.yekub2026.com/file/ediddy   (no trailing slash)
 *   DAV_USERNAME  — optional basic auth username
 *   DAV_PASSWORD  — optional basic auth password
 */

const WRITE_METHODS = new Set(["PUT", "DELETE", "MKCOL", "COPY", "MOVE", "LOCK", "UNLOCK", "PATCH", "POST"]);

// ── path helpers ──────────────────────────────────────────────────────────────

/** Encode each path segment individually, keep slashes. */
function encodePath(path) {
  return path.split("/").map(encodeURIComponent).join("/");
}

/**
 * Extract the virtual path relative to /files/
 * Pages passes the [[path]] param already decoded.
 */
function virtualPath(params) {
  const p = params?.path;
  if (!p) return "";
  if (Array.isArray(p)) return p.join("/");
  return p;
}

// ── B2 helpers ────────────────────────────────────────────────────────────────

async function fetchIndex(baseUrl, vPath) {
  const url = vPath
    ? `${baseUrl}/${encodePath(vPath)}/index.json`
    : `${baseUrl}/index.json`;
  const res = await fetch(url);
  if (!res.ok) return null;
  try { return await res.json(); } catch { return null; }
}

// ── WebDAV XML ────────────────────────────────────────────────────────────────

function xe(s) {
  return String(s)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;")
    .replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function unixToRfc(ts) { return new Date(ts * 1000).toUTCString(); }
function unixToIso(ts) { return new Date(ts * 1000).toISOString(); }

function guessMime(name = "") {
  const ext = name.split(".").pop().toLowerCase();
  return ({
    wav: "audio/wav", mp3: "audio/mpeg", aif: "audio/aiff", aiff: "audio/aiff",
    flac: "audio/flac", ogg: "audio/ogg", m4a: "audio/mp4",
    zip: "application/zip", rar: "application/x-rar-compressed",
    json: "application/json", txt: "text/plain", pdf: "application/pdf",
    jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png",
  })[ext] || "application/octet-stream";
}

function propResponse({ href, isDir, size, mtime, name }) {
  const lm  = mtime ? unixToRfc(mtime) : new Date().toUTCString();
  const crd = mtime ? unixToIso(mtime) : new Date().toISOString();
  return `
  <D:response>
    <D:href>${xe(href)}</D:href>
    <D:propstat>
      <D:prop>
        <D:displayname>${xe(name)}</D:displayname>
        ${isDir
          ? "<D:resourcetype><D:collection/></D:resourcetype>"
          : "<D:resourcetype/>"}
        ${isDir ? "" : `<D:getcontentlength>${size}</D:getcontentlength>`}
        <D:getcontenttype>${xe(isDir ? "httpd/unix-directory" : guessMime(name))}</D:getcontenttype>
        <D:getlastmodified>${xe(lm)}</D:getlastmodified>
        <D:creationdate>${xe(crd)}</D:creationdate>
      </D:prop>
      <D:status>HTTP/1.1 200 OK</D:status>
    </D:propstat>
  </D:response>`;
}

function multistatus(parts) {
  return `<?xml version="1.0" encoding="utf-8"?>\n<D:multistatus xmlns:D="DAV:">${parts.join("")}\n</D:multistatus>`;
}

const DAV_HEADERS = {
  "DAV": "1, 2",
  "MS-Author-Via": "DAV",
  "Allow": "OPTIONS, GET, HEAD, PROPFIND",
  "Content-Type": "application/xml; charset=utf-8",
};

// ── handlers ──────────────────────────────────────────────────────────────────

function handleOptions() {
  return new Response(null, { status: 204, headers: { ...DAV_HEADERS, "Content-Length": "0" } });
}

async function handlePropfind(request, baseUrl, vPath) {
  const depth = request.headers.get("Depth") ?? "1";

  // Try as directory
  const index = await fetchIndex(baseUrl, vPath);
  if (index) {
    const selfHref = "/files/" + (vPath ? encodePath(vPath) + "/" : "");
    const selfName = vPath ? vPath.split("/").pop() : "";
    const parts = [propResponse({ href: selfHref, isDir: true, name: selfName || "/", mtime: null })];

    if (depth !== "0") {
      for (const dir of index.dirs ?? []) {
        const cp = vPath ? `${vPath}/${dir}` : dir;
        parts.push(propResponse({ href: "/files/" + encodePath(cp) + "/", isDir: true, name: dir, mtime: null }));
      }
      for (const file of index.files ?? []) {
        const cp = vPath ? `${vPath}/${file.name}` : file.name;
        parts.push(propResponse({ href: "/files/" + encodePath(cp), isDir: false, name: file.name, size: file.size, mtime: file.mtime }));
      }
    }

    return new Response(multistatus(parts), { status: 207, headers: DAV_HEADERS });
  }

  // Try as file — look up in parent index
  const segments = vPath.split("/");
  const fileName = segments.pop();
  const parentPath = segments.join("/");
  const parentIndex = await fetchIndex(baseUrl, parentPath);

  if (parentIndex) {
    const f = (parentIndex.files ?? []).find(f => f.name === fileName);
    if (f) {
      const parts = [propResponse({ href: "/files/" + encodePath(vPath), isDir: false, name: f.name, size: f.size, mtime: f.mtime })];
      return new Response(multistatus(parts), { status: 207, headers: DAV_HEADERS });
    }
  }

  return new Response("Not Found", { status: 404 });
}

async function handleGet(request, baseUrl, vPath) {
  if (!vPath) return new Response("WebDAV root — use a WebDAV client or the browser UI.", { status: 200 });

  const fileUrl = `${baseUrl}/${encodePath(vPath)}`;
  const range = request.headers.get("Range");
  const upstream = await fetch(fileUrl, { headers: range ? { Range: range } : {} });

  if (upstream.ok || upstream.status === 206) {
    const headers = new Headers(upstream.headers);
    headers.set("Content-Type", guessMime(vPath.split("/").pop()));
    headers.set("Accept-Ranges", "bytes");
    // Allow browser UI to fetch directly
    headers.set("Access-Control-Allow-Origin", "*");
    return new Response(upstream.body, { status: upstream.status, headers });
  }

  return new Response("Not Found", { status: 404 });
}

async function handleHead(request, baseUrl, vPath) {
  if (!vPath) return new Response(null, { status: 200 });

  const segments = vPath.split("/");
  const fileName = segments.pop();
  const parentPath = segments.join("/");
  const parentIndex = await fetchIndex(baseUrl, parentPath);

  if (parentIndex) {
    const f = (parentIndex.files ?? []).find(f => f.name === fileName);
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

// ── JSON listing endpoint (for browser UI) ────────────────────────────────────
// GET /files/some/path?listing=1  →  { dirs, files } from index.json

async function handleJsonListing(baseUrl, vPath) {
  const index = await fetchIndex(baseUrl, vPath);
  if (!index) return new Response(JSON.stringify({ error: "not found" }), {
    status: 404,
    headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" },
  });
  return new Response(JSON.stringify(index), {
    status: 200,
    headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" },
  });
}

// ── entry point ───────────────────────────────────────────────────────────────

export async function onRequest({ request, params, env }) {
  const method  = request.method.toUpperCase();
  const baseUrl = (env.B2_BASE_URL ?? "https://b2.yekub2026.com/file/ediddy").replace(/\/$/, "");
  const vPath   = virtualPath(params);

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

  // JSON listing shortcut for browser UI
  const url = new URL(request.url);
  if (method === "GET" && url.searchParams.has("listing")) {
    return handleJsonListing(baseUrl, vPath);
  }

  switch (method) {
    case "OPTIONS":  return handleOptions();
    case "PROPFIND": return handlePropfind(request, baseUrl, vPath);
    case "GET":      return handleGet(request, baseUrl, vPath);
    case "HEAD":     return handleHead(request, baseUrl, vPath);
    default:         return new Response("Method Not Allowed", { status: 405 });
  }
}
