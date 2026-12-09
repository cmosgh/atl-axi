import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { lossyNodes, pageId, sameAdf } from "../src/confluence.js";
import { toCql } from "../src/commands/page.js";
import { doc, mockApi, run, useTestEnv, type Call } from "./helpers.js";

beforeEach(() => useTestEnv());
afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env["ATLASSIAN_CONFLUENCE_API_TOKEN"];
});

const V2 = "/wiki/api/v2";
const SPACE = { id: "9001", key: "ENG", name: "Engineering", type: "global", homepageId: "100" };
const adfValue = (d: unknown): { atlas_doc_format: { value: string; representation: string } } => ({
  atlas_doc_format: { value: JSON.stringify(d), representation: "atlas_doc_format" },
});
const page = (id: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  id,
  title: "Deploy checklist",
  status: "current",
  spaceId: SPACE.id,
  parentId: "100",
  version: { number: 4, createdAt: new Date(Date.now() - 86_400_000).toISOString() },
  body: adfValue(doc("Run the smoke tests first.")),
  ...extra,
});
const TABLE_DOC = {
  type: "doc",
  version: 1,
  content: [{ type: "table", content: [{ type: "tableRow", content: [{ type: "tableCell", content: [{ type: "paragraph", content: [{ type: "text", text: "a" }] }] }] }] }],
};
const bodyOf = (call: Call): unknown => JSON.parse((call.body as { body: { value: string } }).body.value);

describe("confluence helpers", () => {
  it("reads page ids from ids and page URLs", () => {
    expect(pageId("123")).toBe("123");
    expect(pageId("https://acme.atlassian.net/wiki/spaces/ENG/pages/4567/Deploy+checklist")).toBe("4567");
    expect(pageId("https://acme.atlassian.net/wiki/spaces/ENG/pages/edit-v2/4567")).toBe("4567");
    expect(pageId("https://acme.atlassian.net/wiki/pages/viewpage.action?pageId=4567")).toBe("4567");
    expect(() => pageId("https://acme.atlassian.net/wiki/x/AbCd")).toThrow("short link");
    expect(() => pageId("ENG-1")).toThrow("expected a page id");
  });

  it("passes CQL through and turns words into a text search", () => {
    expect(toCql("deploy checklist", undefined)).toBe('siteSearch ~ "deploy checklist" AND type = page');
    expect(toCql('say "hi"', "ENG")).toBe('(siteSearch ~ "say \\"hi\\"" AND type = page) AND space = "ENG"');
    expect(toCql("label = runbook", undefined)).toBe("label = runbook");
    expect(toCql('title ~ "deploy"', undefined)).toBe('title ~ "deploy"');
  });

  it("names content a text replace would lose and ignores Confluence's local ids", () => {
    expect(lossyNodes(doc("plain"))).toEqual([]);
    expect(lossyNodes(TABLE_DOC)).toEqual(["table", "tableCell", "tableRow"]);
    expect(lossyNodes({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "x", marks: [{ type: "em" }] }] }] })).toEqual(["em mark"]);
    const link = (href: string) => ({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "x", marks: [{ type: "link", attrs: { href } }] }] }] });
    expect(lossyNodes(link("https://example.test"))).toEqual([]);
    expect(lossyNodes(link("mailto:a@example.test"))).toEqual(["non-http link"]);
    const saved = { type: "doc", version: 1, content: [{ type: "paragraph", attrs: { localId: "abc" }, content: [{ type: "text", text: "x" }] }] };
    expect(sameAdf(saved, doc("x"))).toBe(true);
    expect(sameAdf(saved, doc("y"))).toBe(false);
    const heading = (attrs: object) => ({ type: "doc", version: 1, content: [{ type: "heading", attrs, content: [{ type: "text", text: "T" }] }] });
    expect(sameAdf(heading({ level: 2, localId: "z" }), heading({ level: 2 }))).toBe(true);
    expect(sameAdf(heading({ level: 2 }), heading({ level: 3 }))).toBe(false);
  });
});

