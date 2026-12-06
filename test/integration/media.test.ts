// protects=Flow 3 voice → download (Bot API file URL) → ASR (multipart + Bearer) → «🎤 text» reply → prompt origin voice;
//   ASR error → «Не удалось распознать» and no prompt; Flow 4 photo album (collected for burstMs, own timer) → blob upload with sendBufferBlob,
//   one prompt with all attachments + caption; outbound notify.files via BlobReceiver → sendDocument; >50 MB blob → too_large;
//   A transcript longer than one Telegram message is echoed cut, the prompt carries all of it; an echo failure never drops
//   the prompt. Audio files (`audio`) are collected like documents: attachment + transcript in the text (or a .txt blob
//   above TRANSCRIPT_INLINE_MAX_BYTES); an ASR failure still sends the file; echoes/notices only after every upload; an audio
//   file takes two blob slots; a file over 20 MB is left out with a note, the text still goes; audio/* documents get ASR;
// fails_when=a voice prompt is sent after an ASR failure, a long transcript or a failed echo loses the prompt, an audio file
//   reaches the agent without its blob, or without the text sent next to it, the chat claims delivery for a collection that
//   failed, a collection passes the connector's 16 open blobs, a comment is lost with an oversize file,
//   album items become separate prompts, attachments reference blobs the connector
//   did not store, a notify file is not sent as a document, an oversize blob is accepted;
// no_claim=giga-runner's real decoding of ogg/opus (spike d, manual), Telegram's 20 MB download limit enforcement on its side
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { InputFile } from "grammy";
import { BLOB_CHUNK_BYTES } from "@brain-boost-academy/agent-protocol";
import { freshDb, type TestDb } from "../helpers/db.ts";
import { audioUpdate, documentUpdate, FakeConnector, makeConnector, OWNER, photoUpdate, startGateway, textUpdate, until, voiceUpdate, type Harness } from "../helpers/harness.ts";
import { TG_TEXT_LIMIT, visibleLength } from "../../src/telegram/markdown.ts";
import { TRANSCRIPT_INLINE_MAX_BYTES } from "../../src/telegram/media.ts";
import { T } from "../../src/telegram/texts.ts";

let db: TestDb;
let h: Harness;
let c: FakeConnector;

before(async () => {
  db = await freshDb();
  h = await startGateway(db);
  c = await FakeConnector.connect(h.wsUrl, (await makeConnector(db.repo, "af40", OWNER)).token);
});
after(async () => {
  await c?.close();
  await h?.stop();
  await db?.drop();
});

test("voice → ASR → «🎤 text» → prompt with origin voice", async () => {
  h.tg.files.set("voice1", Buffer.from("OggS\0voice-bytes"));
  h.asr.reply = { status: 200, text: "покажи календарь" };
  await h.feed(voiceUpdate(OWNER, "voice1"));
  assert.equal(h.asr.requests.at(-1)?.auth, "Bearer asr-key");
  assert.equal(h.asr.requests.at(-1)?.filename, "voice.oga");
  const reply = h.tg.of("sendMessage", OWNER.id).at(-1)!;
  assert.equal(reply.payload.text, "🎤 покажи календарь");
  assert.ok((reply.payload.reply_parameters as { message_id: number }).message_id > 0, "reply to the voice message");
  const p = await c.waitFor("conversation.prompt");
  assert.deepEqual(p.payload, { conversation_id: String(OWNER.id), text: "покажи календарь", origin: "voice" });
});

test("ASR failure (429) → «Не удалось распознать», no prompt", async () => {
  const prompts = c.received("conversation.prompt").length;
  h.tg.files.set("voice2", Buffer.from("OggS"));
  h.asr.reply = { status: 429, text: "" };
  await h.feed(voiceUpdate(OWNER, "voice2"));
  assert.equal(h.tg.texts(OWNER.id).at(-1), "Не удалось распознать");
  assert.equal(c.received("conversation.prompt").length, prompts);
  // >20 MB never downloaded
  await h.feed(voiceUpdate(OWNER, "voice3", 21 * 1024 * 1024));
  assert.match(h.tg.texts(OWNER.id).at(-1)!, /больше 20 МБ/);
});

