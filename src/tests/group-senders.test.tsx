import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useEffect } from "react";
import { beforeEach, expect, it, vi } from "vitest";
import ChatInterface from "@/components/messages/ChatInterface";
import { useContacts } from "@/contexts/ContactsContext";
import { useMessages } from "@/contexts/MessagesContext";
import { encryptMessage } from "@/utils/encryption";
import { db } from "@/utils/indexedDB";
import { addBobToGroup, deliver, Providers, server, setupApp } from "./harness";

vi.mock("@/contexts/AuthContext", async () => {
  const { auth } = await import("./auth-state");
  return { useAuth: () => ({ ...auth }) };
});

beforeEach(async () => {
  await setupApp();
  Element.prototype.scrollTo = () => {};
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
});

/** Renders the chat with one item open. The returned function gives the current app state. */
const renderChat = (openItemId: string) => {
  const onRender = vi.fn<(app: ReturnType<typeof useApp>) => void>();
  const useApp = () => ({ ...useContacts(), ...useMessages() });
  const Chat = () => {
    const app = useApp();
    const { listItems, activeItem, setActiveItem } = app;
    onRender(app);
    useEffect(() => {
      const item = listItems.find((i) => i.id === openItemId);
      if (item && !activeItem) setActiveItem(item);
    }, [listItems, activeItem, setActiveItem]);
    return <ChatInterface />;
  };
  render(<Chat />, { wrapper: Providers });
  return () => onRender.mock.lastCall![0];
};

/** Makes Bob the only member, so that Alice (c1) is an outsider. */
const removeAliceFromGroup = async () => {
  await addBobToGroup();
  await db.set(
    "groups",
    "all",
    JSON.stringify([{ id: "g1", itemType: "group", name: "Family", memberIds: ["c2"] }]),
  );
};

const groupMessage = { message: "hello all", group: "Fake name", groupId: "g1" };

it("shows who sent a group message", async () => {
  await addBobToGroup();
  await deliver(groupMessage);
  const app = renderChat("g1");
  await screen.findByText("hello all", {}, { timeout: 3000 });
  expect(await screen.findByText("Alice")).toBeInTheDocument();
  expect(app().messages.g1[0].originalSenderId).toBe("c1");
});

it("shows the sender of messages stored by older versions, and deletes them with the contact", async () => {
  await addBobToGroup();
  const old = {
    id: "old",
    contactId: "c1",
    groupId: "g1",
    content: await encryptMessage(JSON.stringify(groupMessage), server.key),
    timestamp: "2026-01-01T00:00:00Z",
    sent: false,
    read: true,
  };
  await db.set("messages", "all", JSON.stringify({ g1: [old] }));
  const app = renderChat("g1");
  expect(await screen.findByText("Alice", {}, { timeout: 3000 })).toBeInTheDocument();

  act(() => app().deleteMessagesFromSenderInGroups("c2"));
  expect(app().messages.g1).toHaveLength(1);
  act(() => app().deleteMessagesFromSenderInGroups("c1"));
  expect(app().messages.g1).toBeUndefined();
});

it("keeps an outsider's message out of the group until they are added to it", async () => {
  await removeAliceFromGroup();
  await deliver(groupMessage);
  const app = renderChat("c1");
  await screen.findByText("hello all", {}, { timeout: 3000 });
  expect(app().messages.g1).toBeUndefined();

  // The label shows our name for the group, not the one the sender claims.
  expect(screen.queryByText(/Fake name/)).toBeNull();
  fireEvent.click(screen.getByText(/via.*Family/));
  fireEvent.click(await screen.findByText("Add to Group"));

  await waitFor(() => expect(app().messages.g1).toHaveLength(1));
  expect(app().messages.c1).toBeUndefined();
  expect(app().messages.g1[0].originalSenderId).toBe("c1");
  const groups = app().listItems.filter((i) => i.itemType === "group");
  expect(groups).toEqual([expect.objectContaining({ id: "g1", memberIds: ["c2", "c1"] })]);
});
