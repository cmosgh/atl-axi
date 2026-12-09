import { adfToText, textToAdf } from "../adf.js";
import { bool, closestOption, expectPositionals, flag, flags, intFlag, parseArgs, type ParsedArgs } from "../args.js";
import {
  adfBody,
  fetchPage,
  idOut,
  listAll,
  listV2,
  lossyNodes,
  pageId,
  parseAdf,
  sameAdf,
  spaceById,
  spaceByKey,
  spaceKey,
  toPage,
  V1,
  V2,
  wikiJson,
  type Page,
} from "../confluence.js";
import { AxiError, axiError, usageError } from "../errors.js";
import { arr, block, countLine, dig, fenced, helpBlock, isJsonMode, num, obj, out, relTime, str, truncate, type Obj } from "../render.js";
import { readAdf, readText } from "../text-input.js";

export const PAGE_HELP = `usage: atl-axi page <subcommand> [args] [flags]
Confluence pages. <page> is a page id or a page URL.
subcommands[9]:
  view <page>, search <text-or-CQL>, list --space <KEY>, create, edit <page>, comments <page>, comment <page>, delete <page>, labels <page>
flags{view}:
  --full (whole body)
flags{search}:
  --space <KEY>, --limit <1-50> (default 20). Plain words search page text and titles; a query with an operator (=, ~, in) is sent as CQL
flags{list}:
  --space <KEY> (required), --title <exact title>, --limit <1-100> (default 25; newest first)
flags{create}:
  --space <KEY> --title <text> (required), --body[-file] <text|path|-> | --body-adf <path|->, --parent <page>
flags{edit}:
  --title <text>, --body[-file] | --body-adf <path|-> (replace the body), --append[-file] <text|path|-> (add to the end), --message <version note>, --add-label, --remove-label (repeatable), --force (replace a body holding content the text form drops)
flags{comments}:
  --limit <1-50> (default 10)
flags{comment}:
  --body <text> | --body-file <path|->
flags{delete}:
  --confirm (moves the page to the trash; without it only a preview)
notes:
  bodies are Markdown-style: # headings, - and 1. lists, \`\`\` fences, > quotes, \`code\`, **bold**, [text](url). --body-adf takes exact ADF JSON
  --body replaces the whole page: tables, macros, panels, italics and other content the text form cannot express are refused unless --force; use --append or --body-adf to keep them
examples[7]:
  atl-axi page view 123456
  atl-axi page search "deploy checklist" --space ENG
  atl-axi page search 'type = page AND label = runbook'
  atl-axi page create --space ENG --title "Release notes 2.4" --body-file notes.md --parent 123456
  atl-axi page edit 123456 --append "- Rolled out to eu-west"
  atl-axi page comment 123456 --body "Updated the rollback step"
  atl-axi page labels 123456
`;

const SUBCOMMANDS = ["view", "search", "list", "create", "edit", "comments", "comment", "delete", "labels"] as const;
const SYNONYMS: Record<string, (typeof SUBCOMMANDS)[number]> = { new: "create", add: "create", show: "view", get: "view", update: "edit", find: "search", remove: "delete" };
const BODY_LIMIT = 4_000;
const COMMENT_LIMIT = 1_500;
const CHILDREN_SHOWN = 20;
const COMMENTS_COUNTED = 50;
const LABELS_MAX = 1_000;
const RECENT_COMMENTS = 20;

