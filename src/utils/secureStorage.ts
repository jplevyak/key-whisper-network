import { fromByteArray, toByteArray } from "base64-js";
// Import the default db instance and alias it
import { db as defaultDbManager, type IndexedDBManager as IDBManagerType, STORES as APP_STORES } from "./indexedDB";
import { base64ToArrayBuffer } from "./encryption";


/** Thrown when stored data exists but cannot be decrypted with the current key. */
export class UnreadableDataError extends Error {
  constructor(message = "Failed to decrypt data") {
    super(message);
    this.name = "UnreadableDataError";
  }
}

// Marks a contact key encrypted by wrapKey. Not a base64 character, so older formats never match.
const WRAPPED_KEY_PREFIX = "k1:";
const AES_256_KEY_BYTES = 32;

/** Ties a wrapped key to its record, so that stored keys can't be swapped between contacts. */
const wrappedKeyContext = (id: string) => new TextEncoder().encode(`key:${id}`);

// A utility for encrypting/decrypting data with a non-extractable key
export class SecureStorage {
  private encryptionKey: CryptoKey | null = null;
  private readonly DB_NAME = "secure_storage"; // This DB is only for the "main_key" if used
  private readonly STORE_NAME = "keys";
  private readonly KEY_ID = "main_key";
  private isUsingDerivedKey = false;
  private standardKeyWasRetrievedFromStorage = false; // New flag

  // dbManager is now optional; if not provided, the default instance will be used.
  async initializeWithKey(newDerivedKey: CryptoKey, dbManager?: IDBManagerType): Promise<void> {
    const effectiveDbManager = dbManager || defaultDbManager;

    console.log("SecureStorage: Attempting to initialize with derived PRF key.");
    if (!this.encryptionKey) {
      // Data may still be under a standard key from before PRF was available.
      this.encryptionKey = await this.getStoredKey();
      this.isUsingDerivedKey = false;
    }
    const oldKey = this.encryptionKey;

    if (oldKey && !this.isUsingDerivedKey) {
      console.log("SecureStorage: Standard key in use. Re-encrypting application data with new derived key.");
      // Switch first so that saves made during re-encryption already use the new key.
      this.encryptionKey = newDerivedKey;
      try {
        await this._reEncryptAllData(oldKey, newDerivedKey, effectiveDbManager);
      } catch (error) {
        console.error("SecureStorage: Failed to re-encrypt application data. Keeping the old key.", error);
        this.encryptionKey = oldKey;
        throw error;
      }
      try {
        await this.deleteOwnDatabase(); // Also resets this.encryptionKey, which is set again below
      } catch (error) {
        // All data already uses the new key, so a leftover standard key is harmless.
        console.warn("SecureStorage: Could not delete the old standard key.", error);
      }
    }

    this.encryptionKey = newDerivedKey;
    this.isUsingDerivedKey = true;
    this.standardKeyWasRetrievedFromStorage = false; // Reset flag as derived key is now active
    console.log("SecureStorage: Successfully initialized with derived PRF key.");
  }

  /**
   * Re-encrypts all data in one transaction, so it is never left under a mix of keys.
   * Throws without changing anything if any item is unreadable with both keys.
   */
  private async _reEncryptAllData(oldKey: CryptoKey, newKey: CryptoKey, dbManager: IDBManagerType): Promise<void> {
    // Repeat until nothing uses the old key, in case a save that began before the switch landed late.
    for (let pass = 0; pass < 5; pass++) {
      const updates: { store: (typeof APP_STORES)[number]; id: string; value: CryptoKey | string }[] = [];
      for (const store of APP_STORES) {
        for (const { id, value } of await dbManager.getAllItemsInStore(store)) {
          if (typeof value !== "string" || value.length === 0) continue; // CryptoKeys are stored directly
          const isWrapped = store === "keys" && value.startsWith(WRAPPED_KEY_PREFIX);
          const read = async (key: CryptoKey): Promise<string | Uint8Array> =>
            isWrapped ? this.unwrapToBytes(key, id, value) : this.decryptWith(key, value);
          let decrypted: string | Uint8Array;
          let usesOldKey = true;
          try {
            decrypted = await read(oldKey);
          } catch {
            decrypted = await read(newKey);
            usesOldKey = false;
          }
          if (store === "keys") {
            // Also converts the oldest format, an encrypted base64 string.
            if (usesOldKey || !isWrapped) {
              const bytes = typeof decrypted === "string" ? base64ToArrayBuffer(decrypted) : decrypted;
              updates.push({ store, id, value: await this.wrapBytes(newKey, id, bytes) });
            }
          } else if (usesOldKey) {
            updates.push({ store, id, value: await this.encryptWith(newKey, decrypted as string) });
          }
        }
      }
      if (updates.length === 0) return;
      await dbManager.putAllRaw(updates);
    }
    throw new Error("Data kept changing during re-encryption.");
  }

