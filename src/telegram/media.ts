import { sendBufferBlob } from "@brain-boost-academy/agent-protocol";
import type { Message } from "grammy/types";
import type { Gateway } from "../gateway.ts";
import { log } from "../log.ts";
import { download, TG_DOWNLOAD_LIMIT, TooLargeError } from "./files.ts";
import { errorText, ownerLink, sendPrompt } from "./inbound.ts";
import { escapeHtml, TG_TEXT_LIMIT, truncate } from "./markdown.ts";
import { T } from "./texts.ts";
import { sendHtml } from "./tg.ts";

/** `asr`: an audio file, transcribed as well as attached; `messageId`: its message (echoes and notices reply to it). */
type FileItem = { fileId: string; size?: number; name: string; mime: string; asr?: boolean; messageId?: number };
/** Messages of one chat waiting for the collection window to close (texts include file captions, in arrival order). */
type Collection = {
  userId: number;
  texts: string[];
  /** UTF-8 size of `texts` joined. */
  bytes: number;
  files: FileItem[];
  parts: number;
  replyTo?: number;
  firstAt: number;
  timer?: NodeJS.Timeout;
};
type Part = { text?: string; file?: FileItem; replyTo?: number };

function stamp(d: number): string {
  return new Date(d * 1000).toISOString().slice(0, 19).replace(/[:T]/g, "-");
}

const AUDIO_EXT: Record<string, string> = { mpeg: "mp3", mp4: "m4a", "x-m4a": "m4a", m4a: "m4a", ogg: "ogg", opus: "opus", wav: "wav", "x-wav": "wav", flac: "flac", aac: "aac" };

function audioExt(mime: string): string {
  const sub = mime.split("/")[1]?.split(";")[0]?.trim() ?? "";
  return AUDIO_EXT[sub] ?? (/^[a-z0-9]+$/.test(sub) ? sub : "bin");
}

/**
 * The file of a photo/document/video/audio message, or undefined for other messages. Audio files (`audio`, or a document
 * with an audio/* type: wav, opus… from recorder apps) are also transcribed.
 */
export function fileOf(m: Message): FileItem | undefined {
  const messageId = m.message_id;
  if (m.photo?.length) {
    const p = m.photo[m.photo.length - 1]!;
    return { fileId: p.file_id, size: p.file_size, name: `photo_${stamp(m.date)}_${p.file_unique_id}.jpg`, mime: "image/jpeg", messageId };
  }
  if (m.document) {
    const d = m.document;
    const mime = d.mime_type || "application/octet-stream";
    return { fileId: d.file_id, size: d.file_size, name: d.file_name || `file_${d.file_unique_id}`, mime, asr: mime.startsWith("audio/"), messageId };
  }
  if (m.video) {
    const v = m.video;
    return { fileId: v.file_id, size: v.file_size, name: v.file_name || `video_${stamp(m.date)}.mp4`, mime: v.mime_type || "video/mp4", messageId };
  }
  if (m.audio) {
    const a = m.audio;
    const mime = a.mime_type || "audio/mpeg";
    return { fileId: a.file_id, size: a.file_size, name: a.file_name || `audio_${stamp(m.date)}_${a.file_unique_id}.${audioExt(mime)}`, mime, asr: true, messageId };
  }
  return undefined;
}

/** The audio of a voice/video_note message (Flow 3): transcribed only. Audio files go with `fileOf`. */
export function audioOf(m: Message): FileItem | undefined {
  if (m.voice) return { fileId: m.voice.file_id, size: m.voice.file_size, name: "voice.oga", mime: m.voice.mime_type || "audio/ogg" };
  if (m.video_note) return { fileId: m.video_note.file_id, size: m.video_note.file_size, name: "video_note.mp4", mime: "video/mp4" };
  return undefined;
}

/**
 * A collection is sent before it would pass these: far below the 1 MiB protocol frame, a bounded upload, and blobs
 * well below the connector's 16 open ones. An audio file counts twice: its transcript may become a second blob.
 */
