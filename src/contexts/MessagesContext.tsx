import React, {
  createContext,
  useContext,
  useState,
  useEffect,
  useCallback,
  useLayoutEffect,
  useRef, // Import useRef
} from "react";
import { flushSync } from "react-dom";
import { Contact, useContacts, ContactOrGroup, Group } from "./ContactsContext";
import { encryptMessage, decryptMessage } from "@/utils/encryption";
import { useToast } from "@/components/ui/use-toast";
import {
  loadMessagesFromStorage,
  mergeReceivedMessages,
  saveMessagesToStorage,
} from "@/services/messageStorage";
import { getLocalKey } from "@/services/localKey";
import { nextRetryDelay } from "@/utils/retryDelay";
import { fingerprint } from "@/services/replayProtection";
import { putMessage } from "@/services/apiService"; // Import the new service
import { useMessagePolling } from "@/hooks/useMessagePolling";
import { useAuth } from "./AuthContext";
import { updateAppBadge, clearAppBadgeExplicitly } from "@/utils/appBadge";

// Define the structure of the content being encrypted/decrypted
export interface MessageContent {
  // Added when sending; see replayProtection. Older versions neither send nor read these.
  to?: string;
  id?: string;

  message: string;
  group?: string; // Optional: name of the group if it's a group message
  groupId?: string; // Optional: id of the group if it's a group message

  introductionKey?: string; // Base64 encoded exported key for introduction
  fileTransfer?: {
    transferId: string;
    filename: string;
    size: number;
    mimeType: string;
    chunkSize: number;
    iv: string;
    checksum: string;
    maskedFilename: string;
    key?: string; // Optional ephemeral key
  };
}

// Export the Message interface
export interface Message {
  id: string; // This will be the local message ID, not the server hash
  contactId: string;
  groupId?: string; // If message is part of an existing group chat, this is the group's ID.
  groupContextName?: string; // If message is received from a contact with a group context, this is the group name.
  groupContextId?: string; // If message is received from a contact with a group context, this is the group id.
  content: string; // Encrypted MessageContent (JSON stringified)
  timestamp: string;
  sent: boolean; // true if sent by user, false if received
  read: boolean;
  pending?: boolean; // True if the message is pending send to the server
  deliveredTo?: string[]; // For a pending group message: IDs of members who already got it
  originalSenderId?: string; // ID of the original sender (for received group messages)
  forwarded?: boolean; // True if the message was forwarded
  forwardedPath?: string[]; // Array of contact IDs representing the forwarding path
  hasAttachedKey?: boolean; // Metadata to track if message has an attached key
  hasFileKey?: boolean; // Whether it holds a file key. Undefined in messages from older versions
  unverified?: boolean; // Lacks the marks this contact normally sends, so it may be a replay
  usesLocalKey?: boolean; // Encrypted with this device's own key (see getLocalKey)
}

/** The contact who sent a received message. Older versions did not set originalSenderId. */
const getSenderId = (message: Message): string =>
  message.originalSenderId ?? message.contactId;

interface MessagesContextType {
  messages: Record<string, Message[]>; // Keyed by itemId (contactId or groupId)
  sendMessage: (
    itemId: string,
    textContent: string,
    options?: {
      introductionKey?: string;
      fileTransfer?: MessageContent['fileTransfer'];
    },
  ) => Promise<string | null>;
  forwardMessage: (
    messageId: string,
    originalItemId: string,
    targetItemId: string,
  ) => Promise<boolean>;
  getDecryptedContent: (message: Message) => Promise<MessageContent | null>;
  markAsRead: (itemId: string, messageId: string) => void;
  deleteMessage: (itemId: string, messageId: string) => void;
  clearHistory: (itemId: string) => void;
  moveContextualMessagesToGroup: (
    sourceContactId: string,
    targetGroup: Group,
  ) => Promise<void>;
  deleteMessagesFromSenderInGroups: (senderContactId: string) => void;
  reEncryptMessagesForKeyChange: (
    contactId: string,
    oldKey: CryptoKey,
    newKey: CryptoKey,
  ) => Promise<void>;

  stripAttachedKey: (messageId: string, contactId: string) => Promise<void>;
  stripFileKey: (messageId: string, contactId: string) => Promise<void>;
  stripAllKeys: (messageId: string, itemId: string) => Promise<void>;
  deleteAllMessages: () => void;
  pendingMessageCount: number;
}

// Type for the response from /api/get-messages
// This might need to be updated if server starts returning group info for messages
interface GetMessagesApiResponse {
  results: {
    message_id: string; // This is the encrypted request ID (e.g., encrypted "sending to key generator")
    message: string; // Base64 encoded encrypted message content
    timestamp: string; // ISO timestamp from backend
  }[];
}

const MessagesContext = createContext<MessagesContextType | undefined>(
  undefined,
);

// Mock storage functions moved to messageStorage.ts