  /** Forgets the in-memory key. Stored data and keys are not touched. */
  public clearKey(): void {
    this.encryptionKey = null;
    this.isUsingDerivedKey = false;
    this.standardKeyWasRetrievedFromStorage = false;
  }

  public getIsUsingDerivedKey(): boolean {
    return this.isUsingDerivedKey;
  }

  public getStandardKeyWasRetrievedFromStorage(): boolean {
    return this.standardKeyWasRetrievedFromStorage;
  }

  async init(): Promise<void> {
    // If encryptionKey is already set (e.g., by initializeWithKey or a previous init), don't re-initialize.
    if (this.encryptionKey) {
      if (this.isUsingDerivedKey) {
        console.log("SecureStorage.init called, but already initialized with a derived key.");
      } else {
        console.log("SecureStorage.init called, but already initialized with a standard key.");
      }
      return;
    }

    // This part will only run if encryptionKey is null, meaning neither
    // initializeWithKey nor a previous standard init has run.
    console.log("SecureStorage.init: Initializing with standard key mechanism.");
    // Try to get existing key from IndexedDB
    const storedKey = await this.getStoredKey();
    if (storedKey) {
      this.encryptionKey = storedKey;
      this.standardKeyWasRetrievedFromStorage = true; // Mark that key was retrieved
      this.isUsingDerivedKey = false; // Ensure this is false for a standard key
      console.log("SecureStorage.init: Initialized with standard key retrieved from storage.");
      return;
    }

    // Generate new key if none exists
    console.log("SecureStorage.init: No stored standard key found, generating a new one.");
    const newKey = await crypto.subtle.generateKey(
      {
        name: "AES-GCM",
        length: 256,
      },
      false, // Key is not extractable
      ["encrypt", "decrypt", "unwrapKey"],
    );

    // Store key in IndexedDB
    await this.storeKey(newKey);
    this.encryptionKey = newKey;
    this.standardKeyWasRetrievedFromStorage = false; // Mark that key was newly generated
    this.isUsingDerivedKey = false; // Ensure this is false for a standard key
    console.log("SecureStorage.init: New standard key generated and stored.");
  }