const promptText = (pred: (t: string) => boolean) => (p: { text?: string }) => pred(p.text ?? "");
const lastBlob = () => c.received("blob.begin").at(-1)!.payload as { blob_id: string; name: string; mime: string; sha256: string };

test("voice with a transcript longer than a Telegram message → echo cut to fit, prompt with all of it (ac21)", async () => {
  const long = "слово ".repeat(1000).trim(); // 5999 chars
  h.tg.files.set("voiceLong", Buffer.from("OggS long"));
  h.asr.reply = { status: 200, text: long };
  await h.feed(voiceUpdate(OWNER, "voiceLong"));
  const p = await c.waitFor("conversation.prompt", promptText((t) => t === long));
  assert.equal((p.payload as { origin: string }).origin, "voice");
  const echo = h.tg.of("sendMessage", OWNER.id).filter((x) => String(x.payload.text).startsWith("🎤 слово")).at(-1)!;
  assert.ok(!echo.failed, "the echo was accepted");
  assert.ok(visibleLength(String(echo.payload.text)) <= TG_TEXT_LIMIT);
  assert.ok(String(echo.payload.text).endsWith(`<i>${T.echoTruncated}</i>`));
});

test("voice echo refused by Telegram → the prompt still goes", async () => {
  h.tg.files.set("voiceEcho", Buffer.from("OggS"));
  h.asr.reply = { status: 200, text: "эхо не прошло" };
  h.tg.failNext("sendMessage", 1, 400, "Bad Request: chat not found");
  await h.feed(voiceUpdate(OWNER, "voiceEcho"));
  await c.waitFor("conversation.prompt", promptText((t) => t === "эхо не прошло"));
  assert.ok(h.tg.of("sendMessage", OWNER.id).some((x) => x.failed && x.payload.text === "🎤 эхо не прошло"), "the refused call was the echo");
});

test("text + audio file sent together → one prompt: the text, the transcript, the file as an attachment", async () => {
  const audio = Buffer.from("m4a meeting bytes");
  h.tg.files.set("aud1", audio);
  h.asr.reply = { status: 200, text: "обсудили сроки поставки" };
  const before = c.received("conversation.prompt").length;
  await h.feedBurst(textUpdate(OWNER, "Расшифруй запись"), audioUpdate(OWNER, "aud1"));
  const p = await c.waitFor("conversation.prompt", promptText((t) => t.startsWith("Расшифруй запись")));
  assert.equal(c.received("conversation.prompt").length, before + 1);
  const payload = p.payload as { text: string; attachments: string[]; origin: string };
  assert.equal(payload.text, `Расшифруй запись\n\n${T.transcriptHeader("meeting.m4a")}\nобсудили сроки поставки`);
  assert.equal(payload.origin, "text");
  const blob = lastBlob();
  assert.deepEqual(payload.attachments, [blob.blob_id]);
  assert.equal(blob.name, "meeting.m4a");
  assert.equal(blob.mime, "audio/mp4");
  assert.equal(blob.sha256, createHash("sha256").update(audio).digest("hex"));
  assert.equal(h.asr.requests.at(-1)?.filename, "meeting.m4a");
  assert.ok(h.tg.texts(OWNER.id).includes("🎤 обсудили сроки поставки"), "transcript echoed");
});

test("audio file, ASR fails → the file still goes, without a transcript; the user is told", async () => {
  h.tg.files.set("aud2", Buffer.from("m4a"));
  h.asr.reply = { status: 429, text: "" };
  await h.feed(audioUpdate(OWNER, "aud2", { caption: "протокол встречи" }));
  const p = await c.waitFor("conversation.prompt", promptText((t) => t === "протокол встречи"));
  assert.deepEqual((p.payload as { attachments: string[] }).attachments, [lastBlob().blob_id]);
  assert.ok(h.tg.texts(OWNER.id).includes(T.asrFailedFileSent));
});

