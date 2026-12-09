import { uiLocale } from "@/src/i18n";

/**
 * When a piece of media was made, in one line, from one place.
 *
 * Every card shows this now, and it is doing real work rather than decorating:
 * a shot's folder holds five to ten videos that all badge `Scene 1 - Shot 2`,
 * and the moment each was made is the only thing that tells them apart at a
 * glance. It is also how you find the one you rendered just before lunch.
 *
 * Local time, because the user is the only person who will ever read it, and
 * short — a card has room for a line, not a sentence.
 */
export function formatMediaTimestamp(createdAt: string | null | undefined): string | null {
  if (!createdAt) return null;
  const when = new Date(createdAt);
  if (Number.isNaN(when.getTime())) return null;

  const now = new Date();
  const sameDay = when.toDateString() === now.toDateString();
  const time = when.toLocaleTimeString(uiLocale(), { hour: "2-digit", minute: "2-digit" });

  // Today needs no date, and this year needs no year — the card is short and
  // the reader already knows both.
  if (sameDay) return time;
  const date = when.toLocaleDateString(uiLocale(), {
    month: "short",
    day: "numeric",
    ...(when.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }),
  });
  return `${date} ${time}`;
}
