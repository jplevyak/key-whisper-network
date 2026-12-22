import { secureStorage } from "./secureStorage";

interface DBSchema {
  contacts: {
    id: string;
    value: string; // encrypted contacts data
  };
  messages: {
    id: string;
    value: string; // encrypted messages data
  };
  keys: {
    id: string;
    // Encrypted by secureStorage.wrapKey. Older versions stored a CryptoKey, which browsers keep
    // unencrypted on disk and which can't be converted, because it is non-extractable.
    value: CryptoKey | string;
  };
  groups: {
    // New store for groups
    id: string;
    value: string; // encrypted group data
  };
}

const DB_NAME = "ccred_db";
const DB_VERSION = 4;
// Add 'groups' to the list of stores
export const STORES = ["contacts", "messages", "keys", "groups"] as const;

export class IndexedDBManager {
  private db: IDBDatabase | null = null;
  private initializationPromise: Promise<void> | null = null;

  async init(): Promise<void> {
    if (this.db) {
      return Promise.resolve(); // Already initialized
    }

    if (this.initializationPromise) {
      return this.initializationPromise; // Initialization in progress
    }

    // Start new initialization
    // SecureStorage initialization is now handled by AuthContext, not IndexedDBManager.
    // IndexedDBManager.init() will only ensure its own database connection is open and schema is current.

    this.initializationPromise = new Promise<void>((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, DB_VERSION);

      request.onerror = () => {
        console.error(`Error opening IndexedDB (${DB_NAME}, v${DB_VERSION}):`, request.error);
        this.initializationPromise = null; // Allow re-attempts
        reject(request.error);
      };

      request.onsuccess = () => {
        this.db = request.result;
        console.log(`Database ${DB_NAME} (v${DB_VERSION}) initialized successfully.`);

        // Listen for version changes from other tabs/windows
        this.db.onversionchange = () => {
          if (this.db) {
            this.db.close(); // Close this connection to allow upgrade
            this.db = null;
            this.initializationPromise = null; // Allow re-initialization
            console.warn(`Database ${DB_NAME} version change detected. Connection closed to allow upgrade.`);
            // Application may need to notify user or reload.
          }
        };

        // Initialization successful, resolve the promise.
        // It remains as this fulfilled promise unless close() is called.
        resolve();
      };

      request.onupgradeneeded = (event) => {
        console.log(`Upgrading database ${DB_NAME} to version ${DB_VERSION}. Old version: ${event.oldVersion}`);
        const currentDb = (event.target as IDBOpenDBRequest).result;

        STORES.forEach((storeName) => {
          if (!currentDb.objectStoreNames.contains(storeName)) {
            console.log(`Creating object store: ${storeName}`);
            currentDb.createObjectStore(storeName, { keyPath: "id" });
          }
          // TODO: Add any necessary store-specific migration logic here
          // based on event.oldVersion and DB_VERSION.
        });
        // onupgradeneeded transaction commits automatically.
        // The main initializationPromise resolves/rejects via onsuccess/onerror.
      };

      request.onblocked = (event) => {
        console.warn(`Database ${DB_NAME} open request is blocked. Ensure other connections are closed on 'versionchange'. Event:`, event);
        this.initializationPromise = null; // Allow re-attempts
        reject(new Error(`Database ${DB_NAME} open request was blocked.`));
      };
    });