test("audio file with a long transcript → the transcript goes as its own .txt attachment", async () => {
  const long = "длинная встреча ".repeat(Math.ceil(TRANSCRIPT_INLINE_MAX_BYTES / 20)); // > 48 KB of UTF-8
  h.tg.files.set("aud3", Buffer.from("m4a long"));
  h.asr.reply = { status: 200, text: long };
  await h.feed(audioUpdate(OWNER, "aud3", { name: "long.m4a" }));
  const p = await c.waitFor("conversation.prompt", promptText((t) => t.includes("long.m4a.txt")));
  const payload = p.payload as { text: string; attachments: string[] };
  assert.equal(payload.text, T.transcriptAsFile("long.m4a", "long.m4a.txt"));
  const begins = c.received("blob.begin").map((e) => e.payload as { blob_id: string; name: string; sha256: string });
  assert.deepEqual(payload.attachments, begins.slice(-2).map((x) => x.blob_id));
  assert.deepEqual(begins.slice(-2).map((x) => x.name), ["long.m4a", "long.m4a.txt"]);
  assert.equal(begins.at(-1)!.sha256, createHash("sha256").update(long.trim()).digest("hex"));
});

test("audio file over 20 MB → «больше 20 МБ», no prompt", async () => {
  const before = c.received("conversation.prompt").length;
  await h.feed(audioUpdate(OWNER, "aud4", { size: 21 * 1024 * 1024 }));
  assert.match(h.tg.texts(OWNER.id).at(-1)!, /больше 20 МБ/);
  assert.equal(c.received("conversation.prompt").length, before);
});

test("text + audio file over 20 MB → the text goes with a note in place of the file; the user is told", async () => {
  const sent = h.tg.texts(OWNER.id).length;
  await h.feedBurst(textUpdate(OWNER, "Расшифруй встречу"), audioUpdate(OWNER, "aud7", { name: "big.m4a", size: 21 * 1024 * 1024 }));
  const p = await c.waitFor("conversation.prompt", promptText((t) => t.startsWith("Расшифруй встречу")));
  const payload = p.payload as { text: string; attachments?: string[] };
  assert.equal(payload.text, `Расшифруй встречу\n\n${T.tooBigInPrompt("big.m4a")}`);
  assert.equal(payload.attachments, undefined);
  assert.ok(h.tg.texts(OWNER.id).slice(sent).includes(T.tooBigDownload));
});

test("text + a file Telegram refuses as too big (no file_size, getFile «file is too big») → left out with a note", async () => {
  h.tg.failNext("getFile", 1, 400, "Bad Request: file is too big");
  await h.feedBurst(textUpdate(OWNER, "Посмотри отчёт"), documentUpdate(OWNER, "huge1", { name: "report.pdf", mime: "application/pdf" }));
  const p = await c.waitFor("conversation.prompt", promptText((t) => t.startsWith("Посмотри отчёт")));
  assert.equal((p.payload as { text: string }).text, `Посмотри отчёт\n\n${T.tooBigInPrompt("report.pdf")}`);
});

test("two audio files, ASR fails on the first, the second fails to download → no prompt and no «передан сам файл»", async () => {
  h.tg.files.set("aud5", Buffer.from("m4a a"));
  h.tg.files.set("aud6", Buffer.from("m4a b"));
  h.asr.reply = { status: 429, text: "" };
  const before = c.received("conversation.prompt").length;
  const sent = h.tg.texts(OWNER.id).length;
  h.tg.failNext("getFile", 1, 400, "Bad Request: file is temporarily unavailable", 1);
  await h.feedBurst(audioUpdate(OWNER, "aud5", { name: "a.m4a" }), audioUpdate(OWNER, "aud6", { name: "b.m4a" }));
  await until(() => h.tg.texts(OWNER.id).slice(sent).some((t) => t.startsWith(T.uploadFailed)), "upload error");
  assert.deepEqual(h.tg.texts(OWNER.id).slice(sent).filter((t) => t === T.asrFailedFileSent), []);
  assert.equal(c.received("conversation.prompt").length, before);
});

