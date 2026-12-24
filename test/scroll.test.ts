import assert from "node:assert/strict";
import { test } from "node:test";
import { Painter } from "../src/tui/render.ts";
import { sandbox, start } from "./harness.ts";

const cursor = { row: 0, col: 0, shape: 2, visible: true };

test("a scroll moves the terminal's rows, and only the new one is written", () => {
  const painter = new Painter();
  painter.paint({ lines: ["a", "b", "c", "status"], cursor });
  const out = painter.paint({
    lines: ["b", "c", "d", "status"],
    cursor,
    scrolls: [{ top: 0, bottom: 3, n: 1 }],
  });
  assert.ok(out.includes("\x1b[1;3r\x1b[1S\x1b[r"));
  assert.ok(out.includes("d"));
  // Neither the rows that only moved nor the one outside the region.
  for (const kept of ["b\x1b", "c\x1b", "status"]) assert.ok(!out.includes(kept));
});

test("scrolled rows are right on screen", async (t) => {
  const box = await sandbox(t);
  const app = await start(t, box);
  await app.ready();
  const text = Array.from({ length: 100 }, (_, i) => `row${100 + i}`).join("\n");
  await app.submit(`\x1b[200~${text}\x1b[201~`);
  await app.waitFor(/row199\W*╰/);
  await app.waitFor(/○ idle/);

  // The numbers in nvim's part of the screen, which must follow on from each other.
  const shows = async (first: number) => {
    await app.waitFor(new RegExp(`^\\W*row${first}\\b`));
    const nvim = (await app.screen()).split(" NVIM ")[0];
    const numbers = [...nvim.matchAll(/row(\d+)/g)].map((m) => Number(m[1]));
    assert.deepEqual(
      numbers,
      numbers.map((_, i) => first + i),
    );
    assert.ok(numbers.length > 20);
  };
  await app.waitFor(/ NVIM /); // sending moves you there
  await app.send("gg");
  await app.send("j"); // off the border, so the first row is the top one
  await app.send("\x05\x05"); // Ctrl+E scrolls down a line, and Ctrl+Y up
  await shows(101);
  for (let i = 0; i < 5; i++) await app.send("\x05");
  await shows(106);
  for (let i = 0; i < 3; i++) await app.send("\x19");
  await shows(103);
  await app.send("\x04"); // half a screen
  await app.waitGone(/^\W*row103\b/);
  await app.send("\x15");
  await shows(103);
});
