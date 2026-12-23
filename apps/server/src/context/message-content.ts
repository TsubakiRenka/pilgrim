import { normalizeAssistantOutput } from '@pilgrim/contracts';

/**
 * Historical assistant messages may still contain the legacy internal provenance
 * header. They are never rewritten in the database; prompt/context consumers read a
 * canonical view so a model is not shown (and cannot copy) the internal wrapper.
 * User-provided text is always preserved verbatim.
 */
export function assistantContentForPrompt(content: string): string {
  return normalizeAssistantOutput(String(content ?? '')).content;
}

export function messageContentForPrompt(role: string, content: string): string {
  return role === 'assistant' ? assistantContentForPrompt(content) : String(content ?? '');
}

export function messageContentForPromptSlice(role: string, content: string, maxChars: number): string {
  return messageContentForPrompt(role, content).slice(0, maxChars);
}