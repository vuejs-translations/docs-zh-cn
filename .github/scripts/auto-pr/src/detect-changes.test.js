import assert from "node:assert/strict";
import test from "node:test";
import { isFileCoveredByMain } from "./detect-changes.js";

test("equally long hunks shifted by one line leave an upstream line uncovered", () => {
  assert.equal(isFileCoveredByMain([[2, 3]], [[1, 2]]), false);
  assert.equal(isFileCoveredByMain([[1, 2]], [[2, 3]]), false);
});

test("every upstream hunk must fit inside a main hunk", () => {
  const main = [[1, 4], [8, 9]];
  assert.equal(isFileCoveredByMain([[2, 3], [8, 9]], main), true);
  assert.equal(isFileCoveredByMain([[2, 3], [9, 10]], main), false);
  assert.equal(isFileCoveredByMain([], main), false);
});
