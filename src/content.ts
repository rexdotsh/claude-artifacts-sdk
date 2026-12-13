import { stringField } from "./guards.js";

/** Content types the server takes as a raw UTF-8 string; any other goes base64 (Claude Code 2.1.337). */
export const WIRE_TEXT_TYPES: ReadonlySet<string> = new Set([
  "text/html",
  "text/css",
  "text/plain",
  "text/markdown",
  "text/csv",
  "text/javascript",
  "application/javascript",
  "application/json",
  "application/manifest+json",
  "application/xml",
  "text/xml",
  "image/svg+xml",
]);

const EXTENSION_TYPES: Readonly<Record<string, string>> = {
  html: "text/html",
  css: "text/css",
  js: "text/javascript",
  mjs: "text/javascript",
  json: "application/json",
  map: "application/json",
  geojson: "application/json",
  webmanifest: "application/manifest+json",
  txt: "text/plain",
  md: "text/markdown",
  csv: "text/csv",
  xml: "application/xml",
  svg: "image/svg+xml",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  ico: "image/vnd.microsoft.icon",
  woff: "font/woff",
  woff2: "font/woff2",
  ttf: "font/ttf",
  otf: "font/otf",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  ogg: "audio/ogg",
  mp4: "video/mp4",
  webm: "video/webm",
  pdf: "application/pdf",
  wasm: "application/wasm",
};

export const mediaType = (contentType: string): string =>
  (contentType.split(";", 1)[0] ?? "").trim().toLowerCase();

/** The content type Claude Code assigns a path's extension, or null for any other. */
export const contentTypeForPath = (path: string): string | null => {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  return dot === -1 ? null : stringField(EXTENSION_TYPES, name.slice(dot + 1).toLowerCase());
};

/** Whether a media type is text, so a read returns it as a string. */
export const isTextContentType = (contentType: string): boolean =>
  WIRE_TEXT_TYPES.has(contentType) ||
  contentType.startsWith("text/") ||
  contentType.endsWith("+json") ||
  contentType.endsWith("+xml");

const encoder = new TextEncoder();

export const sha256Hex = async (bytes: Uint8Array<ArrayBuffer>): Promise<string> =>
  Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");

const hasUnsafeChar = (part: string): boolean => {
  for (let i = 0; i < part.length; i++) {
    const code = part.charCodeAt(i);
    if (code < 0x20 || code === 0x7f || part[i] === "\\" || part[i] === "%") {
      return true;
    }
  }
  return false;
};

/** A published path as URL path segments, or null if it isn't a clean relative path. */
export const quotePath = (path: string): string | null => {
  if (path === "" || encoder.encode(path).byteLength > 512) {
    return null;
  }
  const parts = path.split("/");
  if (parts.some((part) => part === "" || part === "." || part === ".." || hasUnsafeChar(part))) {
    return null;
  }
  try {
    return parts.map(encodeURIComponent).join("/");
  } catch {
    // encodeURIComponent throws on a lone surrogate.
    return null;
  }
};

const RUNTIME_RE = /<!-- frame-runtime -->[\s\S]*?<!-- \/frame-runtime -->/;
const COMMENTS_OPEN = '<script type="application/json" id="__frame_comments__">';
const SCRIPT_CLOSE = "</script>";

const stripCommentsTrailer = (html: string): string => {
  const trimmed = html.replace(/[ \t\r\n]+$/, "");
  if (!trimmed.endsWith(SCRIPT_CLOSE)) {
    return html;
  }
  const head = trimmed.slice(0, -SCRIPT_CLOSE.length);
  const start = head.lastIndexOf(COMMENTS_OPEN);
  const json = head.slice(start + COMMENTS_OPEN.length);
  if (start === -1 || json.includes("<")) {
    return html;
  }
  let payload: unknown;
  try {
    payload = JSON.parse(json);
  } catch {
    return html;
  }
  const signed =
    typeof payload === "object" &&
    payload !== null &&
    "mac" in payload &&
    typeof payload.mac === "string" &&
    payload.mac !== "" &&
    Object.hasOwn(payload, "payload");
  if (!signed) {
    return html;
  }
  const page = head.slice(0, start);
  return page.endsWith("\n") ? page.slice(0, -1) : page;
};

/** A page's source recovered from its served copy: no frame runtime, no comments trailer. */
export const stripServedPage = (html: string): string =>
  stripCommentsTrailer(html.replace(RUNTIME_RE, ""));