  private openOwnDatabase(): Promise<IDBDatabase> {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(this.DB_NAME, 1);
      request.onupgradeneeded = () => {
        if (!request.result.objectStoreNames.contains(this.STORE_NAME)) {
          request.result.createObjectStore(this.STORE_NAME);
        }
      };
      request.onerror = () => reject(request.error);
      request.onsuccess = () => resolve(request.result);
    });
  }

  // Errors must propagate: treating them as "no key" would replace the real key with a new one.
  private async getStoredKey(): Promise<CryptoKey | null> {
    const database = await this.openOwnDatabase();
    try {
      return await new Promise((resolve, reject) => {
        const request = database
          .transaction(this.STORE_NAME, "readonly")
          .objectStore(this.STORE_NAME)
          .get(this.KEY_ID);
        request.onerror = () => reject(request.error);
        request.onsuccess = () => resolve(request.result || null);
      });
    } finally {
      database.close(); // An open connection would block deleteOwnDatabase
    }
  }

  private async storeKey(key: CryptoKey): Promise<void> {
    const database = await this.openOwnDatabase();
    try {
      await new Promise<void>((resolve, reject) => {
        const transaction = database.transaction(this.STORE_NAME, "readwrite");
        transaction.objectStore(this.STORE_NAME).put(key, this.KEY_ID);
        transaction.oncomplete = () => resolve();
        transaction.onabort = () => reject(transaction.error);
      });
    } finally {
      database.close();
    }
  }

  async encrypt(data: string): Promise<string> {
    if (!this.encryptionKey) {
      throw new Error("SecureStorage not initialized. Call init() or initializeWithKey() first.");
    }
    return this.encryptWith(this.encryptionKey, data);
  }

  private encryptWith(key: CryptoKey, data: string): Promise<string> {
    return this.encryptBytes(key, new TextEncoder().encode(data));
  }

  private async encryptBytes(
    key: CryptoKey,
    data: Uint8Array,
    additionalData = new Uint8Array(),
  ): Promise<string> {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const encryptedData = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData },
      key,
      data as BufferSource,
    );

    // Combine IV and encrypted data
    const combined = new Uint8Array(iv.length + encryptedData.byteLength);
    combined.set(iv);
    combined.set(new Uint8Array(encryptedData), iv.length);

    return fromByteArray(combined);
  }

  async decrypt(encryptedData: string): Promise<string> {
    if (!this.encryptionKey) {
      throw new Error("SecureStorage not initialized. Call init() or initializeWithKey() first.");
    }
    return this.decryptWith(this.encryptionKey, encryptedData);
  }

  private async decryptWith(key: CryptoKey, encryptedData: string): Promise<string> {
    return new TextDecoder().decode(await this.decryptBytes(key, encryptedData));
  }

  private async decryptBytes(
    key: CryptoKey,
    encryptedData: string,
    additionalData = new Uint8Array(),
  ): Promise<Uint8Array> {
    try {
      const combined = toByteArray(encryptedData);
      const decrypted = await crypto.subtle.decrypt(
        { name: "AES-GCM", iv: combined.slice(0, 12), additionalData },
        key,
        combined.slice(12),
      );
      return new Uint8Array(decrypted);
    } catch {
      throw new UnreadableDataError();
    }
  }

  private async wrapBytes(key: CryptoKey, id: string, keyBytes: Uint8Array): Promise<string> {
    if (keyBytes.length !== AES_256_KEY_BYTES) {
      throw new Error("Expected a 256-bit key.");
    }
    return WRAPPED_KEY_PREFIX + (await this.encryptBytes(key, keyBytes, wrappedKeyContext(id)));
  }

  private unwrapToBytes(key: CryptoKey, id: string, wrapped: string): Promise<Uint8Array> {
    return this.decryptBytes(key, wrapped.slice(WRAPPED_KEY_PREFIX.length), wrappedKeyContext(id));
  }

  /** Encrypts a contact key, given as base64, for storage under this ID. */
  async wrapKey(id: string, keyData: string): Promise<string> {
    if (!this.encryptionKey) {
      throw new Error("SecureStorage not initialized. Call init() or initializeWithKey() first.");
    }
    return this.wrapBytes(this.encryptionKey, id, base64ToArrayBuffer(keyData));
  }

  /** Reverses wrapKey. The result is non-extractable. Also reads the oldest format. */
  async unwrapKey(id: string, stored: string): Promise<CryptoKey> {
    const key = this.encryptionKey;
    if (!key) {
      throw new Error("SecureStorage not initialized. Call init() or initializeWithKey() first.");
    }
    const usages: KeyUsage[] = ["encrypt", "decrypt"];
    if (stored.startsWith(WRAPPED_KEY_PREFIX) && key.usages.includes("unwrapKey")) {
      // The key's bytes never become visible to JavaScript this way.
      const combined = toByteArray(stored.slice(WRAPPED_KEY_PREFIX.length));
      try {
        return await crypto.subtle.unwrapKey(
          "raw",
          combined.slice(12),
          key,
          { name: "AES-GCM", iv: combined.slice(0, 12), additionalData: wrappedKeyContext(id) },
          "AES-GCM",
          false,
          usages,
        );
      } catch {
        throw new UnreadableDataError();
      }
    }
    // Standard keys created by older versions don't allow unwrapKey.
    const bytes = stored.startsWith(WRAPPED_KEY_PREFIX)
      ? await this.unwrapToBytes(key, id, stored)
      : base64ToArrayBuffer(await this.decryptWith(key, stored));
    return crypto.subtle.importKey("raw", bytes as BufferSource, "AES-GCM", false, usages);
  }

  async deleteOwnDatabase(): Promise<void> {
    // No need to explicitly close a DB connection here as SecureStorage doesn't keep one open.
    // It opens and closes connections for each operation (getStoredKey, storeKey).
    // However, to mitigate "blocked" errors, we introduce a small delay.
    return new Promise((resolve, reject) => {
      setTimeout(() => {
        const request = indexedDB.deleteDatabase(this.DB_NAME);
        request.onerror = (event) => {
          console.error(`Error deleting SecureStorage database ${this.DB_NAME}:`, (event.target as IDBOpenDBRequest).error);
          reject((event.target as IDBOpenDBRequest).error);
        };
        request.onsuccess = () => {
          console.log(`SecureStorage database ${this.DB_NAME} deleted successfully after delay.`);
          this.encryptionKey = null;
          this.isUsingDerivedKey = false;
          this.standardKeyWasRetrievedFromStorage = false; // Reset flag
          resolve();
        };
        request.onblocked = () => {
          console.warn(`Deletion of SecureStorage database ${this.DB_NAME} is blocked even after delay.`);
          reject(new Error(`SecureStorage database ${this.DB_NAME} deletion blocked.`));
        };
      }, 100); // 100ms delay, similar to IndexedDBManager
    });
  }
}

export const secureStorage = new SecureStorage();
