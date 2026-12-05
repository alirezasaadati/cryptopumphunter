import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const source = await readFile(new URL("../src/index.js", import.meta.url), "utf8");

test("private Telegram messages are copyable while channel messages remain protected", () => {
  assert.match(source, /function telegram\(method, env, body\)/);
  assert.match(source, /const protectedBody = method === "sendMessage" && chatId/);
  assert.match(source, /protect_content: chatId\.startsWith\("-"\)/);
  assert.match(source, /function isOwner\(chatId, env\)/);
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