describe("page view", () => {
  it("shows the page, its space, parent, children and the body as text through the Confluence gateway", async () => {
    const { calls } = mockApi([
      { path: `${V2}/pages/4567`, json: page("4567", { labels: { results: [{ name: "runbook" }] } }) },
      { path: `${V2}/spaces/${SPACE.id}`, json: SPACE },
      { path: `${V2}/pages/100`, json: page("100", { title: "Operations", parentId: null }) },
      { path: `${V2}/pages/4567/direct-children`, json: { results: [{ id: "4600", title: "Rollback", type: "page" }, { id: "4601", title: "Board", type: "whiteboard" }], _links: {} } },
      { path: `${V2}/pages/4567/footer-comments`, json: { results: [{ id: "1" }, { id: "2" }], _links: {} } },
    ]);
    const { stdout, exitCode } = await run("page", "view", "https://acme.atlassian.net/wiki/spaces/ENG/pages/4567/Deploy");
    expect(exitCode).toBe(0);
    expect(calls[0]!.url.pathname).toBe(`/ex/confluence/test-cloud${V2}/pages/4567`);
    expect(calls[0]!.url.searchParams.get("body-format")).toBe("atlas_doc_format");
    expect(stdout).toContain("space: ENG");
    expect(stdout).toContain("version: 4");
    expect(stdout).toContain("parent: 100 Operations");
    expect(stdout).toContain("labels: runbook");
    expect(stdout).toContain("comments: 2");
    expect(stdout).toContain("4600,Rollback");
    expect(stdout).not.toContain("Board");
    expect(stdout).toContain("---\nRun the smoke tests first.\n---");
  });

  it("renders macros and flags content the text form flattens", async () => {
    const body = { type: "doc", version: 1, content: [{ type: "extension", attrs: { extensionKey: "toc" } }, { type: "paragraph", content: [{ type: "text", text: "Intro" }] }] };
    mockApi([
      { path: `${V2}/pages/4567`, json: page("4567", { body: adfValue(body), parentId: null }) },
      { path: `${V2}/spaces/${SPACE.id}`, json: SPACE },
      { path: `${V2}/pages/4567/direct-children`, json: { results: [] } },
      { path: `${V2}/pages/4567/footer-comments`, json: { results: [] } },
    ]);
    const { stdout } = await run("page", "view", "4567");
    expect(stdout).toContain("[macro: toc]\n\nIntro");
    expect(stdout).toContain("edit with --append or --body-adf");
  });

  it("uses the Confluence token when one is set and names it on a 401", async () => {
    process.env["ATLASSIAN_CONFLUENCE_API_TOKEN"] = "wiki-token";
    const { calls } = mockApi([{ path: `${V2}/pages/4567`, status: 401, json: { errors: [{ status: 401, code: "UNAUTHORIZED", title: "scope does not match" }] } }]);
    const { stdout, exitCode } = await run("page", "view", "4567");
    expect(exitCode).toBe(1);
    const auth = Buffer.from(calls[0]!.headers["Authorization"]!.replace("Basic ", ""), "base64").toString();
    expect(auth).toBe("robin@example.test:wiki-token");
    expect(stdout).toContain("read:page:confluence");
    expect(stdout).toContain("scope does not match");
    expect(stdout).toContain("auth login --confluence");
  });
});

