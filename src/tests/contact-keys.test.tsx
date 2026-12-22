import { act, render, renderHook, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import ContactProfile from "@/components/contacts/ContactProfile";
import { type Contact, useContacts } from "@/contexts/ContactsContext";
import {
  decryptMessage,
  deriveEncryptionKeyFromPrf,
  encryptMessage,
  exportKey,
  generateAESKey,
  importKey,
} from "@/utils/encryption";
import { db } from "@/utils/indexedDB";
import { secureStorage, UnreadableDataError } from "@/utils/secureStorage";
import { Providers, renderApp, server, setupApp } from "./harness";

vi.mock("@/contexts/AuthContext", async () => {
  const { auth } = await import("./auth-state");
  return { useAuth: () => ({ ...auth, isUsingDerivedKey: true }) };
});

const deriveKey = async (secret: number) =>
  (await deriveEncryptionKeyFromPrf(new Uint8Array(32).fill(secret), "AAAA"))!;

const newKeyData = async () => exportKey(await generateAESKey());

const rawKeys = async () =>
  Object.fromEntries((await db.getAllItemsInStore("keys")).map(({ id, value }) => [id, value]));

/** Checks that the key stored under this ID is the given one. */
const expectStoredKey = async (id: string, keyData: string) => {
  const { cryptoKey } = (await db.get("keys", id))!;
  expect(cryptoKey.extractable).toBe(false);
  const text = await encryptMessage("hi", await importKey(keyData));
  expect(await decryptMessage(text, cryptoKey)).toBe("hi");
};

describe("stored contact keys", () => {
  it("are encrypted, and readable only with the passkey", async () => {
    await secureStorage.initializeWithKey(await deriveKey(1));
    const keyData = await newKeyData();
    await db.set("keys", "a", keyData);
    const { a } = await rawKeys();
    expect(a).toEqual(expect.stringMatching(/^k1:/));
    expect(a).not.toContain(keyData.slice(0, 20));
    await expectStoredKey("a", keyData);

    secureStorage.clearKey();
    await secureStorage.initializeWithKey(await deriveKey(2));
    await expect(db.get("keys", "a")).rejects.toThrow(UnreadableDataError);

    secureStorage.clearKey();
    await secureStorage.initializeWithKey(await deriveKey(1));
    await expectStoredKey("a", keyData);
  });

  it("are unwrapped without exposing their bytes to JavaScript", async () => {
    await secureStorage.initializeWithKey(await deriveKey(1));
    await db.set("keys", "a", await newKeyData());
    const decrypt = vi.spyOn(crypto.subtle, "decrypt");
    const importRaw = vi.spyOn(crypto.subtle, "importKey");
    await db.get("keys", "a");
    expect(decrypt).not.toHaveBeenCalled();
    expect(importRaw).not.toHaveBeenCalled();
  });

  it("can't be swapped between contacts", async () => {
    await secureStorage.initializeWithKey(await deriveKey(1));
    await db.set("keys", "a", await newKeyData());
    const { a } = await rawKeys();
    await db.putAllRaw([{ store: "keys", id: "b", value: a }]);
    await expect(db.get("keys", "b")).rejects.toThrow(UnreadableDataError);
  });

  it("must be 256 bits long", async () => {
    await secureStorage.initializeWithKey(await deriveKey(1));
    await expect(db.set("keys", "a", "AAAAAAAAAAAAAAAAAAAAAA")).rejects.toThrow("256-bit");
  });

  it("move to the passkey on upgrade, including from the oldest format", async () => {
    // A standard key as created by older versions, which can't unwrap keys.
    const generateKey = crypto.subtle.generateKey.bind(crypto.subtle);
    vi.spyOn(crypto.subtle, "generateKey").mockImplementationOnce((() =>
      generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"])) as never);
    await secureStorage.init();

    const [current, oldest] = [await newKeyData(), await newKeyData()];
    await db.set("keys", "current", current);
    await db.putAllRaw([
      { store: "keys", id: "oldest", value: await secureStorage.encrypt(oldest) },
    ]);
    await expectStoredKey("current", current);
    await expectStoredKey("oldest", oldest);
    const before = await rawKeys();

    await secureStorage.initializeWithKey(await deriveKey(1));
    const after = await rawKeys();
    for (const [id, keyData] of [["current", current], ["oldest", oldest]]) {
      expect(after[id]).toEqual(expect.stringMatching(/^k1:/));
      expect(after[id]).not.toBe(before[id]);
      await expectStoredKey(id, keyData);
    }
  });
});

describe("in the app", () => {
  beforeEach(setupApp);

  /** Stores c1's key the way older versions did. */
  const storeUnprotectedKey = () =>
    db.putAllRaw([{ store: "keys", id: "c1", value: server.key }]);

  it("encrypts the key of a new contact", async () => {
    const { result } = renderApp();
    await waitFor(() => expect(result.current.listItems).toHaveLength(2));
    const keyData = await newKeyData();
    let contact: Contact | null = null;
    await act(async () => {
      contact = await result.current.addContact("Bob", "", keyData, true);
    });
    await expectStoredKey(contact!.id, keyData);
    expect(await db.getUnprotectedKeyIds()).toEqual([]);
  });

  it("still reads unprotected keys, reports them, and protects them once renewed", async () => {
    await storeUnprotectedKey();
    const { result } = renderApp();
    await waitFor(() => expect(result.current.unprotectedKeyIds).toEqual(["c1"]));
    expect(await result.current.getContactKey("c1")).not.toBeNull();

    const keyData = await newKeyData();
    await act(async () => void (await result.current.updateContactKey("c1", keyData)));
    expect(result.current.unprotectedKeyIds).toEqual([]);
    expect(await db.getUnprotectedKeyIds()).toEqual([]);
    await expectStoredKey("c1", keyData);
  });

  it.each([true, false])("warns in the profile only if the key is unprotected (%s)", async (unprotected) => {
    if (unprotected) await storeUnprotectedKey();
    const Profile = () => {
      const contact = useContacts().listItems.find((i) => i.id === "c1") as Contact | undefined;
      return contact ? <ContactProfile contact={contact} isOpen onClose={() => {}} /> : null;
    };
    render(<Profile />, { wrapper: Providers });
    await screen.findByText("Contact Profile");
    expect(screen.queryAllByText(/not protected by your/)).toHaveLength(unprotected ? 1 : 0);
  });
});
