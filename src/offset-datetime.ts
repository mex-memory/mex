import { z } from "zod";

const isoZ = z.string().datetime();
const isoOffset = z.string().datetime({ offset: true });

/** Zod 3 `datetime()` accepted omitted seconds such as 2026-12-01T08:30Z, and required a trailing Z. */
export const utcDateTime = z.string().refine(value => {
  if (isoZ.safeParse(value).success) return true;
  const rewritten = value.replace(/T(\d{2}:\d{2})Z$/u, "T$1:00Z");
  return rewritten !== value && isoZ.safeParse(rewritten).success;
});

/** Zod 3 `datetime({ offset: true })` accepted omitted seconds and compact ±HHMM offsets such as +0530. */
export const offsetDateTime = z.string().refine(value => {
  if (isoOffset.safeParse(value).success) return true;
  const rewritten = value
    .replace(/([+-]\d{2})(\d{2})$/u, "$1:$2")
    .replace(/T(\d{2}:\d{2})(Z|[+-]\d{2}:\d{2})$/u, "T$1:00$2");
  return rewritten !== value && isoOffset.safeParse(rewritten).success;
});
