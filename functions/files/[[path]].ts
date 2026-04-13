import { PROPFIND, encodePath, fetchIndex, guessMime } from "./_dav_data";

const WRITE_METHODS = new Set(["PUT", "DELETE", "MKCOL", "COPY", "MOVE", "LOCK", "UNLOCK", "PATCH", "POST"]);

export const onRequest: PagesFunction<{ B2_BASE_URL: string; DAV_USERNAME?: string; DAV_PASSWORD?: string }> =
  async function (context) {
    const { request, params, env } = context;
    const method = request.method.toUpperCase();

    // ── OPTIONS ──────────────────────────────────────────────────────────────
    if (method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: { Allow: "GET, HEAD, OPTIONS, PROPFIND", DAV: "1, 2", "MS-Author-Via": "DAV" },
      });
    }

    // ── path ─────────────────────────────────────────────────────────────────
    const raw = params.path;
    const segments = raw ? (Array.isArray(raw) ? raw : [raw]) : [];
    const filePath = decodeURIComponent(segments.join("/")).replace(/\/+$/, "");

    const baseUrl = (env.B2_BASE_URL ?? "https://b2.yekub2026.com/file/ediddy").replace(/\/$/, "");

    // ── basic auth (optional) ─────────────────────────────────────────────────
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

    // ── block writes ──────────────────────────────────────────────────────────
    if (WRITE_METHODS.has(method)) {
      return new Response("Read-only — writes not permitted.", {
        status: 403,
        headers: { Allow: "GET, HEAD, OPTIONS, PROPFIND" },
      });
    }

    // ── PROPFIND ──────────────────────────────────────────────────────────────
    if (method === "PROPFIND") {
      const depth = request.headers.get("Depth") ?? "1";
      return PROPFIND(baseUrl, filePath, depth);
    }

    // ── GET / HEAD ────────────────────────────────────────────────────────────
    if (method === "GET" || method === "HEAD") {
      // ?listing=1 — JSON index for browser UI
      if (method === "GET" && new URL(request.url).searchParams.has("listing")) {
        const index = await fetchIndex(baseUrl, filePath);
        if (!index) return new Response(JSON.stringify({ error: "not found" }), {
          status: 404,
          headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" },
        });
        return new Response(JSON.stringify(index), {
          status: 200,
          headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" },
        });
      }

      // No path = root
      if (!filePath) return new Response("WebDAV root.", { status: 200 });

      // Proxy file from B2
      const fileUrl = `${baseUrl}/${encodePath(filePath)}`;
      const range = request.headers.get("Range");
      const upstream = await fetch(fileUrl, { headers: range ? { Range: range } : {} });

      if (upstream.ok || upstream.status === 206) {
        const headers = new Headers(upstream.headers);
        headers.set("Content-Type", guessMime(filePath.split("/").pop() ?? ""));
        headers.set("Accept-Ranges", "bytes");
        headers.set("Access-Control-Allow-Origin", "*");
        return new Response(method === "HEAD" ? null : upstream.body, {
          status: upstream.status,
          headers,
        });
      }

      return new Response("Not Found", { status: 404 });
    }

    return new Response("Method Not Allowed", {
      status: 405,
      headers: { Allow: "GET, HEAD, OPTIONS, PROPFIND" },
    });
  };
