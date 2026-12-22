import { act, waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { loadMessagesFromStorage } from "@/services/messageStorage";
import { generateAESKey } from "@/utils/encryption";
import { db } from "@/utils/indexedDB";
import { secureStorage } from "@/utils/secureStorage";
import { auth } from "./auth-state";
import { deliver, renderApp, server, settle, setupApp, storedMessage, storeHistory } from "./harness";

vi.mock("@/contexts/AuthContext", async () => {
  const { auth } = await import("./auth-state");
  return { useAuth: () => ({ ...auth }) };
});

beforeEach(setupApp);

it("stores a message with an emoji group name before acknowledging it", async () => {
  await storeHistory();
  await deliver({ message: "hi", group: "Family 🏠", groupId: "unknown" });
  let storedAtAck: Awaited<ReturnType<typeof loadMessagesFromStorage>> = null;
  server.onAck = async () => {
    storedAtAck = await loadMessagesFromStorage();
  };
  renderApp();
  await waitFor(() => expect(server.acked).toHaveLength(1), { timeout: 3000 });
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
  expect(server.acked).toEqual([]);
});

it("keeps the history when a batch arrives during logout", async () => {
  await storeHistory();
  await deliver({ message: "hi" });
  const { rerender } = renderApp();
  await new Promise<void>((resolve) => {
    server.onDeliver = () => {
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
