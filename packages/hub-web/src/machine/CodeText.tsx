/** Shows `code` in a note's own words as code. */
export function CodeText({ text }: { text: string }) {
  return text.split(/(`[^`\n]+`)/u).map((part, index) => index % 2 ? <code key={index}>{part.slice(1, -1)}</code> : part);
}
