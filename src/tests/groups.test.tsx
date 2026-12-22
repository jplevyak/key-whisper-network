import { act, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import MessageBubble from "@/components/messages/MessageBubble";
import { useContacts } from "@/contexts/ContactsContext";
import { type Message, useMessages } from "@/contexts/MessagesContext";
import { useKeyExpiration } from "@/hooks/useKeyExpiration";
import { decryptSharedFile, encryptFileForShare } from "@/services/fileTransferService";
import {
  decryptMessage,
  encryptMessage,
  exportKey,
  generateAESKey,
  importKey,
} from "@/utils/encryption";
import { db } from "@/utils/indexedDB";
import {
  addBobToGroup,
  deliver,
  Providers,
  renderLoadedApp,
  server,
  setupApp,
} from "./harness";

vi.mock("@/contexts/AuthContext", async () => {
  const { auth } = await import("./auth-state");
  return { useAuth: () => ({ ...auth }) };
});

beforeEach(setupApp);

it("sends each member a key that decrypts a file shared with the group", async () => {
  const bobKey = await addBobToGroup();
  const sent: Record<string, string> = {};
  server.onPut = (id, message) => {
    sent[id] = message;
    return 201;
  };
  const shared = await encryptFileForShare(new File(["secret plans"], "plans.txt"));
  const { result } = await renderLoadedApp();
  await act(
    async () =>
      void (await result.current.sendMessage("g1", "file", {
        fileTransfer: { ...shared.metadata, key: shared.key },
      })),
  );
  await waitFor(() => expect(Object.keys(sent)).toHaveLength(2), { timeout: 4000 });

  for (const [id, memberKey] of [["put", server.key], ["put-bob", bobKey]] as const) {
    const { fileTransfer } = JSON.parse(await decryptMessage(sent[id], memberKey));
    const file = await decryptSharedFile(
      shared.maskedFile,
      await importKey(fileTransfer.key),
      fileTransfer,
    );
    const text = await new Promise((resolve) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.readAsText(file);
    });
    expect(text).toBe("secret plans");
  }
});

it("deletes the key of a received group file once it has been decrypted", async () => {
  const shared = await encryptFileForShare(new File(["secret plans"], "plans.txt"));
  await deliver({
    message: "file",
    group: "G",
    groupId: "g1",
    fileTransfer: { ...shared.metadata, key: shared.key },
  });
  vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: () => "blob:x", revokeObjectURL: () => {} }));
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});

  const onRender = vi.fn<(app: ReturnType<typeof useMessages>) => void>();
  const GroupChat = () => {
    const app = useMessages();
    onRender(app);
    return (app.messages.g1 || []).map((m) => (
      <MessageBubble key={m.id} message={m} onForward={() => {}} />
    ));
  };
  const { container } = render(<GroupChat />, { wrapper: Providers });
  await screen.findByText("Decrypt File", {}, { timeout: 3000 });
  const fileKey = async () => {
    const [app] = onRender.mock.lastCall!;
    return (await app.getDecryptedContent(app.messages.g1[0]))!.fileTransfer!.key;
  };
  expect(await fileKey()).toBe(shared.key);

  fireEvent.change(container.querySelector("input[type=file]")!, {
    target: { files: [shared.maskedFile] },
  });
  await waitFor(async () => expect(await fileKey()).toBeUndefined(), { timeout: 3000 });
});

const fileTransfer = { filename: "plans.txt", size: 1, key: "file-key" };

const storedGroupMessage = async (content: object, encryptionKey: CryptoKey, extra = {}) => ({
  id: "old",
  contactId: "g1",
  groupId: "g1",
  content: await encryptMessage(JSON.stringify(content), encryptionKey),
  timestamp: new Date().toISOString(),
  sent: true,
  read: true,
  ...extra,
});

const storeMessages = (messages: Record<string, unknown[]>) =>
  db.set("messages", "all", JSON.stringify(messages));