    return this.initializationPromise;
  }

  async getAllItemsInStore<T extends keyof DBSchema>(
    storeName: T,
  ): Promise<{ id: string; value: DBSchema[T]["value"] }[]> {
    await this.init();
    if (!this.db) throw new Error("Database not initialized for getAllItemsInStore");

    return new Promise((resolve, reject) => {
      const transaction = this.db!.transaction(storeName, "readonly");
      const objectStore = transaction.objectStore(storeName);
      const request = objectStore.getAll(); // Gets all records from the store

      request.onerror = () => {
        console.error(`Error fetching all items from store ${storeName}:`, request.error);
        reject(request.error);
      };
      request.onsuccess = () => {
        // Ensure the result is an array, even if empty
        resolve(request.result ? (request.result as { id: string; value: DBSchema[T]["value"] }[]) : []);
      };
    });
  }

  // Removed duplicate class definition and redundant import.
  // The class definition above is the correct one.

  async set<T extends keyof DBSchema>(
    store: T,
    id: string,
    value: string, // For "keys", the key as base64
  ): Promise<void> {
    await this.init();
    if (!this.db) throw new Error("Database not initialized");

    const valueToStore =
      store === "keys"
        ? await secureStorage.wrapKey(id, value)
        : await secureStorage.encrypt(value);

    return new Promise((resolve, reject) => {
      const transaction = this.db!.transaction(store, "readwrite");
      const objectStore = transaction.objectStore(store);
      objectStore.put({ id, value: valueToStore });

      // Wait for the commit: a successful request can still be rolled back (e.g. quota exceeded).
      transaction.oncomplete = () => resolve();
      transaction.onabort = () => reject(transaction.error);
    });
  }

  /** Writes values as they are, without encrypting them, in a single transaction. */
  async putAllRaw(
    items: { store: keyof DBSchema; id: string; value: CryptoKey | string }[],
  ): Promise<void> {
    await this.init();
    if (!this.db) throw new Error("Database not initialized");

    return new Promise((resolve, reject) => {
      const transaction = this.db!.transaction(STORES, "readwrite");
      for (const { store, id, value } of items) {
        transaction.objectStore(store).put({ id, value });
      }
      transaction.oncomplete = () => resolve();
      transaction.onabort = () => reject(transaction.error);
    });
  }

  /** Throws UnreadableDataError if any stored data cannot be decrypted with the current key. */
  async verifyReadable(): Promise<void> {
    for (const store of ["contacts", "groups", "messages"] as const) {
      for (const { value } of await this.getAllItemsInStore(store)) {
        await secureStorage.decrypt(value);
      }
    }
  }

  /** IDs of keys stored unencrypted by older versions. */
  async getUnprotectedKeyIds(): Promise<string[]> {
    const items = await this.getAllItemsInStore("keys");
    return items.filter(({ value }) => typeof value !== "string").map(({ id }) => id);
  }

  async get<T extends keyof DBSchema>(
    store: T,
    id: string,
  ): Promise<
    (T extends "keys" ? { cryptoKey: CryptoKey } | null : string | null)
  > {
    await this.init();
    if (!this.db) throw new Error("Database not initialized");

    return new Promise((resolve, reject) => {
      const transaction = this.db!.transaction(store, "readonly");
      const objectStore = transaction.objectStore(store);
      const request = objectStore.get(id);

      request.onerror = () => reject(request.error);
      request.onsuccess = async () => {
        if (!request.result || request.result.value === undefined) {
          resolve(null);
          return;
        }

        const storedRecordValue = request.result.value;

        if (store === "keys") {
          if (storedRecordValue instanceof CryptoKey) {
            resolve({ cryptoKey: storedRecordValue } as any); // Stored by an older version
            return;
          }
          try {
            resolve({ cryptoKey: await secureStorage.unwrapKey(id, storedRecordValue) } as any);
          } catch (error) {
            reject(error);
          }
        } else {
          // For other stores (contacts, messages, groups), value should be an encrypted string
          if (typeof storedRecordValue !== "string") {
            reject(new Error(`Corrupted data in store ${store} for id ${id}.`));
            return;
          }
          try {
            const decryptedValue = await secureStorage.decrypt(storedRecordValue);
            resolve(decryptedValue as any);
          } catch (error) {
            // Never report this as "no data": callers would then overwrite it.
            reject(error);
          }
        }
      };
    });
  }

  async delete<T extends keyof DBSchema>(store: T, id: string): Promise<void> {
    await this.init();
    if (!this.db) throw new Error("Database not initialized");

    return new Promise((resolve, reject) => {
      const transaction = this.db!.transaction(store, "readwrite");
      const objectStore = transaction.objectStore(store);
      const request = objectStore.delete(id);

      request.onerror = () => reject(request.error);
      request.onsuccess = () => resolve();
    });
  }

  close(): void {
    if (this.db) {
      this.db.close();
      this.db = null;
      this.initializationPromise = null; // Reset initialization promise
      console.log(`Database ${DB_NAME} connection closed.`);
    }
  }

  async deleteEntireDatabase(): Promise<void> {
    // Ensure the connection is closed by calling the instance's close method.
    // This method handles the case where this.db might already be null.
    this.close();

    return new Promise((resolve, reject) => {
      setTimeout(() => {
        const request = indexedDB.deleteDatabase(DB_NAME);
        request.onerror = (event) => {
          console.error(`Error deleting database ${DB_NAME}:`, (event.target as IDBOpenDBRequest).error);
          reject((event.target as IDBOpenDBRequest).error);
        };
        request.onsuccess = () => {
          console.log(`Database ${DB_NAME} deleted successfully after delay.`);
          resolve();
        };
        request.onblocked = (event) => {
          // It's useful to log the event for onblocked to see more details if possible
          console.warn(`Deletion of database ${DB_NAME} is blocked even after delay. Event:`, event);
          reject(new Error(`Database ${DB_NAME} deletion blocked.`));
        };
      }, 100); // 100ms delay
    });
  }
}

export const db = new IndexedDBManager();
