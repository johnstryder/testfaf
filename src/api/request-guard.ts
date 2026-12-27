/**
 * Checks that stop a web page from driving a server that has no token.
 *
 * - `Origin`: a page on another site can POST to 127.0.0.1, and the browser names that site here.
 * - `Host`: with DNS rebinding the page's own name resolves to 127.0.0.1, so its requests are
 *   same-origin and a GET has no `Origin`. The browser still sends the attacker's name as `Host`.
 *
 * With a token neither check is needed on /v0: the page does not know it.
 */
import * as Net from "node:net";
import type { TestfafConfigData } from "../config.ts";
import { isOriginAllowed, type RequestHeaders } from "./mcp-protocol.ts";

/** `example.com:80` to its lower-case name and port; IPv6 loses its brackets. */
const splitHost = (host: string): { readonly name: string; readonly port: string } => {
  const m = /^(\[[^\]]*\]|[^:]*)(?::(\d*))?$/.exec(host.trim().toLowerCase());
  if (!m) return { name: host.trim().toLowerCase(), port: "" };
  return { name: m[1]!.replace(/^\[|\]$/g, "").replace(/\.$/, ""), port: m[2] ?? "" };
};

/**
 * Loopback names and any IP address are allowed (rebinding needs a DNS name), plus the name the
 * server was told to listen on and TESTFAF_ALLOWED_HOSTS (`name`, `name:port`, or "*").
 */
export const isHostAllowed = (
  host: string | undefined,
  cfg: Pick<TestfafConfigData, "host" | "allowedHosts">,
): boolean => {
  // Browsers always send Host; only bare HTTP/1.0 clients leave it out.
  if (host === undefined) return true;
  const { name, port } = splitHost(host);
  if (name === "localhost" || name.endsWith(".localhost") || Net.isIP(name) !== 0) return true;
  return [cfg.host, ...cfg.allowedHosts].some((entry) => {
    if (entry === "*") return true;
    const allowed = splitHost(entry);
    return allowed.name === name && (allowed.port === "" || allowed.port === port);
  });
};

/** Why a request to a server without a token is refused, or null to let it in. */
export const refusal = (
  headers: RequestHeaders,
  cfg: Pick<TestfafConfigData, "host" | "allowedHosts" | "mcpAllowedOrigins">,
): string | null => {
  if (!isHostAllowed(headers.host, cfg)) {
    return "Host not allowed; add it to TESTFAF_ALLOWED_HOSTS or set TESTFAF_API_TOKEN";
  }
  if (!isOriginAllowed(headers.origin, cfg.mcpAllowedOrigins)) {
    return "Origin not allowed; add it to TESTFAF_MCP_ALLOWED_ORIGINS";
  }
  return null;
};
