import assert from "node:assert/strict";
import test from "node:test";
import { formatCode, looksLikeCode, maskEmail, normaliseCode } from "./store.js";

test("app access: codes are read the way people type them, and look-alike characters are never used", () => {
  assert.equal(normaliseCode(" 7kq4 m9xp-2h "), "7KQ4M9XP2H");
  assert.equal(formatCode("7kq4m9xp2h"), "7KQ4-M9XP-2H");
  assert.ok(looksLikeCode("7kq4-m9xp-2h"));
  assert.ok(!looksLikeCode("7KQ4-M9XP-2"), "too short");
  assert.ok(!looksLikeCode("OKQ4-M9XP-2H") && !looksLikeCode("1KQ4-M9XP-2H") && !looksLikeCode("IKQ4-M9XP-2H"), "0, O, 1 and I are not in codes");
});

test("app access: an email is shown masked when someone checks a code", () => {
  assert.equal(maskEmail("ava.williams@gmail.com"), "a•••••s@gmail.com");
  assert.equal(maskEmail("jo@x.com.au"), "j•o@x.com.au");
  assert.ok(!maskEmail("nina.tester@worker.test").includes("nina.tester"));
});
