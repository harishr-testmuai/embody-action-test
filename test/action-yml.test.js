// The runner reads action.yml with a stricter parser than most YAML libraries, and evaluates
// ${{ }} even inside descriptions. Both have broken the action on GitHub while passing locally.
import fs from "node:fs";
import { describe, expect, it } from "vitest";

const lines = fs.readFileSync(new URL("../action.yml", import.meta.url), "utf8").split("\n");

describe("action.yml", () => {
  it("has no unquoted description containing ': ' (a mapping inside a plain value)", () => {
    const bad = lines
      .map((line, i) => [i + 1, line])
      .filter(([, line]) => /^\s+description: [^"']/.test(line) && line.replace(/^\s+description: /, "").includes(": "));
    expect(bad).toEqual([]);
  });

  it("uses ${{ }} only in defaults, never in descriptions", () => {
    const bad = lines.map((line, i) => [i + 1, line]).filter(([, line]) => line.includes("${{") && !/^\s+default: /.test(line));
    expect(bad).toEqual([]);
  });

  it("only uses contexts allowed in action defaults (github, not secrets)", () => {
    const bad = lines.filter((line) => /\$\{\{\s*(secrets|env|vars)\./.test(line));
    expect(bad).toEqual([]);
  });
});
