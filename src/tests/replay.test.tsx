import { act, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import MessageBubble from "@/components/messages/MessageBubble";
import { useMessages } from "@/contexts/MessagesContext";
import { loadSeen, recordSeen } from "@/services/replayProtection";
import { decryptMessage, encryptMessage, exportKey, generateAESKey } from "@/utils/encryption";
import { db } from "@/utils/indexedDB";
import {
  addBobToGroup,
  deliver,
  deliverRaw,
  Providers,
  renderApp,
  renderLoadedApp,
  server,
  settle,
  setupApp,
} from "./harness";

vi.mock("@/contexts/AuthContext", async () => {
  const { auth } = await import("./auth-state");
  return { useAuth: () => ({ ...auth }) };
});

beforeEach(setupApp);

const T1 = "2026-01-01T00:00:00Z";
const T2 = "2026-01-02T00:00:00Z";
const T3 = "2026-01-03T00:00:00Z";
const marked = (message: string, id: string) => ({ message, id, to: server.requestId });
/** The same bytes as valid base64 in the standard alphabet, with padding. */
const respell = (ciphertext: string) =>
  ciphertext
    .replace(/-/g, "+")
    .replace(/_/g, "/")
    .padEnd(Math.ceil(ciphertext.length / 4) * 4, "=");
const waitForAcks = (count: number) =>
  waitFor(() => expect(server.acked).toHaveLength(count), { timeout: 4000 });

it("discards our own message when the server returns it", async () => {
  const sent: string[] = [];
  server.onPut = (_, message) => {
    sent.push(message);
    return 201;
  };
  const { result, unmount } = renderApp();
  await waitFor(() => expect(result.current.listItems).toHaveLength(2));
  await act(async () => void (await result.current.sendMessage("c1", "I owe you 5")));
  await waitFor(() => expect(sent).toHaveLength(1), { timeout: 4000 });
  // Older versions read the text from the same field as before.
  const content = JSON.parse(await decryptMessage(sent[0], server.key));
  expect(content).toEqual({ message: "I owe you 5", to: "put", id: expect.any(String) });
  await act(async () => result.current.clearHistory("c1"));
  await settle();
  unmount();

  deliverRaw(sent[0], T1);
  const second = renderApp();
  await waitForAcks(1);
  await settle();
  expect(second.result.current.messages.c1).toBeUndefined();
});

it.each([
  ["marked", () => marked("yes", "id-1")],
  ["from an older version", () => ({ message: "yes!" })],
])("discards a repeated message (%s), even after a restart with the history deleted", async (_, content) => {
  const ciphertext = await deliver(content(), T1);
  const first = renderApp();
  await waitForAcks(1);
  expect(first.result.current.messages.c1).toHaveLength(1);
  await act(async () => first.result.current.clearHistory("c1"));
  await settle();
  first.unmount();

  deliverRaw(ciphertext, T2);
  deliverRaw(respell(ciphertext), T3);
  const second = renderApp();
  await waitForAcks(3);
  await settle();
  expect(second.result.current.messages.c1).toBeUndefined();
});

it("shows a message once if the sender retried it after a lost reply", async () => {
  await deliver(marked("hi", "same"), T1);
  await deliver(marked("hi", "same"), T2);
  await deliver(marked("hi", "different"), T3);
  const { result } = renderApp();
  await waitForAcks(3);
  expect(result.current.messages.c1).toHaveLength(2);
});

it("uses the same ID when a group message is sent again", async () => {
  await addBobToGroup();
  const ids: string[] = [];
  const pending: Promise<void>[] = [];
  server.onPut = (to, message) => {
    if (to !== "put") return 201;
    pending.push(
      decryptMessage(message, server.key).then((text) => void ids.push(JSON.parse(text).id)),
    );
    return pending.length === 1 ? 500 : 201;
  };
  const { result } = await renderLoadedApp();
  await act(async () => void (await result.current.sendMessage("g1", "hi")));
  await waitFor(() => expect(ids).toHaveLength(2), { timeout: 5000 });
  expect(ids[0]).toEqual(expect.any(String));
  expect(ids[1]).toBe(ids[0]);
}, 10000);

it("recognizes messages from before fingerprints were kept, in both directions", async () => {
  const old = async (id: string, sent: boolean) => ({
    id,
    contactId: "c1",
    content: await encryptMessage(JSON.stringify({ message: id }), server.key),
    timestamp: T1,
    sent,
    read: true,
  });
  const history = [await old("sent", true), await old("received", false)];
  await db.set("messages", "all", JSON.stringify({ c1: history }));
  deliverRaw(history[0].content, T2);
  deliverRaw(history[1].content, T3);
  const { result } = renderApp();
  await waitForAcks(2);
  await settle();
  expect(result.current.messages.c1).toHaveLength(2);
});

it("warns about unmarked messages only once the contact is known to mark them", async () => {
  await deliver({ message: "before" }, T1);
  await deliver(marked("marked", "id-1"), T2);
  await deliver({ message: "after" }, T3);
  const Chat = () =>
    (useMessages().messages.c1 || []).map((m) => (
      <MessageBubble key={m.id} message={m} onForward={() => {}} />
    ));
  render(<Chat />, { wrapper: Providers });
  await screen.findByText("after", {}, { timeout: 3000 });
  const warnings = screen.getAllByText(/may be an old message/);
  expect(warnings).toHaveLength(1);
  expect(warnings[0].parentElement).toHaveTextContent("after");
});

it.each([
  ["marked", () => marked("hi", "id-1")],
  ["from an older version", () => ({ message: "hi" })],
])("does not lose a message (%s) whose first save failed", async (_, content) => {
  await deliver(content(), T1);
  const set = db.set.bind(db);
  let failing = true;
  vi.spyOn(db, "set").mockImplementation(async (store, id, value) => {
    if (failing && store === "messages" && id === "all") throw new Error("quota exceeded");
    return set(store, id, value);
  });
  const { result } = renderApp();
  await waitFor(() => expect(result.current.messages.c1).toHaveLength(1), { timeout: 3000 });
  await settle(200);
  expect(server.acked).toEqual([]);
  failing = false;

  await waitFor(() => expect(server.acked).toHaveLength(1), { timeout: 8000 });
  expect(JSON.parse((await db.get("messages", "all"))!).c1).toHaveLength(1);
}, 15000);

it("keeps every fingerprint when recording concurrently", async () => {
  await Promise.all(
    ["a", "b", "c"].map((f) =>
      recordSeen("c1", { fingerprints: [f], usesMarks: f === "b" }),
    ),
  );
  expect(await loadSeen("c1")).toEqual({ fingerprints: ["a", "b", "c"], usesMarks: true });
});

it("starts afresh when a contact's key changes or the contact is deleted", async () => {
  const { result } = renderApp();
  await waitFor(() => expect(result.current.listItems).toHaveLength(2));
  const seen = { fingerprints: ["a"], usesMarks: true };
  const empty = { fingerprints: [], usesMarks: false };

  await recordSeen("c1", seen);
  const keyData = await exportKey(await generateAESKey());
  await act(async () => void (await result.current.updateContactKey("c1", keyData)));
  expect(await loadSeen("c1")).toEqual(empty);

  await recordSeen("c1", seen);
  await act(async () => result.current.deleteContact("c1"));
  await settle();
  expect(await loadSeen("c1")).toEqual(empty);
});
