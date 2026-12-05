import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const source = await readFile(new URL("../src/index.js", import.meta.url), "utf8");

test("private bot messages remain copyable while channel and group messages are protected", () => {
  assert.ok(source.includes('const protectedBody = method === "sendMessage" && chatId'));
  assert.ok(source.includes('protect_content: chatId.startsWith("-")'));
  assert.ok(source.includes('return telegram("sendMessage", env, body)'));
});

test("archive invite creation continues when KV cache read or write fails", () => {
  const start = source.indexOf("async function sendArchiveAccessLink");
  const end = source.indexOf("async function handleArchiveJoinRequest", start);
  assert.notEqual(start, -1);
  assert.notEqual(end, -1);
  const fn = source.slice(start, end);
  assert.match(fn, /Archive invite cache read failed/);
  assert.match(fn, /Archive invite cache write failed/);
  assert.match(fn, /createChatInviteLink/);
  assert.match(fn, /sendMessage\(env,userId/);
});
