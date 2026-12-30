import { z } from "zod";

/**
 * Keep original timestamp bytes; normalize only a temporary candidate.
 * Fills omitted seconds and expands compact ±HHMM offsets. The strict schema
 * alone decides calendar, clock and offset validity, including Z-only mode.
 */
export function isoTimestampSchema(offset = false) {
  const strict = z.string().datetime({ offset });
  return z.string().refine((value) => {
    const candidate = value
      .replace(/(T\d{2}:\d{2})(?=[Z+-])/u, "$1:00")
      .replace(/([+-]\d{2})(\d{2})$/u, "$1:$2");
    return strict.safeParse(candidate).success;
  });
}