describe("page search and list", () => {
  it("searches by CQL and lists results", async () => {
    const { calls } = mockApi([
      {
        path: "/wiki/rest/api/search",
        json: {
          results: [{ content: { id: "4567", type: "page", title: "Deploy checklist" }, resultGlobalContainer: { title: "Engineering" }, lastModified: new Date().toISOString() }],
          totalSize: 1,
          _links: {},
        },
      },
    ]);
    const { stdout } = await run("page", "search", "deploy", "--space", "ENG");
    expect(calls[0]!.url.searchParams.get("cql")).toBe('(siteSearch ~ "deploy" AND type = page) AND space = "ENG"');
    expect(stdout).toContain("pages[1]{id,title,type,space,updated}:");
    expect(stdout).toContain("4567,Deploy checklist,page,Engineering,just now");
  });

  it("lists a space's pages newest first", async () => {
    const { calls } = mockApi([
      { path: `${V2}/spaces`, json: { results: [SPACE] } },
      { path: `${V2}/pages`, json: { results: [page("4567")], _links: { next: "/wiki/api/v2/pages?cursor=x" } } },
    ]);
    const { stdout } = await run("page", "list", "--space", "ENG", "--limit", "1");
    expect(calls[0]!.url.searchParams.get("keys")).toBe("ENG");
    expect(calls[1]!.url.searchParams.get("sort")).toBe("-modified-date");
    expect(calls[1]!.url.searchParams.get("space-id")).toBe(SPACE.id);
    expect(stdout).toContain("count: 1+ (more available)");
  });

  it("needs --space before any request", async () => {
    const { calls } = mockApi([]);
    expect((await run("page", "list")).exitCode).toBe(2);
    expect(calls).toHaveLength(0);
  });
});

describe("page create", () => {
  it("creates a page with an ADF body under a parent", async () => {
    const { calls } = mockApi([
      { path: `${V2}/spaces`, json: { results: [SPACE] } },
      { path: `${V2}/pages`, json: { results: [] } },
      { method: "POST", path: `${V2}/pages`, json: { id: "5000", title: "Release notes", version: { number: 1 } } },
    ]);
    const { stdout, exitCode } = await run("page", "create", "--space", "ENG", "--title", "Release notes", "--body", "# Changes\n\n- **faster** sync", "--parent", "4567");
    expect(exitCode).toBe(0);
    const post = calls.find((c) => c.method === "POST")!;
    expect(post.body).toMatchObject({ spaceId: SPACE.id, title: "Release notes", parentId: "4567", status: "current" });
    expect(bodyOf(post)).toMatchObject({ type: "doc", content: [{ type: "heading" }, { type: "bulletList" }] });
    expect(stdout).toContain("result: created");
  });

  it("is a no-op when the same page exists and a conflict when the body differs", async () => {
    const routes = (text: string) => [
      { path: `${V2}/spaces`, json: { results: [SPACE] } },
      { path: `${V2}/pages`, json: { results: [{ id: "4567", title: "Deploy checklist" }] } },
      { path: `${V2}/pages/4567`, json: page("4567", { body: adfValue(doc(text)) }) },
    ];
    let mock = mockApi(routes("Same text"));
    const same = await run("page", "create", "--space", "ENG", "--title", "Deploy checklist", "--body", "Same text");
    expect(same.stdout).toContain("(no-op)");
    expect(mock.calls.some((c) => c.method === "POST")).toBe(false);
    mock = mockApi(routes("Other text"));
    const clash = await run("page", "create", "--space", "ENG", "--title", "Deploy checklist", "--body", "Same text");
    expect(clash.exitCode).not.toBe(0);
    expect(clash.stdout).toContain("code: CONFLICT");
    expect(mock.calls.some((c) => c.method === "POST")).toBe(false);
  });
});

