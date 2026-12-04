/** One stage prompt, split where every call of that stage shares a beginning. */
export interface PromptParts {
  /** Instructions and shared lists, including the break before the evidence. */
  fixed: string;
  /** Evidence that changes from call to call. */
  evidence: string;
}

export const promptText = (parts: PromptParts): string => parts.fixed + parts.evidence;
