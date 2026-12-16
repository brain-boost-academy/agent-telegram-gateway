import type { PayloadOf } from "@brain-boost-academy/agent-protocol";
import { escapeHtml, truncate } from "./markdown.ts";

export type SessionLostAction = "send" | "cancel";

export const LOST_LABEL: Record<SessionLostAction, string> = {
  send: "📨 Отправить в новую сессию",
  cancel: "✖️ Отменить",
};

/** The lost session as the user knows it: its title, else the start of its id. */
function lostName(p: PayloadOf<"session.lost">): string {
  return p.title ? `«${escapeHtml(truncate(p.title, 100))}»` : `<code>${escapeHtml(p.lost.session_id.slice(0, 8))}</code>`;
}

function filesLine(n: number): string {
  const mod10 = n % 10;
  const mod100 = n % 100;
  const word = mod10 === 1 && mod100 !== 11 ? "файл" : mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14) ? "файла" : "файлов";
  return `📎 ${n} ${word}`;
}

/** The held prompt as the user wrote it: preview text and attached files. */
function heldLines(p: PayloadOf<"session.lost">): string[] {
  const out: string[] = [];
  if (p.prompt_preview) out.push(`<blockquote>${escapeHtml(truncate(p.prompt_preview, 600))}</blockquote>`);
  if (p.attachments > 0) out.push(filesLine(p.attachments));
  return out;
}

/** The question: the session is gone, a new one is started; send the held message there? */
export function sessionLostHtml(p: PayloadOf<"session.lost">): string {
  return [
    `⚠️ Сессия ${lostName(p)} больше не существует: её история удалена (например, автоочисткой Claude Code).`,
    "Начата новая сессия, но агент в ней не помнит прежний разговор. Отправить в неё ваше сообщение?",
    ...heldLines(p),
  ].join("\n");
}

export function lostOutcomeLine(r: { by: "user" | "cancelled"; action?: SessionLostAction; elsewhere?: boolean }): string {
  if (r.by === "cancelled") return "✖️ Сообщение не отправлено";
  const base = r.action === "send" ? "📨 Отправлено в новую сессию" : r.action === "cancel" ? "✖️ Сообщение отменено" : "☑️ Ответ получен";
  return r.elsewhere ? `${base} (в другом окне)` : base;
}

/** The message after the question is answered: what happened, buttons removed. */
export function resolvedSessionLostHtml(p: PayloadOf<"session.lost">, r: Parameters<typeof lostOutcomeLine>[0]): string {
  return [`⚠️ Сессия ${lostName(p)} больше не существует, начата новая.`, ...heldLines(p), lostOutcomeLine(r)].join("\n");
}