test("two audio files, the second fails to download → no «🎤» echo (it would claim the agent got the transcript)", async () => {
  h.tg.files.set("aud9", Buffer.from("m4a a"));
  h.tg.files.set("aud10", Buffer.from("m4a b"));
  h.asr.reply = { status: 200, text: "не дойдёт" };
  const sent = h.tg.texts(OWNER.id).length;
  h.tg.failNext("getFile", 1, 400, "Bad Request: file is temporarily unavailable", 1);
  await h.feedBurst(audioUpdate(OWNER, "aud9"), audioUpdate(OWNER, "aud10"));
  await until(() => h.tg.texts(OWNER.id).slice(sent).some((t) => t.startsWith(T.uploadFailed)), "upload error");
  assert.deepEqual(h.tg.texts(OWNER.id).slice(sent).filter((t) => t.startsWith("🎤")), []);
});

test("a later file fails to download → nothing was uploaded: no blob left open at the connector (16 max)", async () => {
  h.tg.files.set("aud11", Buffer.from("m4a a"));
  h.tg.files.set("aud12", Buffer.from("m4a b"));
  h.asr.reply = { status: 200, text: "первая запись" };
  const blobs = c.received("blob.begin").length;
  const sent = h.tg.texts(OWNER.id).length;
  h.tg.failNext("getFile", 1, 400, "Bad Request: file is temporarily unavailable", 1);
  await h.feedBurst(audioUpdate(OWNER, "aud11"), audioUpdate(OWNER, "aud12"));
  await until(() => h.tg.texts(OWNER.id).slice(sent).some((t) => t.startsWith(T.uploadFailed)), "upload error");
  assert.equal(c.received("blob.begin").length, blobs);
});

test("six audio files at once → two prompts: an audio file takes two of the 10 blob slots (its transcript may become a .txt)", async () => {
  const ids = ["s1", "s2", "s3", "s4", "s5", "s6"];
  for (const id of ids) h.tg.files.set(id, Buffer.from(`m4a ${id}`));
  h.asr.reply = { status: 200, text: "коротко" };
  const before = c.received("conversation.prompt").length;
  await h.feedBurst(...ids.map((id) => audioUpdate(OWNER, id, { name: `${id}.m4a` })));
  await until(() => c.received("conversation.prompt").length >= before + 2, "two prompts");
  const counts = c.received("conversation.prompt").slice(before).map((p) => (p.payload as { attachments: string[] }).attachments.length);
  assert.deepEqual(counts, [5, 1]);
});

test("audio sent as a document (audio/* mime, e.g. wav) → attachment + transcript too", async () => {
  h.tg.files.set("doc1", Buffer.from("RIFF wav"));
  h.asr.reply = { status: 200, text: "запись с диктофона" };
  await h.feed(documentUpdate(OWNER, "doc1", { name: "rec.wav", mime: "audio/wav" }));
  const p = await c.waitFor("conversation.prompt", promptText((t) => t.includes("запись с диктофона")));
  assert.equal((p.payload as { text: string }).text, `${T.transcriptHeader("rec.wav")}\nзапись с диктофона`);
  assert.equal(h.asr.requests.at(-1)?.filename, "rec.wav");
  assert.equal(lastBlob().name, "rec.wav");
});

test("audio file without a name → a unique name with an extension", async () => {
  h.tg.files.set("noname", Buffer.from("m4a"));
  h.asr.reply = { status: 200, text: "без имени" };
  await h.feed(audioUpdate(OWNER, "noname", { name: "" }));
  await c.waitFor("conversation.prompt", promptText((t) => t.includes("без имени")));
  assert.match(lastBlob().name, /^audio_\d{4}-\d\d-\d\d-\d\d-\d\d-\d\d_unoname\.m4a$/);
});

test("audio file, ASR hears nothing → the file alone, no echo, no notice", async () => {
  h.tg.files.set("aud8", Buffer.from("m4a"));
  h.asr.reply = { status: 200, text: "" };
  const sent = h.tg.texts(OWNER.id).length;
  await h.feed(audioUpdate(OWNER, "aud8", { caption: "тишина" }));
  const p = await c.waitFor("conversation.prompt", promptText((t) => t === "тишина"));
  assert.equal((p.payload as { attachments: string[] }).attachments.length, 1);
  assert.deepEqual(h.tg.texts(OWNER.id).slice(sent), []);
});

