import assert from "node:assert/strict";
import { test } from "node:test";
import { processTreeUsage } from "./process-tree.mjs";

test("ps memory includes descendants but excludes siblings and ancestors", () => {
  assert.deepEqual(processTreeUsage(" 1 0 99\n 2 1 25\n 3 2 40\n 4 3 30\n 5 1 90\n", 2), {
    treeKb: 95, largestKb: 40,
  });
});

test("Windows working sets in bytes are summed in KiB across CRLF rows", () => {
  const output = "33 10 4096\r\n44 33 8192\r\n10 1 32768\r\n99 44 1024\r\n22 10 2048\r\n";
  assert.deepEqual(processTreeUsage(output, 33, 1024), { treeKb: 13, largestKb: 8 });
  assert.deepEqual(processTreeUsage(output, 100, 1024), { treeKb: 0, largestKb: 0 });
});

test("garbled rows are ignored and a cycle cannot repeat a process", () => {
  assert.deepEqual(processTreeUsage("2 3 1024\r\n3 2 2048\r\nwarning", 2, 1024), {
    treeKb: 3, largestKb: 2,
  });
});