export async function pageCommand(args: string[]): Promise<string> {
  const [sub, ...rest] = args;
  switch (sub as (typeof SUBCOMMANDS)[number]) {
    case "view":
      return pageView(rest);
    case "search":
      return pageSearch(rest);
    case "list":
      return pageList(rest);
    case "create":
      return pageCreate(rest);
    case "edit":
      return pageEdit(rest);
    case "comments":
      return pageComments(rest);
    case "comment":
      return pageComment(rest);
    case "delete":
      return pageDelete(rest);
    case "labels":
      return pageLabels(rest);
  }
  const meant = sub ? (SYNONYMS[sub.toLowerCase()] ?? closestOption(sub, SUBCOMMANDS)) : undefined;
  throw usageError(sub ? `unknown page subcommand '${sub}'` : "missing page subcommand", [
    ...(meant ? [`Did you mean \`atl-axi page ${meant}\`?`] : []),
    `subcommands: ${SUBCOMMANDS.join(", ")}`,
    "Run `atl-axi page --help` for flags",
  ]);
}

function labelNames(raw: Obj): string[] {
  return arr(dig(raw, "labels", "results")).map((l) => str(obj(l)["name"])).filter(Boolean);
}

async function pageView(args: string[]): Promise<string> {
  const command = "atl-axi page view";
  const parsed = parseArgs(args, [{ name: "--full", boolean: true }], command);
  const [raw] = expectPositionals(parsed, 1, `${command} <page> [--full]`);
  const id = pageId(raw);

  const page = await fetchPage(id, { "include-labels": "true" });
  const [space, parent, children, comments] = await Promise.all([
    spaceById(page.spaceId),
    page.parentId ? wikiJson(`${V2}/pages/${page.parentId}`).then(toPage).catch(() => undefined) : Promise.resolve(undefined),
    listV2(`${V2}/pages/${id}/direct-children`, {}, CHILDREN_SHOWN).catch(() => ({ rows: [], more: false })),
    listV2(`${V2}/pages/${id}/footer-comments`, {}, COMMENTS_COUNTED).catch(() => ({ rows: [], more: false })),
  ]);

  const labels = labelNames(page.raw);
  const summary: Obj = {
    id: idOut(id),
    title: page.title,
    space: space?.key || page.spaceId || "unknown",
    ...(page.status !== "current" ? { status: page.status } : {}),
    version: page.version,
    updated: relTime(page.updated),
    parent: parent ? `${parent.id} ${parent.title}` : page.parentId || "none",
    labels: labels.length > 0 ? labels.join("; ") : "none",
    comments: countLine(comments.rows.length, undefined, comments.more),
  };
  // direct-children also returns folders, whiteboards and databases; only pages are readable here.
  const childRows = children.rows.filter((c) => !c["type"] || c["type"] === "page").map((c) => ({ id: idOut(str(c["id"])), title: str(c["title"]) }));
  if (childRows.length > 0) summary["children"] = childRows;

  const text = adfToText(page.adf);
  const body = bool(parsed, "--full") ? { text, truncated: false } : truncate(text, BODY_LIMIT);
  const help: string[] = [];
  if (body.truncated) help.push(`Run \`atl-axi page view ${id} --full\` for the whole body`);
  if (children.more) help.push(`More children: \`atl-axi page search 'parent = ${id}'\``);
  if (comments.rows.length > 0) help.push(`Run \`atl-axi page comments ${id}\` to read them`);
  const lossy = lossyNodes(page.adf);
  if (lossy.length > 0) help.push(`The body holds content the text form flattens (${lossy.slice(0, 5).join("; ")}): edit with --append or --body-adf`);
  return out(block({ page: summary }), text ? fenced("body", body.text) : block({ body: "empty" }), helpBlock(help));
}

