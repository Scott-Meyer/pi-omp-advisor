import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

// src/primary-session.ts is the extension's only writer into the person's
// session: it knows when Pi can take a write (not mid-/compact, not mid-/tree)
// and holds it otherwise. A write anywhere else skips that and can start a run
// mid-compaction or land on the branch the person is leaving.
const src = fileURLToPath(new URL("../src", import.meta.url));
const WRITER = "primary-session.ts";
const SESSION_WRITE = /\.\s*(sendMessage|sendUserMessage|appendEntry)\s*\(/;

function sources(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sources(path);
    return entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts") ? [path] : [];
  });
}

test("only src/primary-session.ts writes into the primary session", () => {
  const offenders = sources(src).flatMap(path => {
    if (relative(src, path) === WRITER) return [];
    return readFileSync(path, "utf8").split("\n").flatMap((line, index) =>
      SESSION_WRITE.test(line) && !line.trim().startsWith("//") && !line.trim().startsWith("*")
        ? [`${relative(src, path)}:${index + 1}: ${line.trim()}`]
        : []);
  });
  assert.deepEqual(offenders, [], "route these through PrimarySession instead");
});
