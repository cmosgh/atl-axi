# atl-axi - contributor notes for agents

AXI-compliant Atlassian Jira Cloud and Confluence Cloud CLI. Read the AXI principles (https://axi.md) before changing output.

- **Output is the product.** Every stdout byte costs tokens. Default list schemas stay at 3-5 fields; extras go behind `--fields`. Keep numbers as numbers (TOON quotes numeric-looking strings). Avoid commas, colons and double quotes inside literal TOON string values.
- **Handlers return strings** built with `block()` (TOON), `helpBlock()` (one suggestion per line) and `out()` from `src/render.ts`. Free text (descriptions, comments) goes through `fenced(key, text)`: `---` fences in TOON, the string field `key` under `--json`. Never print raw text any other way.
- **Output decodes.** Apart from fences (and `api --raw` JSON), stdout is strict TOON with unique top-level keys; `--json` prints the decoded payload. `run()` in `test/helpers.ts` asserts both for every command a test runs.
- **Every flag is declared.** `parseArgs()` in `src/args.ts` rejects unknown flags with the valid set inline. Validate all input before the first network call; usage errors are `VALIDATION_ERROR` (exit 2).
- **Mutations are idempotent**: pre-check state, report `(no-op)`, exit 0. Edits send only changed fields. Links are read back after creation (Jira's POST ends are counter-intuitive).
- **Scoped tokens**: every request goes through `api.atlassian.com/ex/jira/<cloudId>` or, for `/wiki/` paths, `.../ex/confluence/<cloudId>` (`atlassianJson()` in `src/client.ts`); a 401 usually means a missing scope, and errors name it (`scopeHint()`). A scoped token covers one app: Confluence calls use the profile's Confluence token (`<profile>:confluence` in the keychain) and fall back to the Jira one. Prefer endpoints that work with `read:jira-work`/`write:jira-work` only (JQL over the Agile API, field edits over sprint endpoints).
- **Confluence bodies** are ADF (`atlas_doc_format`, a JSON string in v2). `page edit --body` must refuse to replace content the text form cannot express (`lossyNodes()` in `src/confluence.ts`) unless `--force`; `--append` keeps it.
- **Fields are resolved by name** through the cached catalog (`src/fields.ts`); never hard-code a site's `customfield_*` ids.
- **The home view runs at every session start.** Until atl-axi is configured it must not touch the network or the keychain.
- **Secrets**: tokens come from stdin or env only, live in the OS keychain, and are sent only to the API base (`buildUrl()` in `src/client.ts`).
- `src/version.ts` is a leaf module (node builtins only) for the `--version` fast path.
- Tests: `test/unit.test.ts` (pure logic), `test/commands.test.ts` and `test/confluence.test.ts` (whole CLI via `main()` with a mocked `fetch`). Fixtures are synthetic - never commit real site, project, issue or people names.
- `pnpm run check` must pass. `skills/atl-axi/SKILL.md` is generated: `pnpm run build:skill`.
