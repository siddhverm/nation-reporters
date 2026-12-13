/** Gemini / network failures that are worth a short retry and must not permanently skip the item. */
export function isTransientAiMessage(msg: string): boolean {
  return /\b503\b|\b502\b|\b504\b|service unavailable|high demand|ECONNRESET|ETIMEDOUT|EAI_AGAIN|socket hang up|fetch failed/i.test(msg);
}
