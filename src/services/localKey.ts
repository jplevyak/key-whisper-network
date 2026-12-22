import { exportKey, generateAESKey, importKey } from "@/utils/encryption";
import { db } from "@/utils/indexedDB";

const LOCAL_KEY_ID = "local";
let inFlight: Promise<CryptoKey> | null = null;

const loadOrCreate = async (): Promise<CryptoKey> => {
  const stored = await db.get("keys", LOCAL_KEY_ID);
  if (stored) return stored.cryptoKey;
  const keyData = await exportKey(await generateAESKey());
  await db.set("keys", LOCAL_KEY_ID, keyData);
  return importKey(keyData);
};

/**
 * This device's own key, for the sender's copy of group messages. Unlike a member's key, it
 * survives changes to the group and to contact keys.
 */
export const getLocalKey = (): Promise<CryptoKey> => {
  // Share concurrent calls, so that two of them can't each create a key.
  inFlight ??= loadOrCreate().finally(() => {
    inFlight = null;
  });
  return inFlight;
};
