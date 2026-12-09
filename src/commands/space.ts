import { expectPositionals, flag, intFlag, parseArgs } from "../args.js";
import { idOut, listAll, listV2, spaceByKey, spaceKey, V2 } from "../confluence.js";
import { usageError } from "../errors.js";
import { block, countLine, dig, helpBlock, out, relTime, str } from "../render.js";

export const SPACE_HELP = `usage: atl-axi space <list|view> [args] [flags]
Confluence spaces.
subcommands[2]:
  list, view <KEY> (the space and its top-level pages)
flags{list}:
  --search <text> (key or name contains), --type <global|personal>, --limit <1-250> (default 50)
examples[2]:
  atl-axi space list --search eng
  atl-axi space view ENG
`;

const SEARCHED = 1_000;

export async function spaceCommand(args: string[]): Promise<string> {
  const [sub, ...rest] = args;
  if (sub === "view") return spaceView(rest);
  if (sub !== "list") throw usageError(sub ? `unknown space subcommand '${sub}'` : "missing space subcommand", ["subcommands: list, view"]);
  const command = "atl-axi space list";
  const parsed = parseArgs(rest, [{ name: "--search" }, { name: "--type" }, { name: "--limit" }], command);
  expectPositionals(parsed, 0, `${command} [--search <text>]`);
  const limit = intFlag(parsed, "--limit", 50, { min: 1, max: 250 });
  const type = flag(parsed, "--type")?.toLowerCase();
  if (type !== undefined && type !== "global" && type !== "personal") throw usageError(`invalid --type '${type}'`, ["valid values: global, personal"]);
  const search = flag(parsed, "--search")?.toLowerCase();

  // v2 has no text filter: a search reads up to SEARCHED spaces and filters here.
  const { rows, more } = search ? await listAll(`${V2}/spaces`, { type, status: "current", sort: "key" }, SEARCHED) : await listV2(`${V2}/spaces`, { type, status: "current", sort: "key" }, limit);
  const matched = rows
    .map((s) => ({ key: str(s["key"]), name: str(s["name"]), type: str(s["type"]) }))
    .filter((s) => !search || s.key.toLowerCase().includes(search) || s.name.toLowerCase().includes(search));
  const shown = matched.slice(0, limit);
  const partial = search && more ? `among the first ${rows.length} spaces` : "";
  if (shown.length === 0) {
    return out(
      block({ spaces: search ? `0 spaces matching '${search}'${partial ? ` ${partial}` : ""}` : "0 spaces visible to this token" }),
      helpBlock(partial ? ["Run `atl-axi page search <text>` to find pages across all spaces"] : []),
    );
  }
  return out(
    block({ count: countLine(shown.length, more ? undefined : matched.length, more || matched.length > shown.length), spaces: shown }),
    helpBlock([...(partial ? [`Matched ${partial}; more spaces exist`] : []), "Run `atl-axi space view <KEY>` for its top-level pages"]),
  );
}

async function spaceView(args: string[]): Promise<string> {
  const command = "atl-axi space view";
  const [raw] = expectPositionals(parseArgs(args, [], command), 1, `${command} <KEY>`);
  const space = await spaceByKey(spaceKey(raw));
  const { rows, more } = await listV2(`${V2}/spaces/${space.id}/pages`, { depth: "root", status: "current", sort: "title" }, 50);
  const pages = rows.map((p) => ({ id: idOut(str(p["id"])), title: str(p["title"]), updated: relTime(dig(p, "version", "createdAt")) }));
  return out(
    block({
      space: { key: space.key, name: space.name, type: space.type, homepage: space.homepageId ? idOut(space.homepageId) : "none" },
      ...(pages.length > 0 ? { count: countLine(pages.length, undefined, more), pages } : { pages: "0 top-level pages" }),
    }),
    helpBlock([`Run \`atl-axi page list --space ${space.key}\` for recently changed pages`, "Run `atl-axi page view <id>` to read one"]),
  );
}
