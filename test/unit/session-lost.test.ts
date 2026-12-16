// protects=session.lost texts: the lost session by title (escaped) or short id, preview and Russian plural of the file count, outcome lines;
// fails_when=the preview or title reaches Telegram unescaped, «1 файлов», the outcome does not say what happened;
// no_claim=buttons and the connector round-trip (test/integration/interactions.test.ts)
import { test } from "node:test";
import assert from "node:assert/strict";
import { lostOutcomeLine, resolvedSessionLostHtml, sessionLostHtml } from "../../src/telegram/session-lost.ts";

const S = { agent_id: "claude", session_id: "0193a1b2-7c3d-7e4f", cwd: "/w" };
const base = { request_id: "r", conversation_ids: ["1"], lost: S, session: { ...S, session_id: "new" }, turn_id: "t", prompt_preview: "a <b> & c", attachments: 0 };

test("question: title escaped, preview quoted and escaped, no files line without files", () => {
  const html = sessionLostHtml({ ...base, title: "Fix <x>" });
  assert.match(html, /Сессия «Fix &lt;x&gt;» больше не существует/);
  assert.match(html, /<blockquote>a &lt;b&gt; &amp; c<\/blockquote>/);
  assert.doesNotMatch(html, /📎/);
});

test("question without a title names the session by the start of its id", () => {
  assert.match(sessionLostHtml(base), /Сессия <code>0193a1b2<\/code>/);
});

test("file count in Russian plural", () => {
  const files = (n: number) => sessionLostHtml({ ...base, attachments: n }).match(/📎 .*/)![0];
  assert.equal(files(1), "📎 1 файл");
  assert.equal(files(3), "📎 3 файла");
  assert.equal(files(5), "📎 5 файлов");
  assert.equal(files(11), "📎 11 файлов");
  assert.equal(files(22), "📎 22 файла");
});

test("outcome lines", () => {
  assert.equal(lostOutcomeLine({ by: "user", action: "send" }), "📨 Отправлено в новую сессию");
  assert.equal(lostOutcomeLine({ by: "user", action: "cancel", elsewhere: true }), "✖️ Сообщение отменено (в другом окне)");
  assert.equal(lostOutcomeLine({ by: "cancelled" }), "✖️ Сообщение не отправлено");
  assert.match(resolvedSessionLostHtml(base, { by: "user", action: "send" }), /начата новая\.\n<blockquote>.*\n📨 Отправлено в новую сессию$/);
});
