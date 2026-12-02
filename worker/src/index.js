// Unsplash MCP server as a Cloudflare Worker (remote MCP, Streamable HTTP, stateless JSON responses).
// Port of server.py so it can be added as a custom connector in Claude (claude.ai, desktop, mobile).
//
// Secrets (set in Cloudflare, never in code):
//   UNSPLASH_ACCESS_KEY  - Unsplash "Access Key" from https://unsplash.com/oauth/applications
//   MCP_TOKEN            - long random string; the connector URL is https://<host>/mcp/<MCP_TOKEN>
// Optional plain variable:
//   UTM_SOURCE           - your Unsplash application name, used in the referral links (default "mcp_server")

const API = "https://api.unsplash.com";
const PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const SERVER_INFO = { name: "unsplash-mcp", version: "1.1.0" };
const COLORS = ["black_and_white", "black", "white", "yellow", "orange", "red", "purple", "magenta", "green", "teal", "blue"];
const ORIENTATIONS = ["landscape", "portrait", "squarish"];

const INSTRUCTIONS =
  "Unsplash photo search. Rules from the Unsplash API guidelines: (1) always show the credit line " +
  "(attribution_html on web pages, attribution_text elsewhere) next to the photo; (2) hotlink the returned " +
  "images.unsplash.com URLs, do not re-host them; (3) call track_download once when a photo is actually chosen " +
  "for use (downloaded, inserted in a page or post). Photos are under the Unsplash License: free to use, " +
  "but not to sell unaltered copies or to build a competing photo service.";

const TOOLS = [
  {
    name: "search_photos",
    title: "Search Unsplash photos",
    description:
      "Search Unsplash photos by keyword. Every result carries attribution_text and attribution_html that MUST be shown with the photo.",
    annotations: { readOnlyHint: true, openWorldHint: true },
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: 'Search keywords, e.g. "electrician at work"' },
        page: { type: "integer", minimum: 1, default: 1 },
        per_page: { type: "integer", minimum: 1, maximum: 30, default: 10 },
        order_by: { type: "string", enum: ["relevant", "latest"], default: "relevant" },
        color: { type: "string", enum: COLORS },
        orientation: { type: "string", enum: ORIENTATIONS },
        content_filter: { type: "string", enum: ["low", "high"], default: "high" },
      },
      required: ["query"],
    },
  },
  {
    name: "get_random_photos",
    title: "Random Unsplash photos",
    description: "Get random Unsplash photos, optionally filtered by keyword. Results carry attribution that MUST be shown.",
    annotations: { readOnlyHint: true, openWorldHint: true },
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string" },
        count: { type: "integer", minimum: 1, maximum: 30, default: 1 },
        orientation: { type: "string", enum: ORIENTATIONS },
        content_filter: { type: "string", enum: ["low", "high"], default: "high" },
      },
    },
  },
  {
    name: "get_photo",
    title: "Get one Unsplash photo",
    description: "Get one Unsplash photo by id, with attribution, EXIF, location and tags.",
    annotations: { readOnlyHint: true, openWorldHint: true },
    inputSchema: {
      type: "object",
      properties: { photo_id: { type: "string" } },
      required: ["photo_id"],
    },
  },
  {
    name: "track_download",
    title: "Track Unsplash download",
    description:
      "REQUIRED by Unsplash when a photo is actually chosen for use (downloaded, inserted in a page or post). Call once per chosen photo, not for search results that are only shown. Returns the full resolution download URL.",
    annotations: { readOnlyHint: false, idempotentHint: false, openWorldHint: true },
    inputSchema: {
      type: "object",
      properties: { photo_id: { type: "string" } },
      required: ["photo_id"],
    },
  },
];

class ToolError extends Error {}

function clampInt(v, def, min, max) {
  const n = Number.parseInt(v, 10);
  if (!Number.isFinite(n)) return def;
  return Math.min(Math.max(n, min), max);
}

function pick(v, allowed, def) {
  return allowed.includes(v) ? v : def;
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

function shapePhoto(p, utm) {
  const ref = `utm_source=${encodeURIComponent(utm)}&utm_medium=referral`;
  const user = p.user || {};
  const name = user.name || user.username;
  const userUrl = `https://unsplash.com/@${user.username}?${ref}`;
  const photoUrl = `${p.links?.html}?${ref}`;
  const unsplashUrl = `https://unsplash.com/?${ref}`;
  const out = {
    id: p.id,
    description: p.description ?? null,
    alt_description: p.alt_description ?? null,
    urls: p.urls,
    width: p.width,
    height: p.height,
    color: p.color ?? null,
    blur_hash: p.blur_hash ?? null,
    likes: p.likes,
    photographer_name: name,
    photographer_username: user.username,
    photographer_url: userUrl,
    photo_url: photoUrl,
    attribution_text: `Photo by ${name} on Unsplash`,
    attribution_html: `Photo by <a href="${escapeHtml(userUrl)}">${escapeHtml(name)}</a> on <a href="${escapeHtml(unsplashUrl)}">Unsplash</a>`,
    license: "Unsplash License, https://unsplash.com/license",
  };
  if (p.exif) out.exif = p.exif;
  if (p.location?.name) out.location = p.location.name;
  if (Array.isArray(p.tags)) out.tags = p.tags.map((t) => t.title).filter(Boolean);
  return out;
}

async function unsplash(env, path, params) {
  if (!env.UNSPLASH_ACCESS_KEY) {
    throw new ToolError("The Unsplash Access Key is not set on the server yet (secret UNSPLASH_ACCESS_KEY).");
  }
  const url = new URL(API + path);
  for (const [k, v] of Object.entries(params || {})) if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, String(v));
  const res = await fetch(url, {
    headers: { "Accept-Version": "v1", Authorization: `Client-ID ${env.UNSPLASH_ACCESS_KEY}` },
  });
  if (res.status === 401) throw new ToolError("Unsplash rejected the Access Key (401). Check UNSPLASH_ACCESS_KEY.");
  if (res.status === 403) throw new ToolError("Unsplash rate limit reached (demo apps: 50 requests per hour). Try again later.");
  if (res.status === 404) throw new ToolError("Photo not found.");
  if (!res.ok) throw new ToolError(`Unsplash API error ${res.status}: ${(await res.text()).slice(0, 300)}`);
  return res.json();
}

