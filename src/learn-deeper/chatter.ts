/**
 * Review lines that cannot carry a rule. `trivialDiscussion` already drops bare thanks and
 * approvals. This adds the short forms that still reached triage: a vote, an emoji, a mention,
 * a bot command, or a reply that only quotes one of those. A code reference, a requirement
 * word, or more than a few words stays, including inside a quote.
 */
const RULE_MARK = /\b(?:should|must|don['’]t|please|avoid|prefer|instead|why)\b/iu;
const CODE_MARK = /`[^`\n]+`|\b[\w.-]+\.[a-z][\w.-]{0,12}\b|\b[\w.-]+\/[\w./-]+/iu;
const FEW_WORDS = 6;
const EMOJI = /[\p{Extended_Pictographic}\p{Emoji_Presentation}\uFE0F\u200D]/gu;

export function trivialDiscussion(text: string): boolean {
  if (/^(?:done|fixed|updated|merged|released|agreed)[,.! ]+(?:thanks|thank you)[.! ]*$/iu.test(text.trim())) return true;
  return /^(?:(?:@\S+|\[reviewer\])\s+)?(?:thanks(?: a lot| so much| for (?:this|the (?:fix|review|feedback|report|update)))?|thank you(?: so much)?|lgtm|looks good(?: to me)?|great|nice|merged|released|done|ok(?:ay)?|cool|approved|agreed|fixed|updated)(?:\s*(?:in|as|on)\s+(?:#\d+|[a-f\d]{7,40}|v?\d+(?:\.\d+){1,3}))?[.!\s]*$/iu.test(text.trim());
}

function words(text: string): number {
  return text.split(/\s+/u).filter(word => /[\p{L}\p{N}]/u.test(word)).length;
}

export function carriesNoRule(text: string): boolean {
  const body = text.replace(/\r\n?/gu, "\n").trim();
  if (!body) return true;
  const lines = body.split("\n").map(line => line.trim()).filter(Boolean);
  if (lines.length > 0 && lines.every(line => line.startsWith(">"))) {
    return carriesNoRule(lines.map(line => line.replace(/^>\s?/u, "")).join("\n"));
  }
  if (trivialDiscussion(body)) return true;
  const plain = body.replace(EMOJI, " ").replace(/[ \t]+/gu, " ").trim();
  if (plain !== body && (!plain || trivialDiscussion(plain))) return true;
  if (RULE_MARK.test(body) || CODE_MARK.test(body)) return false;
  if (words(body) > FEW_WORDS) return false;
  if (/^(?:\+1|\+\+)[.!]*$/iu.test(plain)) return true;
  if (/^(?:@[A-Za-z0-9][\w-]*[!.]?(?:\s+@[A-Za-z0-9][\w-]*[!.]?)*)+$/u.test(plain)) return true;
  if (/^(?:\/[A-Za-z][\w-]{0,32}|@[A-Za-z0-9][\w-]*\s+[A-Za-z][\w-]{0,32})$/iu.test(plain)) return true;
  return false;
}
