import { describe, expect, test } from "bun:test";
import pkg from "../package.json";
import plugin from "../.claude-plugin/plugin.json";
import server from "../server.json";
import { SERVER_INFO } from "../src/api/mcp-protocol.ts";

describe("registry metadata", () => {
  test("every published version matches package.json", () => {
    expect({
      server: server.version,
      npm: server.packages[0]!.version,
      plugin: plugin.version,
      mcp: SERVER_INFO.version as string,
    }).toEqual({ server: pkg.version, npm: pkg.version, plugin: pkg.version, mcp: pkg.version });
  });

  test("the MCP registry can tie server.json to the npm package", () => {
    expect(pkg.mcpName).toBe(server.name);
    expect(server.packages[0]!.identifier).toBe(pkg.name);
    expect(server.description.length).toBeLessThanOrEqual(100);
  });
});