async function callTool(env, name, a) {
  a = a || {};
  const utm = env.UTM_SOURCE || "mcp_server";
  switch (name) {
    case "search_photos": {
      if (!a.query || !String(a.query).trim()) throw new ToolError("query is required");
      const data = await unsplash(env, "/search/photos", {
        query: String(a.query).slice(0, 200),
        page: clampInt(a.page, 1, 1, 1000),
        per_page: clampInt(a.per_page, 10, 1, 30),
        order_by: pick(a.order_by, ["relevant", "latest"], "relevant"),
        color: pick(a.color, COLORS, undefined),
        orientation: pick(a.orientation, ORIENTATIONS, undefined),
        content_filter: pick(a.content_filter, ["low", "high"], "high"),
      });
      return { total: data.total, total_pages: data.total_pages, photos: data.results.map((p) => shapePhoto(p, utm)) };
    }
    case "get_random_photos": {
      const data = await unsplash(env, "/photos/random", {
        query: a.query ? String(a.query).slice(0, 200) : undefined,
        count: clampInt(a.count, 1, 1, 30),
        orientation: pick(a.orientation, ORIENTATIONS, undefined),
        content_filter: pick(a.content_filter, ["low", "high"], "high"),
      });
      return { photos: (Array.isArray(data) ? data : [data]).map((p) => shapePhoto(p, utm)) };
    }
    case "get_photo": {
      const id = String(a.photo_id || "").trim();
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) throw new ToolError("photo_id is required");
      return shapePhoto(await unsplash(env, `/photos/${id}`), utm);
    }
    case "track_download": {
      const id = String(a.photo_id || "").trim();
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) throw new ToolError("photo_id is required");
      const data = await unsplash(env, `/photos/${id}/download`);
      return { tracked: true, download_url: data.url };
    }
    default:
      throw new ToolError(`Unknown tool: ${name}`);
  }
}

function rpcResult(id, result) {
  return { jsonrpc: "2.0", id, result };
}
function rpcError(id, code, message) {
  return { jsonrpc: "2.0", id: id ?? null, error: { code, message } };
}

async function handleMessage(env, msg) {
  if (!msg || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
    return rpcError(msg?.id, -32600, "Invalid Request");
  }
  const isNotification = msg.id === undefined || msg.id === null;
  if (isNotification) return null;
  const { id, method, params } = msg;
  switch (method) {
    case "initialize": {
      const asked = params?.protocolVersion;
      return rpcResult(id, {
        protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
        instructions: INSTRUCTIONS,
      });
    }
    case "ping":
      return rpcResult(id, {});
    case "tools/list":
      return rpcResult(id, { tools: TOOLS });
    case "tools/call": {
      try {
        const out = await callTool(env, params?.name, params?.arguments);
        return rpcResult(id, { content: [{ type: "text", text: JSON.stringify(out, null, 2) }], structuredContent: out, isError: false });
      } catch (e) {
        const text = e instanceof ToolError ? e.message : "Unexpected server error";
        return rpcResult(id, { content: [{ type: "text", text }], isError: true });
      }
    }
    case "resources/list":
      return rpcResult(id, { resources: [] });
    case "prompts/list":
      return rpcResult(id, { prompts: [] });
    default:
      return rpcError(id, -32601, `Method not found: ${method}`);
  }
}

function timingSafeEqual(a, b) {
  const ea = new TextEncoder().encode(a);
  const eb = new TextEncoder().encode(b);
  if (ea.length !== eb.length) return false;
  let d = 0;
  for (let i = 0; i < ea.length; i++) d |= ea[i] ^ eb[i];
  return d === 0;
}

const json = (body, status = 200, extra = {}) =>
  new Response(body === null ? null : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store", ...extra },
  });

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/" || url.pathname === "/health") {
      return new Response("Unsplash MCP server. Connector URL: /mcp/<token>", { headers: { "content-type": "text/plain" } });
    }
    const m = url.pathname.match(/^\/mcp\/([^/]+)\/?$/);
    if (!m) return new Response("Not found", { status: 404 });
    if (!env.MCP_TOKEN || env.MCP_TOKEN.length < 24 || !timingSafeEqual(m[1], env.MCP_TOKEN)) {
      return new Response("Not found", { status: 404 });
    }
    if (request.method === "GET" || request.method === "DELETE") {
      return new Response("Method not allowed", { status: 405, headers: { allow: "POST" } });
    }
    if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });

    let body;
    try {
      body = await request.json();
    } catch {
      return json(rpcError(null, -32700, "Parse error"), 400);
    }
    if (Array.isArray(body)) {
      const out = (await Promise.all(body.map((b) => handleMessage(env, b)))).filter(Boolean);
      return out.length ? json(out) : new Response(null, { status: 202 });
    }
    const out = await handleMessage(env, body);
    return out ? json(out) : new Response(null, { status: 202 });
  },
};
