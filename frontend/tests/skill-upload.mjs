import assert from "node:assert/strict";
import test from "node:test";

import {normalizeSkillMd} from "../src/lib/skill-upload.ts";

test("inserting a missing skill name preserves the edited description and category", () => {
  for (const existing of ["description: old", "category: writing", "description: old\ncategory: writing"]) {
    const md = normalizeSkillMd(`---\n${existing}\n---\nBody`, "Review", "New", "engineering");
    assert.deepEqual(md.split("\n").filter((line) => line.startsWith("name:")), ["name: Review"]);
    assert.deepEqual(md.split("\n").filter((line) => line.startsWith("description:")), ["description: New"]);
    assert.deepEqual(md.split("\n").filter((line) => line.startsWith("category:")), ["category: engineering"]);
  }
});

test("normalizing the skill header leaves unrelated metadata and the instructions intact", () => {
  const body = "Keep this as content\n---\nname: example";
  const md = normalizeSkillMd(`---\nname: old\nauthor: team\n---\n${body}`, "新技能", "说明", "other");
  assert.ok(md.includes("author: team\n"));
  assert.ok(md.endsWith(`---\n${body}`));
});
