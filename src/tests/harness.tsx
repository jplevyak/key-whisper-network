/* eslint-disable react-refresh/only-export-components */
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { expect, vi } from "vitest";
import { ContactsProvider, useContacts } from "@/contexts/ContactsContext";
import { MessagesProvider, useMessages } from "@/contexts/MessagesContext";
import {
  encryptMessage,
  exportKey,
  generateAESKey,
  generateStableRequestId,
  importKey,
} from "@/utils/encryption";
import { db } from "@/utils/indexedDB";
import { secureStorage } from "@/utils/secureStorage";
import { auth } from "./auth-state";

type ServerMessage = { message_id: string; message: string; timestamp: string };
export const server = {
  queue: [] as ServerMessage[],
  acked: [] as string[],
  onAck: async () => {},
  onDeliver: () => {},
  onPut: ((): number => 201) as (requestId: string, message: string) => number, // Returns the HTTP status
  key: null as unknown as CryptoKey,
  requestId: "",
};

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });

/** Fakes the server and stores one contact (c1) and one group (g1). Call in beforeEach. */
export const setupApp = async () => {
  auth.isAuthenticated = auth.isSecurityContextEstablished = true;
  server.queue = [];
  server.acked = [];
  server.onAck = async () => {};
  server.onDeliver = () => {};
  server.onPut = () => 201;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit) => {
      if (url === "/api/ack-messages") {
        await server.onAck();
        const { acks } = JSON.parse(init.body as string);
        server.acked.push(...acks.map((a: ServerMessage) => a.timestamp));
        server.queue = server.queue.filter((m) => !server.acked.includes(m.timestamp));
        return json({});
      }
      if (url === "/api/put-message") {
        const { message_id, message } = JSON.parse(init.body as string);
        return new Response("", { status: server.onPut(message_id, message) });
      }
      if (url === "/api/get-messages" && server.queue.length > 0) {
        server.onDeliver();
        return json({ results: server.queue });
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
  server.key = await importKey(keyData);
  server.requestId = await generateStableRequestId(false, keyData);
  await db.set("keys", "c1", keyData);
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
        getRequestId: server.requestId,
        putRequestId: "put",
      },
    ]),
  );
  await db.set("groups", "all", JSON.stringify([{ id: "g1", itemType: "group", name: "G", memberIds: ["c1"] }]));
};

/** Makes the server deliver this ciphertext as coming from c1. */
export const deliverRaw = (message: string, timestamp: string) =>
  server.queue.push({ message_id: server.requestId, message, timestamp });

/** Encrypts and delivers content from c1, as an older version would unless it is marked. */
export const deliver = async (content: object, timestamp = "2026-01-02T00:00:00Z") => {
  const message = await encryptMessage(JSON.stringify(content), server.key);
  deliverRaw(message, timestamp);
  return message;
};

export const storedMessage = {
  id: "old",
  contactId: "c1",
  content: "old",
  timestamp: "2026-01-01T00:00:00Z",
  sent: false,
  read: true,
};
export const storeHistory = () =>
  db.set("messages", "all", JSON.stringify({ c1: [storedMessage] }));

export const Providers = ({ children }: { children: ReactNode }) => (
  <ContactsProvider>
    <MessagesProvider>{children}</MessagesProvider>
  </ContactsProvider>
);

export const renderApp = () =>
  renderHook(() => ({ ...useContacts(), ...useMessages() }), { wrapper: Providers });

export const settle = (ms = 100) => act(() => new Promise((r) => setTimeout(r, ms)));

/** Adds a second contact, Bob, to the group. Returns his key. */
export const addBobToGroup = async () => {
  const bobKey = await generateAESKey();
  await db.set("keys", "c2", await exportKey(bobKey));
  const [alice] = JSON.parse((await db.get("contacts", "all"))!);
  const bob = { ...alice, id: "c2", name: "Bob", getRequestId: "get-bob", putRequestId: "put-bob" };
  await db.set("contacts", "all", JSON.stringify([alice, bob]));
  const [group] = JSON.parse((await db.get("groups", "all"))!);
  await db.set("groups", "all", JSON.stringify([{ ...group, memberIds: ["c1", "c2"] }]));
  return bobKey;
};

export const renderLoadedApp = async () => {
  const app = renderApp();
  await waitFor(() => expect(app.result.current.listItems).toHaveLength(3));
  return app;
};
