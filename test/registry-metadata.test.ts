import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import pkg from "../package.json";
import plugin from "../.claude-plugin/plugin.json";
import server from "../server.json";
import { SERVER_INFO } from "../src/api/mcp-protocol.ts";
import { RunnerKind } from "../src/schema.ts";
import { GRAPH_RUNNERS } from "../src/services/graph.ts";
import { REPORTS_TESTS } from "../src/services/test-report.ts";

const read = (file: string) => readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
/** The runners named in the first match of `pattern`, sorted. */
const named = (file: string, pattern: RegExp) => read(file).match(pattern)?.[1]?.split(/, | and /).sort();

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

  test("the docs an agent reads name the runners the code supports", () => {
    const reporting = [...REPORTS_TESTS].sort();
    expect(named("skills/testfaf/SKILL.md", /`failedTests` names the failures \(([^)]+)\)/)).toEqual(reporting);
    expect(named("AGENT.md", /start from `failedTests` \(ids like [^;]+; ([^)]+)\)/)).toEqual(reporting);
    expect(named("skills/testfaf/SKILL.md", /Only ([^.]+) are narrowed/)).toEqual([...GRAPH_RUNNERS].sort());
  });

  test("every stated runner count is the real one", () => {
    for (const file of ["README.md", "SUPPORT.md", "CHANGELOG.md"]) {
      const counts = [...read(file).matchAll(/\b(\d+) runners\b/g)].map((m) => Number(m[1]));
      expect(counts.length, file).toBeGreaterThan(0);
      expect(new Set(counts), file).toEqual(new Set([RunnerKind.literals.length]));
    }
  });
});