test("photo album → two blobs stored by the connector → one prompt with both attachments and the caption", async () => {
  const a = Buffer.alloc(BLOB_CHUNK_BYTES + 10, 1);
  const b = Buffer.from("second image");
  h.tg.files.set("ph1", a);
  h.tg.files.set("ph2", b);
  const before = c.received("conversation.prompt").length;
  await h.feedBurst(photoUpdate(OWNER, "ph1", { group: "g1", caption: "Что на фото?" }), photoUpdate(OWNER, "ph2", { group: "g1" }));
  const p = await c.waitFor("conversation.prompt", (x: { text?: string; attachments?: string[] }) => x.text === "Что на фото?" && (x.attachments?.length ?? 0) === 2);
  assert.equal(c.received("conversation.prompt").length, before + 1);
  const payload = p.payload as { text: string; attachments: string[]; origin: string };
  assert.equal(payload.text, "Что на фото?");
  const begins = c.received("blob.begin").map((e) => e.payload as { blob_id: string; sha256: string; mime: string; name: string });
  assert.deepEqual(payload.attachments, begins.slice(-2).map((x) => x.blob_id));
  assert.equal(begins.at(-2)!.sha256, createHash("sha256").update(a).digest("hex"));
  assert.equal(begins.at(-2)!.mime, "image/jpeg");
  assert.match(begins.at(-2)!.name, /^photo_.*\.jpg$/);
});

test("notify with a file: blob → sendDocument; delivered after both", async () => {
  const data = Buffer.from("%PDF-1.4 report");
  const stored = await import("@brain-boost-academy/agent-protocol").then((m) => m.sendBufferBlob(c.peer, data, { name: "report.pdf", mime: "application/pdf" }));
  c.send("notify", { notify_id: "nf", text: "Отчёт готов", files: [stored.blob_id], switched: false });
  await c.waitFor("delivered", (p: { id: string }) => p.id === "notify:nf");
  const doc = h.tg.of("sendDocument", OWNER.id).at(-1)!;
  const file = doc.payload.document as InputFile;
  assert.ok(file instanceof InputFile);
  assert.equal(file.filename, "report.pdf");
  assert.equal(h.tg.texts(OWNER.id).at(-1), "Отчёт готов");
  // the gateway removed its temporary copy after sending
  assert.throws(() => readFileSync(String((file as unknown as { fileData: string }).fileData)));
});

test("notify referencing a blob that never arrived → error, no ack; blob over 50 MB → too_large", async () => {
  const env = c.send("notify", { notify_id: "nx", text: "x", files: ["missing-blob"], switched: false });
  const err = await c.waitFor("error", (p: { code: string }) => p.code === "invalid_message");
  assert.equal(err.re, env.id);
  assert.equal(await db.repo.isDelivered(h.app.gw.registry.all()[0]!.connectorId, "notify:nx"), false);
  const big = c.send("blob.begin", { blob_id: randomUUID(), name: "big.bin", mime: "application/octet-stream", size: 51 * 1024 * 1024, sha256: "0".repeat(64) });
  const tooLarge = await c.waitFor("error", (p: { code: string }) => p.code === "too_large");
  assert.equal(tooLarge.re, big.id);
});

test("upload refused by the connector → user told, no prompt", async () => {
  h.tg.files.set("doc1", Buffer.from("data"));
  const before = c.received("conversation.prompt").length;
  const orig = c.blobs.end.bind(c.blobs);
  c.blobs.end = async () => {
    throw new (await import("@brain-boost-academy/agent-protocol")).ProtocolError("too_large", "disk full");
  };
  await h.feed({
    update_id: 99_001,
    message: {
      message_id: 99_001,
      date: 0,
      chat: { id: OWNER.id, type: "private", first_name: "O" },
      from: { id: OWNER.id, is_bot: false, first_name: "O" },
      document: { file_id: "doc1", file_unique_id: "d1", file_name: "a.txt", mime_type: "text/plain", file_size: 4 },
    },
  } as never);
  c.blobs.end = orig;
  await until(() => /Не удалось передать файл агенту/.test(h.tg.texts(OWNER.id).at(-1) ?? ""), "upload error");
  assert.equal(c.received("conversation.prompt").length, before);
});
