import { contentTypeForPath, mediaType, quotePath, WIRE_TEXT_TYPES } from "./content.js";
import { type Failure, invalid } from "./result.js";

// Limits Claude Code 2.1.337 holds a publish to.
export const MANIFEST_MAX = 256;
const TEXT_FILE_MAX = 16 * 1024 * 1024;
const BINARY_FILE_MAX = 15 * 1024 * 1024;
const PUBLISH_MAX = 64 * 1024 * 1024;
export const INLINE_BUDGET = 12 * 1024 * 1024;
export const UPLOAD_BATCH = 15 * 1024 * 1024;

export type PublishFile = {
  /** Published path, e.g. `index.html` (the page) or `assets/app.js`. */
  path: string;
  content: string | Uint8Array;
  /** Defaults from the extension; required for any other. */
  contentType?: string;
};

export type WireFile = {
  path: string;
  contentType: string;
  /** What goes on the wire: the text itself for a text type, base64 for anything else. */
  wire: string;
  /** JSON-encoded size, as the server counts it. */
  wireBytes: number;
  bytes: Uint8Array<ArrayBuffer>;
};

export type ManifestValue =
  | { content: string; contentType: string }
  | { sha256: string; contentType: string }
  | null;

const encoder = new TextEncoder();
// ignoreBOM keeps a leading byte-order mark: the published bytes are exactly the input.
const strictDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const decoder = new TextDecoder("utf-8", { ignoreBOM: true });

/** UTF-8 size of a string without encoding it. */
const utf8Length = (text: string): number => {
  let length = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    const next = text.charCodeAt(i + 1);
    if (code >= 0xd800 && code <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
      length += 4;
      i++;
    } else {
      length += code < 0x80 ? 1 : code < 0x800 ? 2 : 3;
    }
  }
  return length;
};

const sizeOf = (file: PublishFile): number =>
  typeof file.content === "string" ? utf8Length(file.content) : file.content.byteLength;

const base64 = (bytes: Uint8Array): string => {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
};

const textOf = (file: PublishFile): string | null => {
  if (typeof file.content === "string") {
    return file.content;
  }
  try {
    return strictDecoder.decode(file.content);
  } catch {
    return null;
  }
};

export const wireFile = (file: PublishFile): WireFile | Failure => {
  const contentType =
    file.contentType === undefined ? contentTypeForPath(file.path) : mediaType(file.contentType);
  if (contentType === null || contentType === "") {
    return invalid(`${file.path}: no content type for that extension; pass contentType`);
  }
  if (!WIRE_TEXT_TYPES.has(contentType)) {
    if (typeof file.content === "string") {
      return invalid(`${file.path}: ${contentType} is binary; pass its content as bytes`);
    }
    if (file.content.byteLength > BINARY_FILE_MAX) {
      return invalid(`${file.path} is over the 15 MiB limit for a binary file`);
    }
    const bytes = new Uint8Array(file.content);
    return {
      path: file.path,
      contentType,
      wire: base64(bytes),
      wireBytes: Math.ceil(bytes.byteLength / 3) * 4,
      bytes,
    };
  }
  if (sizeOf(file) > TEXT_FILE_MAX) {
    return invalid(`${file.path} is over the 16 MiB limit for a text file`);
  }
  const text = textOf(file);
  // A U+FFFD is almost always text decoded with the wrong encoding (or a lone surrogate).
  if (text === null || text.includes("\uFFFD")) {
    return invalid(
      `${file.path}: ${contentType} must be valid UTF-8 text without U+FFFD replacement characters`,
    );
  }
  const bytes = encoder.encode(text);
  if (decoder.decode(bytes) !== text) {
    return invalid(`${file.path} holds an unpaired surrogate`);
  }
  return {
    path: file.path,
    contentType,
    wire: text,
    wireBytes: encoder.encode(JSON.stringify(text)).byteLength - 2,
    bytes,
  };
};

/** The files checked and encoded, page first; or why they can't be published. */
export const wireFiles = (
  files: readonly PublishFile[],
  removals: readonly string[],
): WireFile[] | Failure => {
  const seen = new Set<string>();
  for (const path of [...files.map((file) => file.path), ...removals]) {
    if (quotePath(path) === null) {
      return invalid(`${JSON.stringify(path)} is not a clean relative path`);
    }
    if (path.startsWith("_")) {
      return invalid(`${path}: paths starting with "_" are reserved by the artifact service`);
    }
    if (seen.has(path)) {
      return invalid(`${path} is listed more than once`);
    }
    seen.add(path);
  }
  if (removals.includes("index.html")) {
    return invalid("index.html is the page itself and can't be removed");
  }
  if (files.reduce((sum, file) => sum + sizeOf(file), 0) > PUBLISH_MAX) {
    return invalid("one publish sends at most 64 MiB; publish the rest in another update");
  }
  const encoded: WireFile[] = [];
  for (const file of files) {
    const wired = wireFile(file);
    if ("reason" in wired) {
      return wired;
    }
    encoded.push(wired);
  }
  const isPage = (file: WireFile): boolean => file.path === "index.html";
  return [...encoded.filter(isPage), ...encoded.filter((file) => !isPage(file))];
};

export const chunk = <T>(items: readonly T[], size: number): T[][] => {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    out.push(items.slice(i, i + size));
  }
  return out.length === 0 ? [[]] : out;
};

/** Upload batches of at most `max` wire bytes each (a bigger file goes alone). */
export const batchByBytes = (files: readonly WireFile[], max: number): WireFile[][] => {
  const batches: WireFile[][] = [];
  let current: WireFile[] = [];
  let size = 0;
  for (const file of files) {
    if (current.length > 0 && size + file.wireBytes > max) {
      batches.push(current);
      current = [];
      size = 0;
    }
    current.push(file);
    size += file.wireBytes;
  }
  if (current.length > 0) {
    batches.push(current);
  }
  return batches;
};
