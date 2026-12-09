import { atlassianJson, type Query, type RequestOptions } from "./client.js";
import { axiError, usageError } from "./errors.js";
import { arr, dig, obj, str, type Obj } from "./render.js";

export const V2 = "/wiki/api/v2";
export const V1 = "/wiki/rest/api";

export function wikiJson(path: string, options: RequestOptions = {}): Promise<unknown> {
  return atlassianJson(path, options);
}

/**
 * A page id from an id or a page URL (`/pages/<id>/...`, `/pages/edit-v2/<id>`, `?pageId=<id>`).
 * Tiny links (`/wiki/x/...`) need the server to resolve them.
 */
export function pageId(raw: string | undefined, label = "page"): string {
  const value = (raw ?? "").trim();
  if (/^\d+$/.test(value)) return value;
  const match = value.match(/\/pages\/(?:edit-v2\/|edit\/)?(\d+)(?:[/?#]|$)/) ?? value.match(/[?&]pageId=(\d+)/);
  if (match) return match[1]!;
  if (/\/wiki\/x\//.test(value)) {
    throw usageError(`cannot resolve the short link '${value}' - open it and copy the full page URL (or the page id)`);
  }
  throw usageError(`invalid ${label} '${value}' - expected a page id or a page URL`);
}

/** Ids print as numbers: TOON quotes numeric-looking strings. */
export function idOut(id: string): number | string {
  return /^\d{1,15}$/.test(id) ? Number(id) : id;
}

export function spaceKey(raw: string | undefined): string {
  const key = (raw ?? "").trim();
  if (!/^~?[A-Za-z0-9_-]+$/.test(key)) throw usageError(`invalid space key '${raw ?? ""}' - expected e.g. ENG`);
  return key;
}

export interface Space {
  id: string;
  key: string;
  name: string;
  type: string;
  homepageId: string;
}

function toSpace(raw: unknown): Space {
  const s = obj(raw);
  return { id: str(s["id"]), key: str(s["key"]), name: str(s["name"]), type: str(s["type"]), homepageId: str(s["homepageId"]) };
}

export async function spaceByKey(key: string): Promise<Space> {
  const found = arr(obj(await wikiJson(`${V2}/spaces`, { query: { keys: key, limit: 1 } }))["results"])[0];
  if (!found) throw axiError(`no space '${key}' visible to this token`, "NOT_FOUND", ["Run `atl-axi space list` for the spaces you can see"]);
  return toSpace(found);
}

export async function spaceById(id: string): Promise<Space | undefined> {
  if (!id) return undefined;
  return toSpace(await wikiJson(`${V2}/spaces/${encodeURIComponent(id)}`).catch(() => undefined));
}

/** Rows of a v2 list across cursor pages, up to `max`; `more` when the API still has some. */
export async function listAll(path: string, query: Query, max: number): Promise<{ rows: Obj[]; more: boolean }> {
  const rows: Obj[] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = obj(await wikiJson(path, { query: { ...query, limit: Math.min(250, max - rows.length), cursor } }));
    rows.push(...arr(page["results"]).map(obj));
    const next = str(dig(page, "_links", "next"));
    // `next` is relative to the site, not the gateway: only its cursor is reused.
    cursor = next ? (new URL(next, "https://x.invalid").searchParams.get("cursor") ?? undefined) : undefined;
    if (!cursor) return { rows, more: false };
    if (rows.length >= max) return { rows, more: true };
  }
}

/** One page of a v2 list plus whether the cursor says there is more. */
export async function listV2(path: string, query: Query, limit: number): Promise<{ rows: Obj[]; more: boolean }> {
  const page = obj(await wikiJson(path, { query: { ...query, limit } }));
  return { rows: arr(page["results"]).map(obj), more: Boolean(str(dig(page, "_links", "next"))) };
}

export interface Page {
  id: string;
  title: string;
  status: string;
  spaceId: string;
  parentId: string;
  version: number;
  updated: string;
  adf: Obj;
}

/** The ADF body arrives as a JSON string under body.atlas_doc_format.value. */
export function parseAdf(value: unknown): Obj {
  if (typeof value !== "string" || value === "") return { type: "doc", version: 1, content: [] };
  try {
    return obj(JSON.parse(value));
  } catch {
    return { type: "doc", version: 1, content: [] };
  }
}

export function toPage(raw: unknown): Page {
  const p = obj(raw);
  return {
    id: str(p["id"]),
    title: str(p["title"]),
    status: str(p["status"]),
    spaceId: str(p["spaceId"]),
    parentId: str(p["parentId"]),
    version: Number(dig(p, "version", "number") ?? 0),
    updated: str(dig(p, "version", "createdAt")),
    adf: parseAdf(dig(p, "body", "atlas_doc_format", "value")),
  };
}

export async function fetchPage(id: string, query: Query = {}): Promise<Page & { raw: Obj }> {
  const raw = obj(await wikiJson(`${V2}/pages/${id}`, { query: { "body-format": "atlas_doc_format", ...query } }));
  return { ...toPage(raw), raw };
}

export function adfBody(adf: Obj): { representation: "atlas_doc_format"; value: string } {
  return { representation: "atlas_doc_format", value: JSON.stringify(adf) };
}

// Nodes and marks the Markdown-style text form writes back unchanged; anything else is lost on a --body replace.
const ROUND_TRIP_NODES = new Set(["doc", "paragraph", "text", "hardBreak", "heading", "bulletList", "orderedList", "listItem", "codeBlock", "blockquote", "rule", "inlineCard"]);
const ROUND_TRIP_MARKS = new Set(["strong", "code", "link"]);

/** Node and mark types a text replace would drop or flatten, e.g. tables, macros, panels, italics. */
export function lossyNodes(adf: unknown): string[] {
  const found = new Set<string>();
  const walk = (raw: unknown): void => {
    const node = obj(raw);
    const type = str(node["type"]);
    if (type && !ROUND_TRIP_NODES.has(type)) found.add(type);
    for (const mark of arr(node["marks"]).map(obj)) {
      if (!ROUND_TRIP_MARKS.has(str(mark["type"]))) found.add(`${str(mark["type"])} mark`);
      // The text form only recreates http(s) links.
      else if (mark["type"] === "link" && !/^https?:\/\//.test(str(dig(mark, "attrs", "href")))) found.add("non-http link");
    }
    arr(node["content"]).forEach(walk);
  };
  walk(adf);
  return [...found].sort();
}

/** Compare documents ignoring the ids and layout attributes Confluence adds on save. */
export function sameAdf(a: unknown, b: unknown): boolean {
  const norm = (raw: unknown): unknown => {
    if (Array.isArray(raw)) return raw.map(norm);
    if (raw === null || typeof raw !== "object") return raw;
    const out: Obj = {};
    for (const [k, v] of Object.entries(raw as Obj).sort(([x], [y]) => x.localeCompare(y))) {
      if (k === "localId" || k === "version") continue;
      if (k === "attrs" && Object.keys(obj(v)).every((a) => a === "localId")) continue;
      out[k] = norm(v);
    }
    return out;
  };
  return JSON.stringify(norm(a)) === JSON.stringify(norm(b));
}