/** Plain words become a text search; anything that looks like CQL is passed through. */
export function toCql(query: string, space: string | undefined): string {
  const cql = /(\s(=|!=|~|!~|>|<|>=|<=)\s|\s(in|not in)\s*\(|\b(type|space|label|title|text|parent|ancestor|creator|lastmodified|created)\s*(=|~|!=|in\b))/i.test(query)
    ? query
    : `siteSearch ~ "${query.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}" AND type = page`;
  return space ? `(${cql}) AND space = "${space}"` : cql;
}

async function pageSearch(args: string[]): Promise<string> {
  const command = "atl-axi page search";
  const parsed = parseArgs(args, [{ name: "--space" }, { name: "--limit" }], command);
  const [query] = expectPositionals(parsed, 1, `${command} <text-or-CQL> [--space KEY]`);
  const space = flag(parsed, "--space") === undefined ? undefined : spaceKey(flag(parsed, "--space"));
  const limit = intFlag(parsed, "--limit", 20, { min: 1, max: 50 });
  const cql = toCql(query!, space);

  const result = obj(await wikiJson(`${V1}/search`, { query: { cql, limit } }));
  const rows = arr(result["results"])
    .map(obj)
    .map((r) => {
      const content = obj(r["content"]);
      return {
        id: idOut(str(content["id"])) || "-",
        title: str(content["title"]) || str(r["title"]).replace(/@@@(end)?hl@@@/g, ""),
        type: str(content["type"]) || str(r["entityType"]),
        space: str(dig(r, "resultGlobalContainer", "title")) || "-",
        updated: relTime(r["lastModified"]),
      };
    });
  if (rows.length === 0) return out(block({ cql, pages: "0 results" }), helpBlock(["Try fewer words, or a CQL query such as `title ~ \"deploy\"`"]));
  const total = num(result["totalSize"]);
  return out(
    block({ cql, count: countLine(rows.length, total, Boolean(str(dig(result, "_links", "next")))), pages: rows }),
    helpBlock(["Run `atl-axi page view <id>` to read one"]),
  );
}

async function pageList(args: string[]): Promise<string> {
  const command = "atl-axi page list";
  const parsed = parseArgs(args, [{ name: "--space" }, { name: "--title" }, { name: "--limit" }], command);
  expectPositionals(parsed, 0, `${command} --space <KEY> [--title <text>]`);
  const key = spaceKey(flag(parsed, "--space") ?? missing("--space", `${command} --space <KEY>`));
  const limit = intFlag(parsed, "--limit", 25, { min: 1, max: 100 });
  const space = await spaceByKey(key);
  const { rows, more } = await listV2(`${V2}/pages`, { "space-id": space.id, sort: "-modified-date", title: flag(parsed, "--title"), status: "current" }, limit);
  if (rows.length === 0) return block({ space: key, pages: flag(parsed, "--title") ? "0 pages with that exact title" : "0 pages" });
  return out(
    block({
      space: key,
      count: countLine(rows.length, undefined, more),
      pages: rows.map((r) => ({ id: idOut(str(r["id"])), title: str(r["title"]), updated: relTime(dig(r, "version", "createdAt")) })),
    }),
    helpBlock(more ? [`Run \`${command} --space ${key} --limit 100\` or \`atl-axi page search <text> --space ${key}\``] : []),
  );
}

function missing(name: string, usage: string): never {
  throw usageError(`${name} is required`, [`usage: ${usage}`]);
}

/** --<name>[-file] as Markdown-style text, or --<name>-adf as exact ADF. */
function bodyInput(parsed: ParsedArgs, name: string, usage: string): Obj | undefined {
  const text = readText(parsed, name, usage);
  const adf = readAdfFlag(parsed, name);
  if (text !== undefined && adf !== undefined) throw usageError(`give only one of ${name}[-file] or ${name}-adf`, [usage]);
  if (adf !== undefined) return adf;
  return text === undefined ? undefined : textToAdf(text);
}

function readAdfFlag(parsed: ParsedArgs, name: string): Obj | undefined {
  if (!parsed.values.has(`${name}-adf`)) return undefined;
  try {
    return readAdf(parsed, name);
  } catch (error) {
    if (error instanceof AxiError) throw usageError(error.message.replace(/\{"type".*$/, '{"type":"doc","version":1,"content":[...]}'), [`Fetch the current one with \`atl-axi api ${V2}/pages/<id> --query body-format=atlas_doc_format --raw\``]);
    throw error;
  }
}

const BODY_SPECS = (name: string) => [{ name }, { name: `${name}-file` }, { name: `${name}-adf` }];

async function pageCreate(args: string[]): Promise<string> {
  const command = "atl-axi page create";
  const usage = `${command} --space <KEY> --title <text> [--body <text> | --body-file <path|->] [--parent <page>]`;
  const parsed = parseArgs(args, [{ name: "--space" }, { name: "--title" }, { name: "--parent" }, ...BODY_SPECS("--body")], command);
  expectPositionals(parsed, 0, usage);
  const key = spaceKey(flag(parsed, "--space") ?? missing("--space", usage));
  const title = (flag(parsed, "--title") ?? missing("--title", usage)).trim();
  const parent = flag(parsed, "--parent") === undefined ? undefined : pageId(flag(parsed, "--parent"), "parent page");
  const adf = bodyInput(parsed, "--body", usage) ?? textToAdf("");

  const space = await spaceByKey(key);
  // Titles are unique per space: an existing page is either this create repeated or a clash.
  const existing = (await listV2(`${V2}/pages`, { "space-id": space.id, title, status: "current" }, 1)).rows[0];
  if (existing) {
    const page = await fetchPage(str(existing["id"]));
    if (sameAdf(page.adf, adf) && (!parent || page.parentId === parent)) {
      return out(block({ page: { id: idOut(page.id), title, space: key, result: "already exists with this body (no-op)" } }), helpBlock([`Run \`atl-axi page view ${page.id}\``]));
    }
    throw axiError(`a page titled '${title}' already exists in ${key} (id ${page.id})`, "CONFLICT", [
      `Run \`atl-axi page edit ${page.id} --body-file <path>\` to change it, or pick another --title`,
    ]);
  }

  const created = toPage(
    await wikiJson(`${V2}/pages`, {
      method: "POST",
      body: { spaceId: space.id, status: "current", title, ...(parent ? { parentId: parent } : {}), body: adfBody(adf) },
    }),
  );
  return out(
    block({ page: { id: idOut(created.id), title: created.title || title, space: key, version: created.version || 1, result: "created" } }),
    helpBlock([`Run \`atl-axi page view ${created.id}\``]),
  );
}

async function pageEdit(args: string[]): Promise<string> {
  const command = "atl-axi page edit";
  const usage = `${command} <page> [--title <text>] [--body-file <path> | --append <text>] [--add-label <l>] [--remove-label <l>]`;
  const parsed = parseArgs(
    args,
    [
      { name: "--title" },
      ...BODY_SPECS("--body"),
      { name: "--append" },
      { name: "--append-file" },
      { name: "--message" },
      { name: "--add-label", repeatable: true },
      { name: "--remove-label", repeatable: true },
      { name: "--force", boolean: true },
    ],
    command,
  );
  const [raw] = expectPositionals(parsed, 1, usage);
  const id = pageId(raw);
  const title = flag(parsed, "--title")?.trim();
  const replace = bodyInput(parsed, "--body", usage);
  const append = readText(parsed, "--append", usage);
  if (replace !== undefined && append !== undefined) throw usageError("give either a --body replacement or --append, not both", [usage]);
  const add = flags(parsed, "--add-label").map(labelName);
  const remove = flags(parsed, "--remove-label").map(labelName);
  const both = add.filter((l) => remove.includes(l));
  if (both.length > 0) throw usageError(`label ${both.join(", ")} is both added and removed`);
  if (title === undefined && replace === undefined && append === undefined && add.length === 0 && remove.length === 0) {
    throw usageError("nothing to change", [usage]);
  }

  const page = await fetchPage(id);
  const changes: string[] = [];
  let adf: Obj | undefined;
  if (replace !== undefined) {
    const lossy = lossyNodes(page.adf);
    if (lossy.length > 0 && !bool(parsed, "--force") && !parsed.values.has("--body-adf")) {
      throw usageError(`the page holds content a text --body would drop or flatten: ${lossy.join(", ")}`, [
        "Use --append to add to it, or --body-adf with the edited ADF",
        `Fetch the ADF with \`atl-axi api ${V2}/pages/${id} --query body-format=atlas_doc_format --raw\``,
        "Add --force to replace it anyway",
      ]);
    }
    if (!sameAdf(page.adf, replace)) adf = replace;
  } else if (append !== undefined) {
    const extra = textToAdf(append).content;
    const existing = arr(page.adf["content"]);
    // The page already ending with this text means a retried append.
    if (extra.length > 0 && !sameAdf(existing.slice(-extra.length), extra)) adf = { ...page.adf, content: [...existing, ...extra] };
    else if (extra.length > 0) changes.push("append already at the end (skipped)");
  }
  const newTitle = title !== undefined && title !== page.title ? title : undefined;
  if (adf) changes.push(append !== undefined ? "body appended" : "body replaced");
  if (newTitle) changes.push("title");

  if (adf || newTitle) {
    await wikiJson(`${V2}/pages/${id}`, {
      method: "PUT",
      body: {
        id,
        status: page.status || "current",
        title: newTitle ?? page.title,
        body: adfBody(adf ?? page.adf),
        version: { number: page.version + 1, ...(flag(parsed, "--message") ? { message: flag(parsed, "--message") } : {}) },
      },
    });
  }

  const current = new Set(add.length > 0 || remove.length > 0 ? (await listAll(`${V2}/pages/${id}/labels`, {}, LABELS_MAX)).rows.map((l) => str(l["name"])) : []);
  const toAdd = add.filter((l) => !current.has(l));
  const toRemove = remove.filter((l) => current.has(l));
  if (toAdd.length > 0) {
    await wikiJson(`${V1}/content/${id}/label`, { method: "POST", body: toAdd.map((name) => ({ prefix: "global", name })) });
    changes.push(`labels +${toAdd.join(" +")}`);
  }
  for (const name of toRemove) await wikiJson(`${V1}/content/${id}/label`, { method: "DELETE", query: { name } });
  if (toRemove.length > 0) changes.push(`labels -${toRemove.join(" -")}`);

  if (changes.every((c) => c.endsWith("(skipped)"))) return block({ page: { id: idOut(id), title: page.title, result: `no changes${changes.length > 0 ? " - the appended text is already at the end" : ""} (no-op)` } });
  return out(
    block({ page: { id: idOut(id), title: newTitle ?? page.title, version: adf || newTitle ? page.version + 1 : page.version, changed: changes.join("; ") } }),
    helpBlock([`Run \`atl-axi page view ${id}\` to check it`]),
  );
}

function labelName(raw: string): string {
  const name = raw.trim().toLowerCase();
  if (!/^[^\s,:;]+$/.test(name)) throw usageError(`invalid label '${raw}' - labels have no spaces, commas, colons or semicolons`);
  return name;
}

async function pageLabels(args: string[]): Promise<string> {
  const command = "atl-axi page labels";
  const [raw] = expectPositionals(parseArgs(args, [], command), 1, `${command} <page>`);
  const id = pageId(raw);
  const { rows, more } = await listAll(`${V2}/pages/${id}/labels`, {}, LABELS_MAX);
  const names = rows.map((l) => str(l["name"])).filter(Boolean);
  return out(
    block({ page: idOut(id), labels: names.length > 0 ? names.join("; ") : "none", ...(more ? { shown: `first ${names.length}` } : {}) }),
    helpBlock([
      ...(more ? [`Run \`atl-axi api ${V2}/pages/${id}/labels --query limit=250\` for the rest`] : []),
      `Run \`atl-axi page edit ${id} --add-label <name>\` or \`--remove-label <name>\``,
    ]),
  );
}

async function pageComments(args: string[]): Promise<string> {
  const command = "atl-axi page comments";
  const parsed = parseArgs(args, [{ name: "--limit" }], command);
  const [raw] = expectPositionals(parsed, 1, `${command} <page> [--limit n]`);
  const id = pageId(raw);
  const limit = intFlag(parsed, "--limit", 10, { min: 1, max: 50 });
  const { rows, more } = await listV2(`${V2}/pages/${id}/footer-comments`, { "body-format": "atlas_doc_format", sort: "-created-date" }, limit);
  if (rows.length === 0) return out(block({ page: idOut(id), comments: "0 comments" }), helpBlock([`Run \`atl-axi page comment ${id} --body <text>\` to add one`]));
  // Newest last, like `issue comments`; `--- <id> <when>` headers are not TOON, so --json gets rows.
  const thread = rows.reverse().map((c) => ({
    id: idOut(str(c["id"])),
    created: relTime(dig(c, "version", "createdAt")),
    body: truncate(adfToText(parseAdf(dig(c, "body", "atlas_doc_format", "value"))), COMMENT_LIMIT).text,
  }));
  const parts = isJsonMode() ? [block({ thread })] : [...thread.map((c) => `--- ${c.id} ${c.created}\n${c.body || "(empty)"}`), "---"];
  return out(
    block({ page: idOut(id), count: countLine(rows.length, undefined, more) }),
    ...parts,
    helpBlock(more ? [`Run \`${command} ${id} --limit 50\` for older ones`] : []),
  );
}

async function pageComment(args: string[]): Promise<string> {
  const command = "atl-axi page comment";
  const usage = `${command} <page> --body <text> | --body-file <path|->`;
  const parsed = parseArgs(args, [{ name: "--body" }, { name: "--body-file" }], command);
  const [raw] = expectPositionals(parsed, 1, usage);
  const id = pageId(raw);
  const text = readText(parsed, "--body", usage);
  if (text === undefined || text.trim() === "") throw usageError("--body or --body-file is required", [usage]);
  // Duplicate guard: an identical recent comment means a retried command.
  const recent = await listV2(`${V2}/pages/${id}/footer-comments`, { "body-format": "atlas_doc_format", sort: "-created-date" }, RECENT_COMMENTS);
  const dup = recent.rows.find((c) => adfToText(parseAdf(dig(c, "body", "atlas_doc_format", "value"))).trim() === text.trim());
  if (dup) return block({ comment: { id: idOut(str(dup["id"])), page: idOut(id), result: "identical comment already posted (no-op)" } });
  const created = obj(await wikiJson(`${V2}/footer-comments`, { method: "POST", body: { pageId: id, body: adfBody(textToAdf(text)) } }));
  return block({ comment: { id: idOut(str(created["id"])), page: idOut(id), result: "added" } });
}

async function pageDelete(args: string[]): Promise<string> {
  const command = "atl-axi page delete";
  const parsed = parseArgs(args, [{ name: "--confirm", boolean: true }], command);
  const [raw] = expectPositionals(parsed, 1, `${command} <page> [--confirm]`);
  const id = pageId(raw);
  let page: Page;
  try {
    page = toPage(await wikiJson(`${V2}/pages/${id}`));
  } catch (error) {
    if (error instanceof AxiError && error.code === "NOT_FOUND") return block({ page: { id: idOut(id), result: "not found - already deleted or not visible (no-op)" } });
    throw error;
  }
  if (page.status === "trashed") return block({ page: { id: idOut(id), title: page.title, result: "already in the trash (no-op)" } });
  if (!bool(parsed, "--confirm")) {
    return out(
      block({ delete_preview: { id: idOut(id), title: page.title, result: "NOT executed - add --confirm to move it to the trash" } }),
      helpBlock([`Run \`${command} ${id} --confirm\``]),
    );
  }
  await wikiJson(`${V2}/pages/${id}`, { method: "DELETE" });
  return block({ page: { id: idOut(id), title: page.title, result: "moved to the trash (restore it from the space's trash)" } });
}
