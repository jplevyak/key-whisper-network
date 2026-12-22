import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, expect, it, vi } from "vitest";
import { ContactsProvider, useContacts } from "@/contexts/ContactsContext";
import { MessagesProvider, useMessages } from "@/contexts/MessagesContext";
import {
  encryptMessage,
  exportKey,
  generateAESKey,
  generateStableRequestId,
  importKey,
} from "@/utils/encryption";
import { loadMessagesFromStorage } from "@/services/messageStorage";
import { db } from "@/utils/indexedDB";
import { secureStorage } from "@/utils/secureStorage";

const auth = vi.hoisted(() => ({
  isAuthenticated: true,
  isSecurityContextEstablished: true,
}));
vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => ({ ...auth }) }));

type ServerMessage = { message_id: string; message: string; timestamp: string };
let queue: ServerMessage[];
let acked: string[];
let onAck: () => Promise<void>;
let onDeliver: () => void;
let key: CryptoKey;
let requestId: string;

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });

beforeEach(async () => {
  auth.isAuthenticated = auth.isSecurityContextEstablished = true;
  queue = [];
  acked = [];
  onAck = async () => {};
  onDeliver = () => {};
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit) => {
      if (url === "/api/ack-messages") {
        await onAck();
        const { acks } = JSON.parse(init.body as string);
        acked.push(...acks.map((a: ServerMessage) => a.timestamp));
        queue = queue.filter((m) => !acked.includes(m.timestamp));
        return json({});
      }
      if (url === "/api/get-messages" && queue.length > 0) {
        onDeliver();
        return json({ results: queue });
      }
      return new Promise<Response>((_, reject) =>
        init.signal?.addEventListener("abort", () =>
          reject(new DOMException("Aborted", "AbortError")),
        ),
      );
    }),
  );

  await secureStorage.init();
  const keyData = await exportKey(await generateAESKey());
  key = await importKey(keyData);
  requestId = await generateStableRequestId(false, keyData);
  await db.set("keys", "c1", key);
  await db.set(
    "contacts",
    "all",
    JSON.stringify([
      {
        id: "c1",
        name: "Alice",
        avatar: "",
        itemType: "contact",
        userGeneratedKey: true,
        getRequestId: requestId,
        putRequestId: "put",
      },
    ]),
  );
  await db.set("groups", "all", JSON.stringify([{ id: "g1", itemType: "group", name: "G", memberIds: ["c1"] }]));
});

const deliver = async (content: object, timestamp = "2026-01-02T00:00:00Z") => {
  queue.push({
    message_id: requestId,
    message: await encryptMessage(JSON.stringify(content), key),
    timestamp,
  });
};

const storedMessage = {
  id: "old",
  contactId: "c1",
  content: "old",
  timestamp: "2026-01-01T00:00:00Z",
  sent: false,
  read: true,
};
const storeHistory = () =>
  db.set("messages", "all", JSON.stringify({ c1: [storedMessage] }));

const renderApp = () =>
  renderHook(() => ({ ...useContacts(), ...useMessages() }), {
    wrapper: ({ children }: { children: ReactNode }) => (
      <ContactsProvider>
        <MessagesProvider>{children}</MessagesProvider>
      </ContactsProvider>
    ),
  });

const settle = (ms = 100) => act(() => new Promise((r) => setTimeout(r, ms)));

it("stores a message with an emoji group name before acknowledging it", async () => {
  await storeHistory();
  await deliver({ message: "hi", group: "Family 🏠", groupId: "unknown" });
  let storedAtAck: Awaited<ReturnType<typeof loadMessagesFromStorage>> = null;
  onAck = async () => {
    storedAtAck = await loadMessagesFromStorage();
  };
  renderApp();
  await waitFor(() => expect(acked).toHaveLength(1), { timeout: 3000 });
  expect(storedAtAck!.c1).toHaveLength(2);
  expect(storedAtAck!.c1[1].groupContextName).toBe("Family 🏠");
});

it("does not acknowledge messages that could not be saved", async () => {
  await deliver({ message: "hi" });
  const set = db.set.bind(db);
  vi.spyOn(db, "set").mockImplementation((async (store: "messages", id: string, value: string) => {
    if (store === "messages") throw new Error("quota exceeded");
    return set(store, id, value);
  }) as typeof db.set);
  const { result } = renderApp();
  await waitFor(() => expect(result.current.messages.c1).toHaveLength(1), { timeout: 3000 });
  await settle(200);
  expect(acked).toEqual([]);
});

it("keeps the history when a batch arrives during logout", async () => {
  await storeHistory();
  await deliver({ message: "hi" });
  const { rerender } = renderApp();
  await new Promise<void>((resolve) => {
    onDeliver = () => {
      auth.isAuthenticated = auth.isSecurityContextEstablished = false;
      rerender();
      resolve();
    };
  });
  await settle(200);
  expect((await loadMessagesFromStorage())!.c1[0]).toEqual(storedMessage);
});

it("keeps messages deleted after a restart", async () => {
  await storeHistory();
  const first = renderApp();
  await waitFor(() => expect(first.result.current.messages.c1).toHaveLength(1));
  act(() => first.result.current.deleteAllMessages());
  await settle();
  first.unmount();
  expect(await loadMessagesFromStorage()).toEqual({});

  const second = renderApp();
  await settle();
  expect(second.result.current.messages).toEqual({});
});

it("keeps the only conversation cleared", async () => {
  await storeHistory();
  const { result } = renderApp();
  await waitFor(() => expect(result.current.messages.c1).toHaveLength(1));
  act(() => result.current.clearHistory("c1"));
  await settle();
  expect(await loadMessagesFromStorage()).toEqual({});
});

it("never writes before loading, or after a failed load", async () => {
  await storeHistory();
  const set = vi.spyOn(db, "set");
  vi.spyOn(db, "get").mockRejectedValue(new Error("unreadable"));

  const { result } = renderApp();
  await settle(200);
  await act(async () => {
    expect(await result.current.addContact("Bob", "", "x", true)).toBeNull();
  });
  await settle();
  expect(set).not.toHaveBeenCalled();
});

it("does not overwrite contacts and groups while they are loading", async () => {
  const written: string[] = [];
  const set = db.set.bind(db);
  vi.spyOn(db, "set").mockImplementation((async (store: "groups", id: string, value: string) => {
    written.push(`${store}:${value}`);
    return set(store, id, value);
  }) as typeof db.set);
  const { result } = renderApp();
  await waitFor(() => expect(result.current.listItems).toHaveLength(2));
  await settle();
  expect(written).not.toContain("contacts:[]");
  expect(written).not.toContain("groups:[]");
});
