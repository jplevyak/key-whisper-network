import { describe, expect, it, vi } from "vitest";
import {
  loadMessagesFromStorage,
  mergeReceivedMessages,
  saveMessagesToStorage,
} from "@/services/messageStorage";
import { generateAESKey } from "@/utils/encryption";
import { db } from "@/utils/indexedDB";
import { SecureStorage, secureStorage, UnreadableDataError } from "@/utils/secureStorage";
import type { Message } from "@/contexts/MessagesContext";

const message = (overrides: Partial<Message> = {}): Message => ({
  id: "m1",
  contactId: "c1",
  content: "ciphertext",
  timestamp: "2026-01-01T00:00:00.000Z",
  sent: false,
  read: false,
  ...overrides,
});

/** Simulates a page reload: the in-memory key is lost, stored data is not. */
const reload = () => secureStorage.clearKey();

describe("message storage", () => {
  it("stores text outside Latin-1", async () => {
    await secureStorage.init();
    const messages = { c1: [message({ groupContextName: "Family 🏠 家族" })] };
    await saveMessagesToStorage(messages);
    expect(await loadMessagesFromStorage()).toEqual(messages);
  });

  it("reads the older base64 format", async () => {
    await secureStorage.init();
    const messages = { c1: [message({ groupContextName: "Café" })] };
    await db.set("messages", "all", btoa(JSON.stringify(messages)));
    expect(await loadMessagesFromStorage()).toEqual(messages);
  });

  it("saves an empty state over existing messages", async () => {
    await secureStorage.init();
    await saveMessagesToStorage({ c1: [message()] });
    await saveMessagesToStorage({});
    expect(await loadMessagesFromStorage()).toEqual({});
  });

  it("merges received messages in time order without duplicates", () => {
    const later = message({ timestamp: "2026-01-02T00:00:00.000Z" });
    const prev = { c1: [later] };
    const earlier = message({ id: "m2", content: "other" });
    const merged = mergeReceivedMessages(prev, [{ ...later, id: "copy" }, earlier]);
    expect(merged).toEqual({ c1: [earlier, later] });
    expect(mergeReceivedMessages(merged, [earlier])).toBe(merged);
  });
});

describe("encryption keys", () => {
  it("reports unreadable data instead of missing data", async () => {
    await secureStorage.initializeWithKey(await generateAESKey());
    expect(await db.get("contacts", "all")).toBeNull();
    await db.set("contacts", "all", "[1]");

    reload();
    await secureStorage.initializeWithKey(await generateAESKey());
    await expect(db.get("contacts", "all")).rejects.toThrow(UnreadableDataError);
    await expect(db.verifyReadable()).rejects.toThrow(UnreadableDataError);
  });

  it("migrates data from a stored standard key when PRF becomes available", async () => {
    await secureStorage.init();
    await db.set("contacts", "all", "[1]");
    await db.set("messages", "all", "{}");

    reload();
    const derived = await generateAESKey();
    await secureStorage.initializeWithKey(derived);
    expect(await db.get("contacts", "all")).toBe("[1]");

    reload();
    await secureStorage.initializeWithKey(derived);
    await db.verifyReadable();
    expect(await db.get("contacts", "all")).toBe("[1]");
  });

  it("can upgrade in the same session that created the standard key", async () => {
    await secureStorage.init();
    await db.set("contacts", "all", "[1]");
    await secureStorage.initializeWithKey(await generateAESKey());
    expect(secureStorage.getIsUsingDerivedKey()).toBe(true);
    expect(await db.get("contacts", "all")).toBe("[1]");
  });

  it("changes nothing when migration meets unreadable data", async () => {
    await secureStorage.initializeWithKey(await generateAESKey());
    await db.set("messages", "all", "{}");
    reload();
    await secureStorage.init(); // A different, standard key
    await db.set("contacts", "all", "[1]");
    const before = await db.getAllItemsInStore("contacts");

    await expect(
      secureStorage.initializeWithKey(await generateAESKey()),
    ).rejects.toThrow(UnreadableDataError);
    expect(await db.getAllItemsInStore("contacts")).toEqual(before);

    reload();
    await secureStorage.init();
    expect(await db.get("contacts", "all")).toBe("[1]");
  });

  it("does not replace the stored key when reading it fails", async () => {
    await secureStorage.init();
    await db.set("contacts", "all", "[1]");
    reload();

    const open = vi.spyOn(indexedDB, "open").mockImplementationOnce(() => {
      throw new Error("temporary failure");
    });
    await expect(new SecureStorage().init()).rejects.toThrow("temporary failure");
    open.mockRestore();

    await secureStorage.init();
    expect(await db.get("contacts", "all")).toBe("[1]");
  });
});