export const MessagesProvider = ({
  children,
}: {
  children: React.ReactNode;
}) => {
  const [messages, setMessages] = useState<Record<string, Message[]>>({});
  const { getContactKey, listItems, activeItem, getPutRequestId } = // Added getPutRequestId
    useContacts();
  const { toast } = useToast();
  const { isAuthenticated, isSecurityContextEstablished } = useAuth(); // Get auth and security status
  const [pendingMessageCount, setPendingMessageCount] = useState(0); // State for pending message count
  const [unreadMessageCount, setUnreadMessageCount] = useState(0); // State for unread message count
  const isSendingPendingRef = useRef(false); // Ref to track if sendPendingMessages is active
  // Conversations whose last send failed, by item ID
  const retriesRef = useRef(
    new Map<string, { attempted: Set<string>; delay: number; retryAt: number }>(),
  );
  const isUpgradedRef = useRef(false); // Whether upgradeStoredMessages has run since loading
  // Fetching logic and refs moved to useMessagePolling hook

  // True only once stored messages have loaded. Until then nothing may be saved or received,
  // because saving would overwrite them.
  const [isLoaded, setIsLoaded] = useState(false);
  const messagesRef = useRef(messages);
  const isLoadedRef = useRef(isLoaded);
  const saveQueueRef = useRef<Promise<void>>(Promise.resolve());

  useLayoutEffect(() => {
    messagesRef.current = messages;
    isLoadedRef.current = isLoaded;
  }, [messages, isLoaded]);

  // Saves one at a time, so an older save can never finish after a newer one.
  const queueSave = useCallback((snapshot: Record<string, Message[]>) => {
    const save = saveQueueRef.current.then(() => saveMessagesToStorage(snapshot));
    saveQueueRef.current = save.catch(() => {}); // A failure must not block later saves
    return save;
  }, []);

  // Adds received messages and resolves once they are safely stored. Rejects if saving fails,
  // in which case they must not be acknowledged. Returns whether any were new.
  const receiveMessages = useCallback(
    async (received: Message[]): Promise<boolean> => {
      // After a logout the in-memory messages are empty, and saving them would erase the history.
      if (!isLoadedRef.current) throw new Error("Messages are not loaded.");
      const before = messagesRef.current;
      flushSync(() => setMessages((prev) => mergeReceivedMessages(prev, received)));
      const after = messagesRef.current;
      await queueSave(after);
      return after !== before;
    },
    [queueSave],
  );

  // Load messages from IndexedDB on init
  useEffect(() => {
    if (!isAuthenticated || !isSecurityContextEstablished) {
      if (Object.keys(messages).length > 0) { // Only log if there was data
        console.info("MessagesContext: Load blocked, user not fully authenticated or security context not established.");
      }
      setMessages({}); // Clear messages if not fully ready
      setIsLoaded(false);
      return;
    }
    console.log("MessagesContext: Loading messages as user is authenticated and security context is established.");
    let cancelled = false;
    const loadMessages = async () => {
      try {
        const loadedMessages = await loadMessagesFromStorage();
        if (cancelled) return;
        setMessages(loadedMessages ?? {});
        setIsLoaded(true);
      } catch (error) {
        console.error("Error loading messages:", error);
        toast({
          title: "Error",
          description: "Could not load your messages",
          variant: "destructive",
        });
      }
    };

    loadMessages();
    return () => {
      cancelled = true;
    };
  }, [isAuthenticated, isSecurityContextEstablished, toast]);

  // Save messages to IndexedDB whenever they change
  useEffect(() => {
    if (!isAuthenticated || !isSecurityContextEstablished) {
      if (Object.keys(messages).length > 0) { // Only log if there was something to save
        console.info("MessagesContext: Save blocked, user not fully authenticated or security context not established.");
      }
      return; // Don't save if not fully ready
    }
    if (!isLoaded) return;
    console.log("MessagesContext: Saving messages as user is authenticated and security context is established.");
    queueSave(messages).catch((error) => {
      console.error("Failed to save messages to storage:", error);
      toast({
        title: "Save Error",
        description: "Your messages could not be saved on this device.",
        variant: "destructive",
      });
    });
    sendPendingMessages();
  }, [messages, isLoaded, isAuthenticated, isSecurityContextEstablished, queueSave, toast]);

  // useEffect to calculate and update pending message count whenever messages change
  useEffect(() => {
    let count = 0;
    for (const itemId in messages) {
      if (Object.prototype.hasOwnProperty.call(messages, itemId)) {
        messages[itemId].forEach(message => {
          if (message.sent && message.pending) {
            count++;
          }
        });
      }
    }
    setPendingMessageCount(count);
    // console.log("MessagesContext: Updated pending message count:", count); // For debugging
  }, [messages]);

  // useEffect to calculate and update unread message count whenever messages change
  useEffect(() => {
    let count = 0;
    for (const itemId in messages) {
      if (Object.prototype.hasOwnProperty.call(messages, itemId)) {
        messages[itemId].forEach(message => {
          if (!message.sent && !message.read) { // Received and unread
            count++;
          }
        });
      }
    }
    setUnreadMessageCount(count);
    // console.log("MessagesContext: Updated unread message count:", count); // For debugging
  }, [messages]);

  // useEffect to update the app badge when unreadMessageCount changes or auth status changes
  useEffect(() => {
    if (isAuthenticated && isSecurityContextEstablished) {
      updateAppBadge(unreadMessageCount); // Client updates badge based on its source of truth

      // Tell the service worker to clear its push-based badge counter
      if (navigator.serviceWorker && navigator.serviceWorker.controller) {
        navigator.serviceWorker.controller.postMessage({ type: 'CLEAR_PUSH_BADGE_COUNT' });
        console.log("MessagesContext: Sent CLEAR_PUSH_BADGE_COUNT to service worker.");
      } else {
        console.log("MessagesContext: Service worker controller not available to send CLEAR_PUSH_BADGE_COUNT.");
      }
    } else {
      // If user logs out or security context is lost, clear the badge.
      clearAppBadgeExplicitly();
    }
  }, [unreadMessageCount, isAuthenticated, isSecurityContextEstablished]);

  // Use the message polling hook - it runs automatically
  // Its effectiveness will depend on activeItem, which becomes null if not authenticated due to ContactsContext changes.
  // And on isAuthenticated & isSecurityContextEstablished for its internal fetch operations.
  useMessagePolling({
    receiveMessages,
    getMessages: useCallback(() => messagesRef.current, []),
    enabled: isLoaded,
    activeItemId: activeItem?.id,
  });

  // Send a message to a contact or group
  const sendMessage = async (
    itemId: string, // Can be contactId or groupId
    textContent: string,
    options?: {
      introductionKey?: string;
      fileTransfer?: MessageContent['fileTransfer'];
    },
  ): Promise<string | null> => {
    const item = listItems.find((i) => i.id === itemId);
    if (!item) {
      toast({
        title: "Error",
        description: "Recipient not found.",
        variant: "destructive",
      });
      return null;
    }

    const localMessageIdBase = `local-${Date.now()}-${Math.random().toString(36).substring(2, 9)}`;

    if (item.itemType === "contact") {
      const contact = item as Contact;
      try {
        const key = await getContactKey(contact.id);
        if (!key) {
          toast({
            title: "Error",
            description: `Could not find encryption key for ${contact.name}.`,
            variant: "destructive",
          });
          return null;
        }
        // ENCRPTION FOR SERVER (Includes attached key and file transfer)
        const messageContentForServer: MessageContent = {
          message: textContent,
          introductionKey: options?.introductionKey,
          fileTransfer: options?.fileTransfer,
        };
        const encryptedMessageBase64 = await encryptMessage(
          JSON.stringify(messageContentForServer),
          key,
        );

        // We store the full message locally (including attached keys if any) initially to ensure `sendPendingMessages`
        // has the complete payload to send to the server.
        // Attached keys are stripped once it has been sent (see `sendPendingMessages`).

        const newMessageWithKey: Message = {
          id: `${localMessageIdBase}-c-${contact.id}`,
          contactId: contact.id,
          content: encryptedMessageBase64, // Contains key
          timestamp: new Date().toISOString(),
          sent: true,
          read: true,
          pending: true,
          hasAttachedKey: !!options?.introductionKey,
          hasFileKey: !!options?.fileTransfer?.key,
        };

        setMessages((prev) => ({
          ...prev,
          [contact.id]: [...(prev[contact.id] || []), newMessageWithKey],
        }));
        return newMessageWithKey.id;
      } catch (error) {
        console.error(
          `Error sending message to contact ${contact.name}:`,
          error,
        );
        toast({
          title: "Error",
          description: `Could not send message to ${contact.name}.`,
          variant: "destructive",
        });
        return null;
      }
    } else if (item.itemType === "group") {
      const group = item as Group;
      if (group.memberIds.length === 0) {
        toast({
          title: "Cannot Send",
          description: "Group has no members.",
          // variant: "info", // "info" is not a valid variant
        });
        return null;
      }

      const groupMessageContent: MessageContent = {
        message: textContent,
        group: group.name,
        groupId: group.id,
        introductionKey: options?.introductionKey,
        fileTransfer: options?.fileTransfer,
      };
      const localEncryptedMessage = await encryptMessage(
        JSON.stringify(groupMessageContent),
        await getLocalKey(),
      );

      const localGroupMessage: Message = {
        id: `${localMessageIdBase}-g-${group.id}`,
        contactId: group.id, // For sender's view, contactId is the groupId
        groupId: group.id,
        content: localEncryptedMessage,
        timestamp: new Date().toISOString(),
        sent: true,
        read: true,
        pending: true, // Initially pending, will be updated after attempts
        hasAttachedKey: !!options?.introductionKey,
        hasFileKey: !!options?.fileTransfer?.key,
        usesLocalKey: true,
      };
      setMessages((prev) => ({
        ...prev,
        [group.id]: [...(prev[group.id] || []), localGroupMessage],
      }));

      return localGroupMessage.id; // Local save is successful
    }
    // Should not reach here if item is found
    return null;
  };

  // Forward a message to another contact or group
  const forwardMessage = async (
    messageId: string,
    originalItemId: string, // contactId or groupId from where the message is being forwarded
    targetItemId: string, // contactId or groupId to forward to
  ): Promise<boolean> => {
    try {
      const originalItemMessages = messages[originalItemId] || [];
      const originalMessage = originalItemMessages.find(
        (m) => m.id === messageId,
      );
      if (!originalMessage) {
        toast({
          title: "Error",
          description: "Could not find the message to forward.",
          variant: "destructive",
        });
        return false;
      }

      const decryptedMessageContent =
        await getDecryptedContent(originalMessage);
      if (!decryptedMessageContent || !decryptedMessageContent.message) {
        toast({
          title: "Error",
          description: "Could not decrypt the message to forward.",
          variant: "destructive",
        });
        return false;
      }

      return !!(await sendMessage(targetItemId, decryptedMessageContent.message, {
        introductionKey: decryptedMessageContent.introductionKey,
      }));
    } catch (error) {
      console.error("Error forwarding message:", error);
      toast({
        title: "Error",
        description: "Could not send message",
        variant: "destructive",
      });
      return false;
    }
  };

  // Get decrypted content of a message
  const getDecryptedContent = async (
    message: Message,
  ): Promise<MessageContent | null> => {
    try {
      if (message.sent && message.groupId && !message.usesLocalKey) {
        // Older versions used the key of whoever was the first member at the time.
        const group = listItems.find((i) => i.id === message.groupId) as Group | undefined;
        const contactIds = listItems.filter((i) => i.itemType === "contact").map((i) => i.id);
        for (const id of new Set([...(group?.memberIds ?? []), ...contactIds])) {
          const memberKey = await getContactKey(id);
          const content = memberKey && (await _decryptMessageContent(message.content, memberKey));
          if (content) return content;
        }
        return null;
      }

      const key = message.usesLocalKey
        ? await getLocalKey()
        : await getContactKey(getSenderId(message));

      if (!key) {
        return null;
      }
      const decryptedJson = await decryptMessage(message.content, key);
      return JSON.parse(decryptedJson) as MessageContent;
    } catch (error) {
      console.error("Error decrypting message:", error, message);
      // Ensure a null is returned on error, matching the Promise type
      return null;
    }
  };

  // Mark a message as read
  const markAsRead = (itemId: string, messageId: string) => {
    setMessages((prev) => {
      const itemMessages = prev[itemId] || [];
      // Only mark received messages as read
      const updatedMessages = itemMessages.map((m) =>
        m.id === messageId && !m.sent ? { ...m, read: true } : m,
      );
      return { ...prev, [itemId]: updatedMessages };
    });
  };

  // Delete a message
  const deleteMessage = (itemId: string, messageId: string) => {
    setMessages((prev) => {
      const itemMessages = prev[itemId] || [];
      const updatedMessages = itemMessages.filter((m) => m.id !== messageId);
      if (updatedMessages.length === 0) {
        const { [itemId]: _, ...rest } = prev; // Remove item if no messages left
        return rest;
      }
      return { ...prev, [itemId]: updatedMessages };
    });
  };

  // Clear message history for a contact or group
  const clearHistory = (itemId: string) => {
    setMessages((prev) => {
      const { [itemId]: _, ...rest } = prev;
      return rest;
    });

    toast({
      title: "Conversation Cleared",
      description: "All messages have been deleted",
    });
  };



  // Encrypts new content for a stored message. Returns the fields to update, or null if there is no key.
  const encryptForStorage = async (
    message: Message,
    content: MessageContent,
  ): Promise<Partial<Message> | null> => {
    const usesLocalKey = message.sent && !!message.groupId;
    const key = usesLocalKey
      ? await getLocalKey()
      : await getContactKey(getSenderId(message));
    if (!key) return null;
    return {
      content: await _encryptMessageContent(content, key),
      usesLocalKey,
      hasAttachedKey: !!content.introductionKey,
      hasFileKey: !!content.fileTransfer?.key,
    };
  };

  const stripKeys = async (
    messageId: string,
    itemId: string,
    keys: { introduction?: boolean; file?: boolean },
  ) => {
    const message = messagesRef.current[itemId]?.find((m) => m.id === messageId);
    if (!message) return;
    try {
      const content = await getDecryptedContent(message);
      if (!content) return;
      const stripped = { ...content };
      if (keys.introduction) delete stripped.introductionKey;
      if (keys.file && stripped.fileTransfer) {
        stripped.fileTransfer = { ...stripped.fileTransfer };
        delete stripped.fileTransfer.key;
      }
      const update = await encryptForStorage(message, stripped);
      if (update) updateMessageNow(itemId, messageId, (m) => ({ ...m, ...update }));
    } catch (e) {
      console.error("Error stripping keys from message:", e);
    }
  };

  const stripAttachedKey = (messageId: string, itemId: string) =>
    stripKeys(messageId, itemId, { introduction: true });
  const stripFileKey = (messageId: string, itemId: string) =>
    stripKeys(messageId, itemId, { file: true });
  const stripAllKeys = (messageId: string, itemId: string) =>
    stripKeys(messageId, itemId, { introduction: true, file: true });

  // Brings messages from older versions up to date: records which ones hold a file key, and moves
  // sent group messages to the local key while a member's key can still decrypt them.
  const upgradeStoredMessages = async () => {
    const updates = new Map<string, { from: string; update: Partial<Message> }>();
    for (const message of Object.values(messagesRef.current).flat()) {
      const needsLocalKey = message.sent && !!message.groupId && !message.usesLocalKey;
      if (message.hasFileKey !== undefined && !needsLocalKey) continue;
      const content = await getDecryptedContent(message);
      if (!content) continue;
      const update = needsLocalKey
        ? await encryptForStorage(message, content)
        : { hasFileKey: !!content.fileTransfer?.key };
      if (update) updates.set(message.id, { from: message.content, update });
    }
    if (updates.size === 0) return;
    setMessages((prev) =>
      Object.fromEntries(
        Object.entries(prev).map(([itemId, list]) => [
          itemId,
          list.map((m) => {
            const entry = updates.get(m.id);
            // Skip messages that changed in the meantime.
            return entry && entry.from === m.content ? { ...m, ...entry.update } : m;
          }),
        ]),
      ),
    );
  };

  useEffect(() => {
    if (!isLoaded) {
      isUpgradedRef.current = false;
    } else if (!isUpgradedRef.current && listItems.length > 0) {
      isUpgradedRef.current = true;
      upgradeStoredMessages().catch((e) => console.error("Could not upgrade stored messages:", e));
    }
  });

  // Updates a message so that messagesRef reflects it as soon as this returns. Otherwise the next
  // sendPendingMessages run could still see a message as unsent and send it again.
  const updateMessageNow = (
    itemId: string,
    messageId: string,
    update: (message: Message) => Message,
  ) => {
    flushSync(() =>
      setMessages((prev) =>
        prev[itemId]
          ? {
              ...prev,
              [itemId]: prev[itemId].map((m) => (m.id === messageId ? update(m) : m)),
            }
          : prev,
      ),
    );
  };

  // Sends one message to one contact. Can be repeated safely: the recipient recognizes the ID.
  const sendToContact = async (contactId: string, message: Message, content: MessageContent) => {
    const key = await getContactKey(contactId);
    const to = await getPutRequestId(contactId);
    if (!key || !to) throw new Error("No key for this contact.");
    const marked: MessageContent = { ...content, to, id: await fingerprint(message.id) };
    await putMessage(to, await encryptMessage(JSON.stringify(marked), key));
  };

  // Doubles the wait after each round that leaves messages unsent, and resets once all are sent.
  const recordSendResult = (itemId: string, attempted: Message[]) => {
    const ids = new Set(attempted.map((m) => m.id));
    const failed = messagesRef.current[itemId]?.some((m) => m.pending && ids.has(m.id));
    if (!failed) {
      retriesRef.current.delete(itemId);
      return;
    }
    const delay = nextRetryDelay(retriesRef.current.get(itemId)?.delay);
    retriesRef.current.set(itemId, { attempted: ids, delay, retryAt: Date.now() + delay });
  };

  // Send pending messages
  const sendPendingMessages = useCallback(async () => {
    if (isSendingPendingRef.current) {
      console.log("sendPendingMessages: Already in progress, skipping.");
      return;
    }
    if (pendingMessageCount === 0) {
      return;
    }
    isSendingPendingRef.current = true;
    console.log(`sendPendingMessages: Starting to process up to ${pendingMessageCount} pending messages.`);

    try {
      let changesMadeOverall = false;
      // Operate on a snapshot of the latest messages, which may be newer than this closure's.
      const currentMessagesSnapshot = messagesRef.current;

      for (const itemIdKey in currentMessagesSnapshot) {
        if (
          !Object.prototype.hasOwnProperty.call(
            currentMessagesSnapshot,
            itemIdKey,
          )
        )
          continue;

        const item = listItems.find((i) => i.id === itemIdKey);
        if (!item) {
          console.warn(
            `sendPendingMessages: Item ${itemIdKey} not found in listItems, skipping its messages.`,
          );
          continue;
        }

        const itemMessages = currentMessagesSnapshot[itemIdKey];
        const pendingMessagesInItem = itemMessages.filter(
          (m) => m.pending && m.sent,
        );

        if (pendingMessagesInItem.length === 0) continue;

        // While waiting to retry, only a new message triggers an attempt. The whole conversation
        // is then retried in order, so that messages don't overtake each other.
        const retry = retriesRef.current.get(itemIdKey);
        if (
          retry &&
          Date.now() < retry.retryAt &&
          pendingMessagesInItem.every((m) => retry.attempted.has(m.id))
        ) {
          continue;
        }

        console.log(
          `sendPendingMessages: Processing ${pendingMessagesInItem.length} pending messages for ${item.itemType} ${item.name} (ID: ${itemIdKey})`,
        );

        if (item.itemType === "contact") {
          const contact = item as Contact;
          const contactKey = await getContactKey(contact.id);
          if (!contactKey) {
            console.warn(
              `sendPendingMessages: Key not found for contact ${contact.name}, skipping messages.`,
            );
            recordSendResult(itemIdKey, pendingMessagesInItem);
            continue;
          }
          let contactMessagesUpdated = false;

          for (const message of pendingMessagesInItem) {
            try {
              const content = await getDecryptedContent(message);
              if (!content) throw new Error("Could not decrypt the pending message.");
              await sendToContact(contact.id, message, content);
              console.log(
                `sendPendingMessages: Successfully sent message ID: ${message.id} to contact: ${contact.name}`,
              );
              // Update this specific message's pending status using functional update
              // AND strip the key if it was a sender-side attached key
              const hadKey = message.hasAttachedKey || message.hasFileKey;

              // An attached key is stripped right after this.
              updateMessageNow(contact.id, message.id, (m) => ({ ...m, pending: false }));

              // Post-send cleanup: Strip the key to enforce ephemeral nature.
              if (hadKey) await stripAllKeys(message.id, contact.id);

              contactMessagesUpdated = true; // Flag that at least one message was processed
            } catch (sendError: any) {
              if (sendError.message && sendError.message.startsWith("API error")) {
                console.error(
                  `sendPendingMessages: Failed to send message ID: ${message.id} to ${contact.name}. ${sendError.message}`,
                );
              } else {
                console.error(
                  `sendPendingMessages: Error sending message ID: ${message.id} to ${contact.name}:`,
                  sendError,
                );
              }
            }
          }
          if (contactMessagesUpdated) changesMadeOverall = true;

        } else if (item.itemType === "group") {
          const group = item as Group;
          let groupMessagesLocallyUpdated = false;

          for (const message of pendingMessagesInItem) {
            if (!message.groupId || message.contactId !== group.id) {
              console.warn(
                `sendPendingMessages: Skipping malformed group message ${message.id}`,
              );
              continue;
            }
            console.log(
              `sendPendingMessages: Processing group message ID: ${message.id} for group: ${group.name}`,
            );
            const decryptedMessage = await getDecryptedContent(message);

            if (!decryptedMessage) {
              console.error(
                `sendPendingMessages: Cannot process group message ${message.id}: decryption failed.`,
              );
              continue;
            }

            let allMemberSendsSuccessful = true;
            const deliveredTo = new Set(message.deliveredTo);
            for (const memberId of group.memberIds) {
              if (deliveredTo.has(memberId)) continue; // Only retry members who don't have it yet
              const memberContact = listItems.find(
                (i) => i.id === memberId && i.itemType === "contact",
              ) as Contact | undefined;
              if (!memberContact) {
                console.warn(
                  `sendPendingMessages: Group member ${memberId} not found. Skipping send for this member.`,
                );
                allMemberSendsSuccessful = false;
                continue;
              }
              const memberKey = await getContactKey(memberId);
              if (!memberKey) {
                console.warn(
                  `sendPendingMessages: No key for group member ${memberContact.name}. Skipping.`,
                );
                allMemberSendsSuccessful = false;
                continue;
              }
              try {
                await sendToContact(memberId, message, decryptedMessage);
                deliveredTo.add(memberId);
                updateMessageNow(group.id, message.id, (m) => ({
                  ...m,
                  deliveredTo: [...deliveredTo],
                }));
              } catch (memberError: any) {
                if (memberError.message && memberError.message.startsWith("API error")) {
                  console.error(
                    `sendPendingMessages: API error sending to group member ${memberContact.name}: ${memberError.message}`,
                  );
                } else {
                  console.error(
                    `sendPendingMessages: Error sending to group member ${memberContact.name}:`,
                    memberError,
                  );
                }
                allMemberSendsSuccessful = false;
              }
            }
            if (allMemberSendsSuccessful) {
              console.log(
                `sendPendingMessages: Successfully sent group message ID: ${message.id} to all members of ${group.name}`,
              );
              // Update this specific message's pending status using functional update
              updateMessageNow(group.id, message.id, (m) => ({
                ...m,
                pending: false,
                deliveredTo: undefined,
              }));
              if (message.hasAttachedKey || message.hasFileKey) {
                await stripAllKeys(message.id, group.id);
              }
              groupMessagesLocallyUpdated = true;
            } else {
              console.warn(
                `sendPendingMessages: Group message ID: ${message.id} was not successful for all members. It will be retried for the others.`,
              );
            }
          }
          if (groupMessagesLocallyUpdated) changesMadeOverall = true;
        }
        recordSendResult(itemIdKey, pendingMessagesInItem);
      }
      // No explicit overall setMessages(newState) needed if all updates are functional.
      // The changesMadeOverall flag can be used for logging or other side effects if necessary.
      if (changesMadeOverall) {
        console.log("sendPendingMessages: Some pending messages were processed.");
      } else {
        console.log("sendPendingMessages: No pending messages required processing or updates.");
      }
    } catch (error) {
      console.error("sendPendingMessages: An unexpected error occurred:", error);
    } finally {
      isSendingPendingRef.current = false;
      console.log("sendPendingMessages: Finished processing.");
    }
  }, [
    messages, // messages is a dependency because we read it for the snapshot
    listItems,
    getContactKey,
    getPutRequestId,
    toast, // Though not directly used in this version, keeping it if toasts are re-added
    getDecryptedContent, // Added as it's used
    // encryptMessage is used, ensure it's stable or add if it's from context/props
    getContactKey,
    getPutRequestId, // Added dependency
    toast,
    // encryptMessage and decryptMessage are not direct dependencies of retryPendingMessages
    // but are used by getDecryptedContent and in the loop.
    // However, since they are stable utils, they don't need to be in the dep array.
    // If they were context methods, they would be.
    pendingMessageCount, // Added dependency
    stripAllKeys,
  ]);

  useEffect(() => {
    const intervalId = setInterval(() => {
      sendPendingMessages();
    }, 1000); // every second

    return () => clearInterval(intervalId);
  }, [sendPendingMessages]);

  // Don't wait out the delay once the network is back.
  useEffect(() => {
    const retryNow = () => retriesRef.current.clear();
    window.addEventListener("online", retryNow);
    return () => window.removeEventListener("online", retryNow);
  }, []);

  const moveContextualMessagesToGroup = async (
    sourceContactId: string,
    targetGroup: Group,
  ) => {
    setMessages((prevMessages) => {
      const newMessagesState = { ...prevMessages };
      const sourceMessages = newMessagesState[sourceContactId] || [];
      const messagesToMove: Message[] = [];
      const remainingSourceMessages: Message[] = [];

      for (const msg of sourceMessages) {
        if (msg.groupContextId === targetGroup.id) {
          const movedMessage = { ...msg };
          movedMessage.groupId = targetGroup.id;
          delete movedMessage.groupContextName; // Clear the context name
          delete movedMessage.groupContextId; // Clear the context id

          if (movedMessage.sent) {
            // Message sent by current user
            movedMessage.contactId = targetGroup.id; // Associate with group for sender's view
          } else {
            // Message received from the contact
            // contactId remains the sourceContactId (actual sender)
            movedMessage.originalSenderId = sourceContactId;
          }
          messagesToMove.push(movedMessage);
        } else {
          remainingSourceMessages.push(msg);
        }
      }

      if (messagesToMove.length > 0) {
        newMessagesState[sourceContactId] = remainingSourceMessages;
        newMessagesState[targetGroup.id] = [
          ...(newMessagesState[targetGroup.id] || []),
          ...messagesToMove,
        ].sort(
          (a, b) =>
            new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime(),
        ); // Keep messages sorted

        if (remainingSourceMessages.length === 0) {
          delete newMessagesState[sourceContactId];
        }
        toast({
          title: "Messages Moved",
          description: `${messagesToMove.length} message(s) moved to group "${targetGroup.name}".`,
        });
      }
      return newMessagesState;
    });
  };

  const deleteMessagesFromSenderInGroups = (senderContactId: string) => {
    setMessages((prevMessages) => {
      const newMessagesState = { ...prevMessages };
      let changed = false;

      for (const itemId in newMessagesState) {
        if (Object.prototype.hasOwnProperty.call(newMessagesState, itemId)) {
          const item = listItems.find((i) => i.id === itemId);
          // Only process if the itemId corresponds to a group
          if (item && item.itemType === "group") {
            const originalGroupMessages = newMessagesState[itemId];
            const filteredGroupMessages = originalGroupMessages.filter(
              (msg) => {
                // Keep message if it's not from the specified senderContactId
                // This primarily targets received messages in a group.
                return !(!msg.sent && getSenderId(msg) === senderContactId);
              },
            );

            if (filteredGroupMessages.length < originalGroupMessages.length) {
              if (filteredGroupMessages.length === 0) {
                delete newMessagesState[itemId];
              } else {
                newMessagesState[itemId] = filteredGroupMessages;
              }
              changed = true;
            }
          }
        }
      }
      if (changed) {
        toast({
          title: "Group Messages Cleaned",
          description: `Messages from a contact (whose key changed or was deleted) have been removed from relevant groups.`,
        });
      }
      return changed ? newMessagesState : prevMessages;
    });
  };

  // Helper to decrypt with a specific key
  const _decryptMessageContent = async (
    encryptedContent: string,
    key: CryptoKey,
  ): Promise<MessageContent | null> => {
    try {
      const decryptedJson = await decryptMessage(encryptedContent, key);
      return JSON.parse(decryptedJson) as MessageContent;
    } catch (error) {
      console.error("Helper decryption failed:", error);
      return null;
    }
  };

  // Helper to encrypt with a specific key
  const _encryptMessageContent = async (
    messageContent: MessageContent,
    key: CryptoKey,
  ): Promise<string> => {
    return encryptMessage(JSON.stringify(messageContent), key);
  };

  const reEncryptMessagesForKeyChange = async (
    contactId: string,
    oldKey: CryptoKey,
    newKey: CryptoKey,
  ) => {
    // Get a snapshot of the current messages to avoid issues with processing stale state
    // if multiple key changes happen rapidly (though unlikely).
    const currentMessages = messages; // This will be the state at the time of the call.

    let finalMessagesState = { ...currentMessages };
    let overallReEncryptedCount = 0;

    // Direct messages
    if (finalMessagesState[contactId]) {
      const directMessages = finalMessagesState[contactId];
      const reEncryptedDirectMessages: Message[] = [];
      for (const msg of directMessages) {
        const decrypted = await _decryptMessageContent(msg.content, oldKey);
        if (decrypted) {
          const reEncrypted = await _encryptMessageContent(decrypted, newKey);
          reEncryptedDirectMessages.push({ ...msg, content: reEncrypted });
          overallReEncryptedCount++;
        } else {
          // If decryption fails (e.g., content was not encrypted with oldKey, or corrupted)
          // keep the original message to avoid data loss.
          reEncryptedDirectMessages.push(msg);
          console.warn(
            `Failed to decrypt/re-encrypt direct message ${msg.id} for contact ${contactId}. Keeping original.`,
          );
        }
      }
      finalMessagesState = {
        ...finalMessagesState,
        [contactId]: reEncryptedDirectMessages,
      };
    }

    // Group messages
    for (const itemId in finalMessagesState) {
      if (Object.prototype.hasOwnProperty.call(finalMessagesState, itemId)) {
        const item = listItems.find((i) => i.id === itemId);
        // Process if it's a group AND not the same as contactId (which is direct messages, already handled)
        if (item && item.itemType === "group" && itemId !== contactId) {
          const groupMessages = finalMessagesState[itemId];
          const reEncryptedGroupMessages: Message[] = [];
          for (const msg of groupMessages) {
            // Only re-encrypt messages sent BY this contact within the group
            if (!msg.sent && getSenderId(msg) === contactId) {
              const decrypted = await _decryptMessageContent(
                msg.content,
                oldKey,
              );
              if (decrypted) {
                const reEncrypted = await _encryptMessageContent(
                  decrypted,
                  newKey,
                );
                reEncryptedGroupMessages.push({ ...msg, content: reEncrypted });
                overallReEncryptedCount++;
              } else {
                reEncryptedGroupMessages.push(msg);
                console.warn(
                  `Failed to decrypt/re-encrypt group message ${msg.id} (original sender ${contactId}) in group ${itemId}. Keeping original.`,
                );
              }
            } else {
              reEncryptedGroupMessages.push(msg);
            }
          }
          finalMessagesState = {
            ...finalMessagesState,
            [itemId]: reEncryptedGroupMessages,
          };
        }
      }
    }

    if (overallReEncryptedCount > 0) {
      toast({
        title: "Messages Re-encrypted",
        description: `${overallReEncryptedCount} message(s) were re-encrypted with the new key.`,
      });
    } else {
      toast({
        title: "Key Updated",
        description:
          "Contact key updated. No messages required re-encryption or no messages found for this contact.",
      });
    }
    setMessages(finalMessagesState); // Update state once with all changes
  };



  const deleteAllMessages = () => {
    setMessages({});
    toast({
      title: "All Messages Deleted",
      description: "All your conversations and group messages have been cleared.",
      variant: "destructive", // Or "default" if preferred
    });
  };

  return (
    <MessagesContext.Provider
      value={{
        messages,
        sendMessage,
        forwardMessage,
        getDecryptedContent,
        markAsRead,
        deleteMessage,
        clearHistory,
        moveContextualMessagesToGroup,
        deleteMessagesFromSenderInGroups,
        reEncryptMessagesForKeyChange,

        stripAttachedKey,
        stripFileKey, // Added
        stripAllKeys,
        deleteAllMessages, // Added
        pendingMessageCount, // Added
      }}
    >
      {children}
    </MessagesContext.Provider>
  );
};

export const useMessages = () => {
  const context = useContext(MessagesContext);
  if (context === undefined) {
    throw new Error("useMessages must be used within a MessagesProvider");
  }
  return context;
};
