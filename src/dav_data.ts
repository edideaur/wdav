// src/dav_data.ts — WebDAV XML helpers + live B2 index.json fetcher

export interface B2Index {
  dirs: string[];
  files: { name: string; size: number; mtime: number }[];
}

// ── B2 ────────────────────────────────────────────────────────────────────────

export function encodePath(path: string): string {
  return path.split("/").map(encodeURIComponent).join("/");
}

export async function fetchIndex(baseUrl: string, vPath: string): Promise<B2Index | null> {
  const url = vPath
    ? `${baseUrl}/${encodePath(vPath)}/index.json`
    : `${baseUrl}/index.json`;
  const res = await fetch(url);
  if (!res.ok) return null;
  try { return await res.json(); } catch { return null; }
}

// ── XML helpers ───────────────────────────────────────────────────────────────

function xe(s: string | number): string {
  return String(s)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;")
    .replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function unixToRfc(ts: number): string { return new Date(ts * 1000).toUTCString(); }
function unixToIso(ts: number): string { return new Date(ts * 1000).toISOString(); }

export function guessMime(name: string): string {
  const ext = name.split(".").pop()?.toLowerCase() ?? "";
  return ({
    wav: "audio/wav", mp3: "audio/mpeg", aif: "audio/aiff", aiff: "audio/aiff",
    flac: "audio/flac", ogg: "audio/ogg", m4a: "audio/mp4",
    zip: "application/zip", rar: "application/x-rar-compressed",
    json: "application/json", txt: "text/plain", pdf: "application/pdf",
    jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png",
  } as Record<string, string>)[ext] ?? "application/octet-stream";
}

// Build an href that mirrors the URL the client actually used.
// davRoot is the normalized mount prefix (e.g. "", "/files", "/whatever").
function davHref(davRoot: string, vPath: string, isDir: boolean): string {
  const trail = isDir ? "/" : "";
  if (!vPath) return davRoot + "/" + trail;
  return `${davRoot}/${encodePath(vPath)}${trail}`;
}

interface PropEntry {
  href: string;
  isDir: boolean;
  name: string;
  size?: number;
  mtime?: number | null;
}

function propResponse({ href, isDir, name, size, mtime }: PropEntry): string {
  const lm  = mtime ? unixToRfc(mtime) : new Date().toUTCString();
  const crd = mtime ? unixToIso(mtime) : new Date().toISOString();
  return `
  <D:response>
    <D:href>${xe(href)}</D:href>
    <D:propstat>
      <D:prop>
        <D:displayname>${xe(name)}</D:displayname>
        ${isDir ? "<D:resourcetype><D:collection/></D:resourcetype>" : "<D:resourcetype/>"}
        ${!isDir && size != null ? `<D:getcontentlength>${size}</D:getcontentlength>` : ""}
        <D:getcontenttype>${xe(isDir ? "httpd/unix-directory" : guessMime(name))}</D:getcontenttype>
        <D:getlastmodified>${xe(lm)}</D:getlastmodified>
        <D:creationdate>${xe(crd)}</D:creationdate>
      </D:prop>
      <D:status>HTTP/1.1 200 OK</D:status>
    </D:propstat>
  </D:response>`;
}

function multistatus(parts: string[]): string {
  return `<?xml version="1.0" encoding="utf-8"?>\n<D:multistatus xmlns:D="DAV:">${parts.join("")}\n</D:multistatus>`;
}

const DAV_XML_HEADERS = {
  "Content-Type": "application/xml; charset=utf-8",
  "DAV": "1, 2",
  "MS-Author-Via": "DAV",
};

// davRoot: normalized mount prefix without trailing slash ("" = root, "/files", "/whatever")
export async function PROPFIND(
  baseUrl: string,
  vPath: string,
  depth: string,
  davRoot: string,
): Promise<Response> {
  // Try path as a directory
  const index = await fetchIndex(baseUrl, vPath);
  if (index) {
    const selfName = vPath ? vPath.split("/").pop()! : "";
    const parts: string[] = [
      propResponse({ href: davHref(davRoot, vPath, true), isDir: true, name: selfName || "/", mtime: null }),
    ];

    if (depth !== "0") {
      for (const dir of index.dirs ?? []) {
        const cp = vPath ? `${vPath}/${dir}` : dir;
        parts.push(propResponse({ href: davHref(davRoot, cp, true), isDir: true, name: dir, mtime: null }));
      }
      for (const file of index.files ?? []) {
        const cp = vPath ? `${vPath}/${file.name}` : file.name;
        parts.push(propResponse({ href: davHref(davRoot, cp, false), isDir: false, name: file.name, size: file.size, mtime: file.mtime }));
      }
    }

    return new Response(multistatus(parts), { status: 207, headers: DAV_XML_HEADERS });
  }

  // Try path as a file — look up in parent index
  const segs = vPath.split("/");
  const fileName = segs.pop()!;
  const parentPath = segs.join("/");
  const parentIndex = await fetchIndex(baseUrl, parentPath);

  if (parentIndex) {
    const f = parentIndex.files?.find(f => f.name === fileName);
    if (f) {
      const parts = [propResponse({ href: davHref(davRoot, vPath, false), isDir: false, name: f.name, size: f.size, mtime: f.mtime })];
      return new Response(multistatus(parts), { status: 207, headers: DAV_XML_HEADERS });
    }
  }

  return new Response("Not Found", { status: 404 });
}
