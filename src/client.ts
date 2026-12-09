import { readConfig, writeConfig } from "./config.js";
import { activeProfile, authorizationHeader, CONFLUENCE_LOGIN_HINT, LOGIN_HINT, profileFlagValue, requireCredentials, type Credentials, type Product } from "./credentials.js";
import { axiError, AxiError } from "./errors.js";
import { arr, obj, str } from "./render.js";
import { VERSION } from "./version.js";

const GATEWAY = "https://api.atlassian.com";
const DEFAULT_TIMEOUT_MS = 30_000;

export type Query = Record<string, string | number | readonly string[] | undefined>;

export interface RequestOptions {
  method?: "GET" | "POST" | "PUT" | "DELETE";
  query?: Query;
  body?: unknown;
  timeoutMs?: number;
  /** Supply credentials/site explicitly (used by `auth login` before storing). */
  credentials?: Credentials;
  cloudId?: string;
}

/** Accept `acme`, `acme.atlassian.net` or a full URL; return the bare host. */
export function normalizeSite(raw: string): string {
  const host = raw.trim().replace(/^https?:\/\//, "").replace(/\/.*$/, "").toLowerCase();
  const full = host.includes(".") ? host : `${host}.atlassian.net`;
  if (!/^[a-z0-9][a-z0-9-]*\.(atlassian\.net|jira\.com)$/.test(full)) {
    throw axiError(`invalid Atlassian site '${raw}' - expected <name>.atlassian.net`, "VALIDATION_ERROR");
  }
  return full;
}

/** Public, unauthenticated lookup of a site's cloud id. */
export async function fetchCloudId(site: string): Promise<string> {
  let response: Response;
  try {
    response = await fetch(`https://${site}/_edge/tenant_info`, {
      headers: { Accept: "application/json", "User-Agent": `atl-axi/${VERSION}` },
      signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
    });
  } catch {
    throw axiError(`could not reach ${site}`, "NETWORK", ["Check the site name and the network connection"]);
  }
  const cloudId = response.ok ? str(obj(await response.json().catch(() => ({})))["cloudId"]) : "";
  if (!cloudId) throw axiError(`${site} is not a Jira Cloud site`, "SITE_REQUIRED", ["Check the site name (<name>.atlassian.net)"]);
  return cloudId;
}

/**
 * Scoped API tokens only work through the api.atlassian.com gateway, so every
 * request goes there. Resolution: -p profile, JIRA_CLOUD_ID, ATLASSIAN_SITE, the selected profile, then the cached env site.
 */
export async function resolveCloudId(): Promise<string> {
  const flagged = profileFlagValue() ? activeProfile() : undefined;
  if (flagged?.profile.cloudId) return flagged.profile.cloudId;
  const envId = process.env["JIRA_CLOUD_ID"];
  if (envId) return envId;
  const config = readConfig();
  const envSite = process.env["ATLASSIAN_SITE"];
  if (envSite) {
    const site = normalizeSite(envSite);
    if (config.site === site && config.cloudId) return config.cloudId;
    const cloudId = await fetchCloudId(site);
    if (!config.site) {
      try {
        writeConfig({ ...config, site, cloudId });
      } catch {
        // caching the id is an optimisation only
      }
    }
    return cloudId;
  }
  const selected = activeProfile();
  if (selected?.profile.cloudId) return selected.profile.cloudId;
  if (config.cloudId) return config.cloudId;
  throw axiError("no Atlassian site configured", "SITE_REQUIRED", [
    LOGIN_HINT,
    "Or set ATLASSIAN_SITE=<site>.atlassian.net (or JIRA_CLOUD_ID) in the environment",
  ]);
}

export type { Product };

/** Confluence paths all start with /wiki/ (v2 /wiki/api/v2, v1 /wiki/rest/api). */
export function productFor(path: string): Product {
  return /^\/wiki\//.test(path) ? "confluence" : "jira";
}

export function apiBase(cloudId: string, product: Product = "jira"): string {
  const override = process.env["ATL_AXI_API_BASE"];
  if (override) {
    const url = new URL(override);
    const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
    // The Authorization header goes wherever this points - never plain HTTP to a remote host.
    if (url.protocol !== "https:" && !local) throw axiError("ATL_AXI_API_BASE must use https", "VALIDATION_ERROR");
    return override.replace(/\/+$/, "");
  }
  // Jira and Confluence share the site's cloud id; only the gateway prefix differs.
  return `${GATEWAY}/ex/${product}/${encodeURIComponent(cloudId)}`;
}

function buildUrl(base: string, path: string, query?: Query): URL {
  const url = /^https?:\/\//.test(path) ? new URL(path) : new URL(`${base}${path.startsWith("/") ? "" : "/"}${path}`);
  // Only ever send credentials to the configured API base.
  if (url.origin !== new URL(base).origin || !url.pathname.startsWith(new URL(base).pathname)) {
    throw axiError(`refusing to send credentials to ${url.origin}${url.pathname}`, "API_ERROR");
  }
  for (const [key, value] of Object.entries(query ?? {})) {
    if (value === undefined) continue;
    if (typeof value === "string" || typeof value === "number") url.searchParams.set(key, String(value));
    else for (const item of value) url.searchParams.append(key, item);
  }
  return url;
}

/** Jira: `errorMessages[]` plus a field-keyed `errors` map. Confluence v2: `errors[{title,detail}]`; v1: `message`. */
export function apiMessage(bodyText: string): string {
  try {
    const parsed = obj(JSON.parse(bodyText));
    const messages = arr(parsed["errorMessages"]).map(str).filter(Boolean);
    const fields = Array.isArray(parsed["errors"])
      ? parsed["errors"].map(obj).map((e) => [str(e["title"]), str(e["detail"])].filter(Boolean).join(" - "))
      : Object.entries(obj(parsed["errors"])).map(([k, v]) => `${k} - ${str(v)}`);
    const single = str(parsed["message"]);
    return [...messages, ...fields, single].filter(Boolean).join("; ").slice(0, 400);
  } catch {
    return "";
  }
}

/** Scoped tokens answer 401 (not 403) for a missing scope; name the likely one. */
export function scopeHint(path: string, method: string): string {
  if (path.includes("/wiki/")) return confluenceScope(path, method);
  if (path.includes("/rest/agile/")) return "read:board-scope:jira-software, read:sprint:jira-software";
  if (/\/rest\/api\/3\/(myself|user)/.test(path)) return "read:jira-user";
  return method === "GET" ? "read:jira-work" : "write:jira-work";
}

/** Granular Confluence scopes (the v1 endpoints also accept the classic ones named second). */
function confluenceScope(path: string, method: string): string {
  if (path.includes("/wiki/rest/api/search")) return "search:confluence (or read:content-details:confluence)";
  if (path.includes("/label")) return method === "GET" ? "read:page:confluence" : "write:label:confluence + read:label:confluence (or write:confluence-content)";
  if (path.includes("comments")) return method === "GET" ? "read:comment:confluence" : "write:comment:confluence";
  if (path.includes("/direct-children")) return "read:hierarchical-content:confluence";
  if (path.includes("/spaces")) return "read:space:confluence";
  if (method === "DELETE") return "delete:page:confluence";
  return method === "GET" ? "read:page:confluence" : "write:page:confluence";
}

function errorForStatus(status: number, bodyText: string, method: string, path: string): AxiError {
  const message = apiMessage(bodyText);
  const suffix = message ? `: ${message}` : "";
  const name = NAMES[productFor(apiPath(path))];
  switch (status) {
    case 400:
      return axiError(`${name} rejected the request${suffix}`, "VALIDATION_ERROR");
    case 401:
      return axiError(`Atlassian rejected the credentials for this endpoint${suffix}`, "AUTH_REQUIRED", [
        `A scoped token is likely missing the scope ${scopeHint(path, method)} - otherwise the token is invalid or expired`,
        ...(name === "Confluence" ? ["A scoped token covers one app: Confluence needs its own token - " + CONFLUENCE_LOGIN_HINT.replace(/^Run /, "run ")] : []),
        "Run `atl-axi auth status` to check the configured account",
      ]);
    case 403:
      return axiError(`access denied${suffix}`, "FORBIDDEN", [
        `You may lack the ${name} permission for this, or the token lacks ${scopeHint(path, method)}`,
      ]);
    case 404:
      return axiError(`not found${suffix}`, "NOT_FOUND", [
        name === "Jira" ? "Check the issue key or id; issues you cannot browse also return 404" : "Check the page or space; content you cannot view also returns 404",
      ]);
    case 409:
      return axiError(`conflict${suffix}`, "CONFLICT");
    case 429:
      return axiError("Atlassian API rate limit reached", "RATE_LIMITED", ["Wait a minute before retrying"]);
    default:
      return axiError(`${name} API error ${status}${suffix}`, "API_ERROR");
  }
}

const NAMES: Record<Product, string> = { jira: "Jira", confluence: "Confluence" };

/** The API path below the gateway prefix (`/ex/<product>/<cloudId>`), for hints. */
function apiPath(pathname: string): string {
  return pathname.replace(/^\/ex\/[a-z]+\/[^/]+/, "");
}

/** A request to Jira (`/rest/...`) or Confluence (`/wiki/...`), picked by the path. */
export async function atlassianJson(path: string, options: RequestOptions = {}): Promise<unknown> {
  const method = options.method ?? "GET";
  const product = productFor(path);
  const name = NAMES[product];
  const credentials = options.credentials ?? (await requireCredentials(product));
  const base = apiBase(options.cloudId ?? (await resolveCloudId()), product);
  const url = buildUrl(base, path, options.query);
  const headers: Record<string, string> = {
    Accept: "application/json",
    Authorization: authorizationHeader(credentials),
    "User-Agent": `atl-axi/${VERSION}`,
  };
  if (options.body !== undefined) headers["Content-Type"] = "application/json";

  let response: Response;
  try {
    response = await fetch(url, {
      method,
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      signal: AbortSignal.timeout(options.timeoutMs ?? DEFAULT_TIMEOUT_MS),
    });
  } catch (error) {
    const timedOut = error instanceof Error && error.name === "TimeoutError";
    throw axiError(timedOut ? `${name} API request timed out` : `could not reach the ${name} API`, "NETWORK", [
      "Check the network connection and retry",
    ]);
  }
  const text = await response.text().catch(() => "");
  if (!response.ok) throw errorForStatus(response.status, text, method, url.pathname);
  if (response.status === 204 || text.trim() === "") return {};
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw axiError(`${name} API returned a non-JSON response`, "API_ERROR");
  }
}

export const jiraJson = atlassianJson;
