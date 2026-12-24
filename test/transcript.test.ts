import assert from "node:assert/strict";
import { test } from "node:test";
import { Transcript } from "../src/nvim/transcript.ts";

const folded = (t: Transcript) => t.tools.map((f) => t.lines.slice(f.first - 1, f.last));

test("messages start where their text starts", () => {
  const t = new Transcript();
  t.showUser("hi\r\nthere");
  t.block("");
  t.append("hello\n\n\n");
  t.showUser([{ type: "text", text: "look" }, { type: "image" }]);
  assert.deepEqual(t.lines, ["hi", "there", "hello", "look", "[image]"]);
  assert.deepEqual(t.starts, [1, 3, 4]);
  assert.deepEqual(t.roles, ["user", "assistant", "user"]);
});

test("a tool call is a fold, with a blank line before it at the start of a message", () => {
  const t = new Transcript();
  t.showUser("run it");
  t.showTool("a", "bash", { command: "ls" });
  assert.deepEqual(t.starts, [1, 2]);
  assert.equal(t.lines[1], "");
  assert.deepEqual(folded(t), [['> bash {"command":"ls"}', "~~~", "command: ls", "~~~"]]);
  assert.equal(t.lines.at(-1), "");
});

test("a result goes inside its fold and moves what comes after", () => {
  const t = new Transcript();
  t.showTool("a", "read", { path: "x" });
  t.showTool("b", "bash", { command: "y" });
  t.showUser("next");
  const before = t.starts.at(-1)!;
  t.showResult("a", "~~~\nnested", false);
  assert.deepEqual(folded(t)[0].slice(-5), ["result:", "~~~~", "~~~", "nested", "~~~~"]);
  assert.equal(t.lines[t.tools[1].first - 1], '> bash {"command":"y"}');
  assert.equal(t.starts.at(-1), before + 5);
  assert.equal(t.lines[t.starts.at(-1)! - 1], "next");
});

test("an error marks the call, and long output is cut off", () => {
  const t = new Transcript();
  t.showTool("a", "bash", {});
  t.showResult("a", Array.from({ length: 502 }, (_, i) => String(i)).join("\n"), true);
  assert.ok(folded(t)[0][0].endsWith(" ✗"));
  assert.ok(folded(t)[0].includes("… 2 more lines"));
  t.showResult("unknown", "ignored", false);
  assert.ok(!t.lines.includes("ignored"));
});

test("reasoning is quoted as it streams", () => {
  const t = new Transcript();
  t.showUser("why");
  t.startReasoning();
  for (const delta of ["\n", "first", "\n", "\nsec", "ond\n\n"]) t.reasoning(delta);
  t.block("");
  t.append("because");
  assert.deepEqual(t.lines, ["why", "> first", "> ", "> second", "", "because"]);
  assert.deepEqual(t.starts, [1, 2]);
  assert.deepEqual(t.tools, []);
});

test("take returns only what changed", () => {
  let changes = 0;
  const t = new Transcript(() => changes++);
  assert.equal(t.take(), undefined);
  t.showUser("one");
  assert.equal(t.take()![0], 0);
  assert.equal(t.take(), undefined);
  t.showTool("a", "bash", {});
  t.take();
  t.block("after");
  t.take();
  const end = t.tools[0].last; // 1-based, so also where the result goes
  t.showResult("a", "ok", false);
  const [from, lines] = t.take()!;
  assert.equal(from, end);
  assert.deepEqual(lines, t.lines.slice(from));
  assert.ok(changes > 0);
});
