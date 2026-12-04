import type { Message } from '../components/message/types';
import { decodeStoredMessage } from '../../shared/storedMessage';

export interface StoredChatMessage { id: string; type: string; content: string; timestamp: string }

/** The same rendering model for history loads, reconnects, and saved streaming snapshots. */
export function restoreMessage(msg: StoredChatMessage): Message {
  if (msg.type === 'user') {
    const decoded = decodeStoredMessage(msg.content);
    return { id: msg.id, type: 'user', content: decoded.text, attachments: decoded.attachments, timestamp: msg.timestamp };
  }
  let content;
  try { const parsed = JSON.parse(msg.content); content = Array.isArray(parsed) ? parsed : [{ type: 'text', text: msg.content }]; }
  catch { content = [{ type: 'text', text: msg.content }]; }
  return { id: msg.id, type: 'assistant', content, timestamp: msg.timestamp };
}

export function upsertSavedMessage(messages: Message[], saved: StoredChatMessage, clientMessageId?: string): Message[] {
  const message = restoreMessage(saved);
  const index = messages.findIndex(m => m.id === saved.id || (clientMessageId && m.id === clientMessageId));
  if (index < 0) return [...messages, message];
  const prevMsg = messages[index];

  // Defense-in-depth: preserve live nestedTools/subagent metadata on tool_use blocks
  // if an incoming snapshot hasn't merged them yet.
  let mergedMessage = message;
  if (prevMsg.type === 'assistant' && message.type === 'assistant' && Array.isArray(prevMsg.content) && Array.isArray(message.content)) {
    const prevToolById = new Map(
      prevMsg.content.filter(b => b.type === 'tool_use').map(b => [b.id, b] as const)
    );
    mergedMessage = {
      ...message,
      content: message.content.map(block => {
        if (block.type !== 'tool_use') return block;
        const prev = prevToolById.get(block.id);
        if (!prev || prev.type !== 'tool_use') return block;
        return {
          ...block,
          nestedTools: block.nestedTools?.length ? block.nestedTools : prev.nestedTools,
          subagentModel: block.subagentModel || prev.subagentModel,
          subagentEffort: block.subagentEffort || prev.subagentEffort,
          subagentStatus: block.subagentStatus || prev.subagentStatus,
        };
      }),
    };
  }

  const next = [...messages];
  next[index] = mergedMessage;
  return next;
}
