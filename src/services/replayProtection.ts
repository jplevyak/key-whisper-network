import { arrayBufferToBase64, base64ToArrayBuffer } from "@/utils/encryption";
import { db } from "@/utils/indexedDB";

/**
 * The server is not trusted, but it could deliver a genuine message twice, or return our own
 * messages to us: both directions use the same key. So senders put two fields inside the
 * encrypted content:
 *   to - the channel the message was sent to, which must be the one it arrives on
 *   id - an ID that stays the same when sending is retried
 * and recipients remember what they have already received from each contact.
 */
export interface SeenMessages {
  fingerprints: string[];
  usesMarks: boolean; // Whether this contact has ever sent the fields above. Older versions don't
}

// Kept in the messages store under its own ID, since a new store would need a schema change that
// older versions can't open.
const recordId = (contactId: string) => `seen:${contactId}`;

const FINGERPRINT_BYTES = 12;

export const fingerprint = async (text: string): Promise<string> => {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return arrayBufferToBase64(hash.slice(0, FINGERPRINT_BYTES));
};

/** Base64 has several spellings of the same bytes. Returns the one that encryptMessage uses. */
export const canonicalCiphertext = (ciphertext: string): string => {
  try {
    return arrayBufferToBase64(base64ToArrayBuffer(ciphertext).slice().buffer);
  } catch {
    return ciphertext; // Not base64, so it can't be decrypted either
  }
};

export const loadSeen = async (contactId: string): Promise<SeenMessages> => {
  const stored = await db.get("messages", recordId(contactId));
  return stored ? JSON.parse(stored) : { fingerprints: [], usesMarks: false };
};

let queue: Promise<unknown> = Promise.resolve();

/** Runs one change at a time, so that concurrent ones don't overwrite each other. */
const enqueue = (change: () => Promise<void>): Promise<void> => {
  const result = queue.then(change);
  queue = result.catch(() => {});
  return result;
};

/** Adds to what is remembered for a contact. Call only once the messages themselves are stored. */
export const recordSeen = (contactId: string, added: SeenMessages): Promise<void> =>
  enqueue(async () => {
    const current = await loadSeen(contactId);
    const updated: SeenMessages = {
      fingerprints: [...new Set([...current.fingerprints, ...added.fingerprints])],
      usesMarks: current.usesMarks || added.usesMarks,
    };
    await db.set("messages", recordId(contactId), JSON.stringify(updated));
  });

/** For when a contact is deleted or gets a new key, which makes all earlier messages unusable. */
export const forgetSeen = (contactId: string): Promise<void> =>
  enqueue(() => db.delete("messages", recordId(contactId)));
