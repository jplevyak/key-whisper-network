import { db } from "@/utils/indexedDB";
import { Message } from "@/contexts/MessagesContext";

type MessagesByItem = Record<string, Message[]>;

// db encrypts and decrypts the stored value, so this only handles serialization.

export const loadMessagesFromStorage = async (): Promise<MessagesByItem | null> => {
  const stored = await db.get("messages", "all");
  if (!stored) return null;
  // Older versions stored base64-encoded JSON, which never starts with "{".
  return JSON.parse(stored.startsWith("{") ? stored : atob(stored));
};

export const saveMessagesToStorage = async (
  messages: MessagesByItem,
): Promise<void> => {
  await db.set("messages", "all", JSON.stringify(messages));
};

/** Adds received messages, skipping ones already present. Returns prev if nothing changed. */
export const mergeReceivedMessages = (
  prev: MessagesByItem,
  received: Message[],
): MessagesByItem => {
  let result = prev;
  for (const message of received) {
    const itemId = message.groupId || message.contactId;
    const existing = result[itemId] || [];
    const isDuplicate = existing.some(
      (m) => m.content === message.content && m.timestamp === message.timestamp,
    );
    if (isDuplicate) continue;
    result = {
      ...result,
      [itemId]: [...existing, message].sort(
        (a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime(),
      ),
    };
  }
  return result;
};