it.each(["c1", "g1"])("removes the file key from the sender's history once sent to %s", async (itemId) => {
  await addBobToGroup();
  const sent: string[] = [];
  let status = 500;
  server.onPut = (id, message) => {
    if (id === "put" && status === 201) sent.push(message);
    return status;
  };
  const { result } = await renderLoadedApp();
  const share = { fileTransfer: fileTransfer as never };
  await act(async () => void (await result.current.sendMessage(itemId, "file", share)));
  const history = () => result.current.messages[itemId][0];
  const read = () => result.current.getDecryptedContent(history());
  expect((await read())!.fileTransfer!.key).toBe("file-key"); // Still needed: not sent yet

  status = 201;
  await waitFor(() => expect(history().pending).toBe(false), { timeout: 4000 });
  await waitFor(() => expect(history().hasFileKey).toBe(false));
  expect((await read())!.fileTransfer).toEqual({ filename: "plans.txt", size: 1 });
  expect(JSON.parse(await decryptMessage(sent[0], server.key)).fileTransfer.key).toBe("file-key");
});

it("cleans up file keys stored by older versions: sent ones, and received ones after a day", async () => {
  await addBobToGroup();
  const day = 24 * 60 * 60 * 1000;
  const message = async (id: string, sent: boolean, age: number) =>
    storedGroupMessage({ message: id, fileTransfer }, server.key, {
      id,
      contactId: "c1",
      groupId: undefined,
      sent,
      timestamp: new Date(Date.now() - age).toISOString(),
    });
  await storeMessages({
    c1: [
      await message("expired", false, day + 1000),
      await message("recent", false, 1000),
      await message("sent", true, 1000),
    ],
  });
  const { result } = renderHook(
    () => {
      useKeyExpiration();
      return useMessages();
    },
    { wrapper: Providers },
  );
  await waitFor(() => {
    const flags = Object.fromEntries(
      (result.current.messages.c1 || []).map((m) => [m.id, m.hasFileKey]),
    );
    expect(flags).toEqual({ expired: false, recent: true, sent: false });
  });
  const keys = await Promise.all(
    result.current.messages.c1.map(
      async (m) => (await result.current.getDecryptedContent(m))!.fileTransfer!.key,
    ),
  );
  expect(keys).toEqual([undefined, "file-key", undefined]);
});

it("keeps sent and pending group messages usable when the first member is removed", async () => {
  const bobKey = await addBobToGroup();
  let status = 500;
  let toBob = "";
  server.onPut = (id, message) => {
    if (id === "put-bob") toBob = message;
    return status;
  };
  const { result } = await renderLoadedApp();
  await act(async () => void (await result.current.sendMessage("g1", "hello")));
  await act(async () => result.current.deleteContact("c1"));
  status = 201;
  await waitFor(() => expect(result.current.messages.g1[0].pending).toBe(false), { timeout: 4000 });
  expect(JSON.parse(await decryptMessage(toBob, bobKey)).message).toBe("hello");
  const content = await result.current.getDecryptedContent(result.current.messages.g1[0]);
  expect(content!.message).toBe("hello");
});

it("recovers older sent group messages, even if the group's first member has changed", async () => {
  const bobKey = await addBobToGroup();
  await storeMessages({
    g1: [
      await storedGroupMessage({ message: "with alice's key" }, server.key, { id: "a" }),
      await storedGroupMessage({ message: "with bob's key" }, bobKey, { id: "b" }),
    ],
  });
  const { result } = await renderLoadedApp();
  await waitFor(() =>
    expect(result.current.messages.g1?.map((m: Message) => m.usesLocalKey)).toEqual([true, true]),
  );
  await act(async () => result.current.deleteContact("c1"));
  await act(async () => result.current.deleteContact("c2"));
  const texts = await Promise.all(
    result.current.messages.g1.map(
      async (m) => (await result.current.getDecryptedContent(m))!.message,
    ),
  );
  expect(texts).toEqual(["with alice's key", "with bob's key"]);
});

it("keeps received group messages readable after the sender's key changes", async () => {
  await deliver({ message: "hi all", group: "G", groupId: "g1" });
  const { result } = renderHook(() => ({ ...useContacts(), ...useMessages() }), {
    wrapper: Providers,
  });
  await waitFor(() => expect(result.current.messages.g1).toHaveLength(1), { timeout: 3000 });
  const newKey = await exportKey(await generateAESKey());
  await act(async () => {
    const update = await result.current.updateContactKey("c1", newKey);
    await result.current.reEncryptMessagesForKeyChange("c1", update.oldKey!, update.newKey!);
  });
  const content = await result.current.getDecryptedContent(result.current.messages.g1[0]);
  expect(content!.message).toBe("hi all");
});