export const COLLECTION_MAX_TEXT_BYTES = 256 * 1024;
export const COLLECTION_MAX_FILES = 10;

/** Blobs the files may need (see COLLECTION_MAX_FILES). */
function slots(files: FileItem[]): number {
  return files.reduce((n, f) => n + (f.asr ? 2 : 1), 0);
}

/**
 * A longer transcript of an audio file goes as its own `.txt` attachment instead of prompt text: 10 of them plus
 * COLLECTION_MAX_TEXT_BYTES stay below the 1 MiB frame.
 */
export const TRANSCRIPT_INLINE_MAX_BYTES = 48 * 1024;

const ECHO_PREFIX = "🎤 ";

/** «🎤 text» within one Telegram message: a long transcript is cut, with a note that the agent got all of it. */
export function echoHtml(text: string): string {
  const room = TG_TEXT_LIMIT - ECHO_PREFIX.length;
  if (text.length <= room) return ECHO_PREFIX + escapeHtml(text);
  const tail = `\n\n<i>${T.echoTruncated}</i>`;
  return ECHO_PREFIX + escapeHtml(truncate(text, room - (tail.length - "<i></i>".length))) + tail;
}

export class Media {
  #gw: Gateway;
  #pending = new Map<number, Collection>();
  /** Taken by `flush` and not sent yet (shutdown reporting). */
  #sending = new Set<Collection>();
  #stopped = false;

  constructor(gw: Gateway) {
    this.#gw = gw;
  }

  stop(): void {
    this.#stopped = true;
    for (const c of this.#pending.values()) clearTimeout(c.timer);
    this.#pending.clear();
  }

  /** Collections not sent yet (collected or in flight) and the Telegram messages in them. */
  unsent(): { chats: number; parts: number } {
    const all = [...this.#pending.values(), ...this.#sending];
    return { chats: all.length, parts: all.reduce((n, c) => n + c.parts, 0) };
  }

  async #fetch(f: FileItem): Promise<Buffer> {
    if (f.size !== undefined && f.size > TG_DOWNLOAD_LIMIT) throw new TooLargeError("too large");
    // without file_size Telegram itself refuses: "Bad Request: file is too big"
    const file = await this.#gw.api.getFile(f.fileId).catch((err: unknown) => {
      throw err instanceof Error && /file is too big/i.test(err.message) ? new TooLargeError(err.message) : err;
    });
    if (!file.file_path) throw new Error("Telegram returned no file_path");
    return download(this.#gw.fileUrl(file.file_path), this.#gw.agent);
  }