describe("page edit", () => {
  it("appends to the body and bumps the version", async () => {
    const { calls } = mockApi([
      { path: `${V2}/pages/4567`, json: page("4567", { body: adfValue(TABLE_DOC) }) },
      { method: "PUT", path: `${V2}/pages/4567`, json: {} },
    ]);
    const { stdout } = await run("page", "edit", "4567", "--append", "Done.", "--message", "status");
    const put = calls.find((c) => c.method === "PUT")!;
    expect(put.body).toMatchObject({ id: "4567", title: "Deploy checklist", status: "current", version: { number: 5, message: "status" } });
    const content = (bodyOf(put) as { content: Array<{ type: string }> }).content;
    expect(content.map((n) => n.type)).toEqual(["table", "paragraph"]);
    expect(stdout).toContain("changed: body appended");
  });

  it("does not append the same text twice", async () => {
    const { calls } = mockApi([{ path: `${V2}/pages/4567`, json: page("4567", { body: adfValue({ type: "doc", version: 1, content: [...TABLE_DOC.content, { type: "paragraph", attrs: { localId: "q" }, content: [{ type: "text", text: "Done." }] }] }) }) }]);
    const { stdout } = await run("page", "edit", "4567", "--append", "Done.");
    expect(stdout).toContain("already at the end (no-op)");
    expect(calls.some((c) => c.method === "PUT")).toBe(false);
  });

  it("refuses a text replace that would drop a table unless --force", async () => {
    const { calls } = mockApi([
      { path: `${V2}/pages/4567`, json: page("4567", { body: adfValue(TABLE_DOC) }) },
      { method: "PUT", path: `${V2}/pages/4567`, json: {} },
    ]);
    const refused = await run("page", "edit", "4567", "--body", "New text");
    expect(refused.exitCode).toBe(2);
    expect(refused.stdout).toContain("table");
    expect(calls.some((c) => c.method === "PUT")).toBe(false);
    expect((await run("page", "edit", "4567", "--body", "New text", "--force")).exitCode).toBe(0);
    expect(calls.some((c) => c.method === "PUT")).toBe(true);
  });

  it("is a no-op for an unchanged body and title, and changes labels through v1", async () => {
    const { calls } = mockApi([
      { path: `${V2}/pages/4567`, json: page("4567") },
      { path: `${V2}/pages/4567/labels`, json: { results: [{ name: "old" }], _links: {} } },
      { method: "POST", path: "/wiki/rest/api/content/4567/label", json: {} },
      { method: "DELETE", path: "/wiki/rest/api/content/4567/label", status: 204 },
    ]);
    const same = await run("page", "edit", "4567", "--body", "Run the smoke tests first.", "--title", "Deploy checklist");
    expect(same.stdout).toContain("(no-op)");
    const labels = await run("page", "edit", "4567", "--add-label", "Runbook", "--add-label", "old", "--remove-label", "missing");
    expect(labels.stdout).toContain("labels +runbook");
    expect(calls.filter((c) => c.method === "PUT")).toHaveLength(0);
    expect(calls.find((c) => c.method === "POST")!.body).toEqual([{ prefix: "global", name: "runbook" }]);
    expect(calls.some((c) => c.method === "DELETE")).toBe(false);
    await run("page", "edit", "4567", "--remove-label", "old");
    expect(calls.find((c) => c.method === "DELETE")!.url.searchParams.get("name")).toBe("old");
  });
});