  #say(chatId: number, html: string, replyTo?: number): Promise<unknown> {
    return this.#gw.renderer.below(chatId, () =>
      sendHtml(this.#gw.api, chatId, html, replyTo ? { reply_parameters: { message_id: replyTo, allow_sending_without_reply: true } } : {}),
    );
  }

  /** The «🎤 text» echo. A failure is logged: it must never keep the text from the agent. */
  async #echo(chatId: number, text: string, replyTo?: number): Promise<void> {
    try {
      await this.#say(chatId, echoHtml(text), replyTo);
    } catch (err) {
      log.warn("voice echo failed", { chat: chatId, chars: text.length, err });
    }
  }

  /** Voice → ASR → «🎤 text» → prompt (or the armed answer). ASR failure → no prompt; an echo failure does not stop it. */
  async voice(chatId: number, userId: number, m: Message): Promise<void> {
    const f = audioOf(m)!;
    const say = (html: string, replyTo?: number) => this.#say(chatId, html, replyTo);
    const o = await ownerLink(this.#gw, chatId, userId);
    if (!o) return;
    if (!this.#gw.asr) return void (await say(T.asrOff));
    let text: string;
    try {
      const data = await this.#fetch(f);
      text = await this.#gw.asr.transcribe(data, f.name, f.mime);
    } catch (err) {
      log.warn("voice transcription failed", { err });
      await say(err instanceof TooLargeError ? T.tooBigDownload : T.asrFailed, m.message_id);
      return;
    }
    if (!text) return void (await say(T.asrFailed, m.message_id));
    await this.#echo(chatId, text, m.message_id);
    if (this.#gw.arming.get(chatId)) return this.#gw.interactions.answerArmed(chatId, text);
    await sendPrompt(this.#gw, o, chatId, text, "voice", { replyTo: m.reply_to_message?.message_id });
  }

  /** A text prompt: collected like a file (see `#add`). Call inside the chat queue. */
  text(chatId: number, userId: number, text: string, replyTo?: number): Promise<void> {
    return this.#add(chatId, userId, { text, replyTo });
  }

  /** Photo/document/video/audio file, album item or not: collected (see `#add`). Call inside the chat queue. */
  file(chatId: number, userId: number, m: Message): Promise<void> {
    return this.#add(chatId, userId, { text: m.caption, file: fileOf(m)!, replyTo: m.reply_to_message?.message_id });
  }

  /**
   * Texts and files of one chat that arrive within `burstMs` of each other become one prompt (a share with a comment
   * comes as two messages; an album as one message per item). The window restarts on every message but closes at most
   * `burstMaxMs` after the first one. Two different replies are never merged: they target different sessions. A collection
   * that would pass COLLECTION_MAX_TEXT_BYTES / COLLECTION_MAX_FILES is sent first.
   */
  async #add(chatId: number, userId: number, part: Part): Promise<void> {
    if (this.#stopped) return; // after the shutdown budget: counted in the warning's `queues`
    let c = this.#pending.get(chatId);
    const bytes = part.text ? Buffer.byteLength(part.text) + 2 : 0; // + the "\n\n" separator
    const differentReply = part.replyTo !== undefined && c?.replyTo !== undefined && c.replyTo !== part.replyTo;
    const full = c && (c.bytes + bytes > COLLECTION_MAX_TEXT_BYTES || (part.file && slots(c.files) + slots([part.file]) > COLLECTION_MAX_FILES));
    if (c && (differentReply || full)) {
      await this.flushSafe(chatId);
      c = undefined;
    }
    if (!c) {
      c = { userId, texts: [], bytes: 0, files: [], parts: 0, firstAt: Date.now() };
      this.#pending.set(chatId, c);
    }
    c.parts++;
    c.bytes += bytes;
    if (part.text) c.texts.push(part.text);
    if (part.file) c.files.push(part.file);
    c.replyTo ??= part.replyTo;
    clearTimeout(c.timer);
    const { burstMs, burstMaxMs } = this.#gw.timings;
    const col = c;
    c.timer = setTimeout(
      () => void this.#gw.chats.run(chatId, () => (this.#pending.get(chatId) === col ? this.flush(chatId) : Promise.resolve())),
      Math.max(0, Math.min(burstMs, c.firstAt + burstMaxMs - Date.now())),
    );
  }

  /** Send what the chat has collected. Call inside the chat queue (the timer and `flushAll` do). */
  async flush(chatId: number): Promise<void> {
    const c = this.#pending.get(chatId);
    if (!c) return;
    this.#pending.delete(chatId);
    clearTimeout(c.timer);
    this.#sending.add(c);
    try {
      const text = c.texts.join("\n\n");
      if (c.files.length) return await this.#upload(chatId, c.userId, c.files, text, c.replyTo);
      const o = await ownerLink(this.#gw, chatId, c.userId);
      if (o) await sendPrompt(this.#gw, o, chatId, text, "text", { replyTo: c.replyTo });
    } finally {
      this.#sending.delete(c);
    }
  }

  /** `flush` that logs instead of throwing, so the update that triggered it still runs. */
  async flushSafe(chatId: number): Promise<void> {
    await this.flush(chatId).catch((err) => log.error("sending collected messages failed", { chat: chatId, err }));
  }

  /** Send every chat's collection now, in each chat's queue (shutdown, tests). */
  async flushAll(): Promise<void> {
    await Promise.all([...this.#pending.keys()].map((chatId) => this.#gw.chats.run(chatId, () => this.flush(chatId))));
  }

  /**
   * Upload every file as a blob, then one prompt with all of them. Every file is downloaded (and audio transcribed)
   * first, then all are uploaded back to back: a download failure leaves no blob open at the connector (it keeps at
   * most 16), and the minutes of ASR do not sit between uploads on a link that may have reconnected. A file over the
   * Bot API download limit is left out: the user is told and the prompt says so (nothing is sent if that leaves no text
   * and no file). Any other download/upload failure → error message, no prompt. A transcript joins the prompt text (or
   * its own `.txt` blob when long); an ASR failure only drops it, the file still goes.
   */
  async #upload(chatId: number, userId: number, items: FileItem[], text: string, replyTo: number | undefined): Promise<void> {
    if (!(await ownerLink(this.#gw, chatId, userId))) return;
    const ready: Array<{ f: FileItem; data?: Buffer; transcript: string | null }> = [];
    for (const f of items) {
      try {
        const data = await this.#fetch(f);
        ready.push({ f, data, transcript: f.asr ? await this.#transcribe(f, data) : "" });
      } catch (err) {
        if (!(err instanceof TooLargeError)) return this.#uploadFailed(chatId, f, err);
        ready.push({ f, transcript: "" });
        await this.#say(chatId, T.tooBigDownload, f.messageId).catch((e) => log.warn("chat message failed", { chat: chatId, err: e }));
      }
    }
    if (!ready.some((r) => r.data) && !text) return; // only files too big to download: the user was told
    const o = await ownerLink(this.#gw, chatId, userId); // again: the link may have changed during downloads and ASR
    if (!o) return;
    const blobIds: string[] = [];
    const texts = text ? [text] : [];
    for (const { f, data, transcript } of ready) {
      if (!data) {
        texts.push(T.tooBigInPrompt(f.name));
        continue;
      }
      try {
        blobIds.push((await sendBufferBlob(o.link.peer, data, { name: f.name, mime: f.mime })).blob_id);
        if (!transcript) continue;
        if (Buffer.byteLength(transcript) <= TRANSCRIPT_INLINE_MAX_BYTES) {
          texts.push(`${T.transcriptHeader(f.name)}\n${transcript}`);
        } else {
          const txt = `${f.name}.txt`;
          blobIds.push((await sendBufferBlob(o.link.peer, Buffer.from(transcript), { name: txt, mime: "text/plain; charset=utf-8" })).blob_id);
          texts.push(T.transcriptAsFile(f.name, txt));
        }
      } catch (err) {
        return this.#uploadFailed(chatId, f, err);
      }
    }
    // told only now: every file is with the connector
    for (const { f, data, transcript } of ready) {
      if (!data || transcript === "") continue;
      if (transcript) await this.#echo(chatId, transcript, f.messageId);
      else await this.#say(chatId, T.asrFailedFileSent, f.messageId).catch((e) => log.warn("chat message failed", { chat: chatId, err: e }));
    }
    await sendPrompt(this.#gw, o, chatId, texts.join("\n\n"), "text", { replyTo, attachments: blobIds });
  }

  async #uploadFailed(chatId: number, f: FileItem, err: unknown): Promise<void> {
    log.warn("file upload to connector failed", { name: f.name, err });
    await sendHtml(this.#gw.api, chatId, `${T.uploadFailed} ${errorText(err)}`);
  }

  /** ASR of an audio file: "" when ASR is off or heard nothing, null when it failed. */
  async #transcribe(f: FileItem, data: Buffer): Promise<string | null> {
    if (!this.#gw.asr) return "";
    try {
      return await this.#gw.asr.transcribe(data, f.name, f.mime);
    } catch (err) {
      log.warn("audio file transcription failed", { name: f.name, err });
      return null;
    }
  }
}