describe("page comments, delete, space", () => {
  it("adds a footer comment as ADF", async () => {
    const { calls } = mockApi([
      { path: `${V2}/pages/4567/footer-comments`, json: { results: [{ id: "70", body: adfValue(doc("Earlier note")) }] } },
      { method: "POST", path: `${V2}/footer-comments`, json: { id: "77" } },
    ]);
    const { stdout } = await run("page", "comment", "4567", "--body", "Looks good");
    expect(calls.find((c) => c.method === "POST")!.body).toMatchObject({ pageId: "4567", body: { representation: "atlas_doc_format" } });
    expect(stdout).toContain("id: 77\n");
  });

  it("does not post a comment identical to a recent one", async () => {
    const { calls } = mockApi([{ path: `${V2}/pages/4567/footer-comments`, json: { results: [{ id: "70", body: adfValue(doc("Looks good")) }] } }]);
    const { stdout } = await run("page", "comment", "4567", "--body", "Looks good\n");
    expect(stdout).toContain("(no-op)");
    expect(calls.some((c) => c.method === "POST")).toBe(false);
  });

  it("prints comments as a thread with one top-level key under --json", async () => {
    mockApi([
      { path: `${V2}/pages/4567/footer-comments`, json: { results: [{ id: "2", body: adfValue(doc("second")) }, { id: "1", body: adfValue(doc("first")) }] } },
    ]);
    const parsed = JSON.parse((await run("page", "comments", "4567", "--json")).stdout) as { thread: Array<{ id: number; body: string }> };
    expect(parsed.thread.map((c) => [c.id, c.body])).toEqual([[1, "first"], [2, "second"]]);
  });

  it("reads comments newest last", async () => {
    mockApi([
      {
        path: `${V2}/pages/4567/footer-comments`,
        json: { results: [{ id: "2", body: adfValue(doc("second")) }, { id: "1", body: adfValue(doc("first")) }] },
      },
    ]);
    const { stdout } = await run("page", "comments", "4567");
    expect(stdout.indexOf("first")).toBeLessThan(stdout.indexOf("second"));
  });

  it("previews a delete and trashes it with --confirm", async () => {
    const { calls } = mockApi([
      { path: `${V2}/pages/4567`, json: page("4567") },
      { method: "DELETE", path: `${V2}/pages/4567`, status: 204 },
    ]);
    expect((await run("page", "delete", "4567")).stdout).toContain("NOT executed");
    expect(calls.some((c) => c.method === "DELETE")).toBe(false);
    expect((await run("page", "delete", "4567", "--confirm")).stdout).toContain("moved to the trash");
    expect(calls.some((c) => c.method === "DELETE")).toBe(true);
  });

  it("lists spaces filtered by name and shows a space's top-level pages", async () => {
    mockApi([
      { path: `${V2}/spaces`, json: { results: [SPACE, { id: "2", key: "HR", name: "People", type: "global" }] } },
      { path: `${V2}/spaces/${SPACE.id}/pages`, json: { results: [page("100", { title: "Home" })] } },
    ]);
    const list = await run("space", "list", "--search", "engin");
    expect(list.stdout).toContain("ENG,Engineering,global");
    expect(list.stdout).not.toContain("HR");
    const view = await run("space", "view", "ENG");
    expect(view.stdout).toContain("100,Home");
  });

  it("follows the cursor when a search needs more spaces, and says when it stopped", async () => {
    const { calls } = mockApi([
      {
        path: `${V2}/spaces`,
        reply: (call) =>
          call.url.searchParams.get("cursor") === "c2"
            ? { json: { results: [{ id: "3", key: "LATE", name: "Late space", type: "global" }], _links: {} } }
            : { json: { results: [SPACE], _links: { next: "/wiki/api/v2/spaces?cursor=c2&limit=250" } } },
      },
    ]);
    const { stdout } = await run("space", "list", "--search", "late");
    expect(stdout).toContain("LATE,Late space,global");
    expect(calls).toHaveLength(2);
  });

  it("lists every label across cursor pages", async () => {
    mockApi([
      {
        path: `${V2}/pages/4567/labels`,
        reply: (call) =>
          call.url.searchParams.get("cursor") ? { json: { results: [{ name: "b" }], _links: {} } } : { json: { results: [{ name: "a" }], _links: { next: "/wiki/api/v2/pages/4567/labels?cursor=n" } } },
      },
    ]);
    expect((await run("page", "labels", "4567")).stdout).toContain("labels: a; b");
  });

  it("authenticates Confluence from ATLASSIAN_CONFLUENCE_API_TOKEN alone", async () => {
    delete process.env["ATLASSIAN_API_TOKEN"];
    process.env["ATLASSIAN_CONFLUENCE_API_TOKEN"] = "wiki-only";
    const { calls } = mockApi([{ path: `${V2}/pages/4567/labels`, json: { results: [] } }]);
    expect((await run("page", "labels", "4567")).exitCode).toBe(0);
    expect(Buffer.from(calls[0]!.headers["Authorization"]!.replace("Basic ", ""), "base64").toString()).toBe("robin@example.test:wiki-only");
  });

  it("routes /wiki/ api paths to the Confluence gateway", async () => {
    const { calls } = mockApi([{ path: `${V2}/pages/4567/attachments`, json: { results: [] } }]);
    expect((await run("api", `${V2}/pages/4567/attachments`)).exitCode).toBe(0);
    expect(calls[0]!.url.pathname).toBe(`/ex/confluence/test-cloud${V2}/pages/4567/attachments`);
    const { calls: escape } = mockApi([]);
    await run("api", "/wiki/../../jira/test-cloud/rest/api/3/myself");
    expect(escape).toHaveLength(0);
  });
});
