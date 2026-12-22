import { act, waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { decryptMessage } from "@/utils/encryption";
import { nextRetryDelay } from "@/utils/retryDelay";
import { addBobToGroup, renderLoadedApp, server, settle, setupApp } from "./harness";

vi.mock("@/contexts/AuthContext", async () => {
  const { auth } = await import("./auth-state");
  return { useAuth: () => ({ ...auth }) };
});

beforeEach(setupApp);

it("retries a group message only for members who did not get it, even after a restart", async () => {
  await addBobToGroup();
  const sentTo: string[] = [];
  let bobStatus = 500;
  server.onPut = (id) => {
    sentTo.push(id);
    return id === "put-bob" ? bobStatus : 201;
  };
  const count = (id: string) => sentTo.filter((x) => x === id).length;

  const first = await renderLoadedApp();
  await act(async () => void (await first.result.current.sendMessage("g1", "hi")));
  await waitFor(() => expect(count("put-bob")).toBeGreaterThanOrEqual(2), { timeout: 4000 });
  expect(count("put")).toBe(1);
  expect(first.result.current.messages.g1[0].pending).toBe(true);
  await settle();
  first.unmount();

  bobStatus = 201;
  const second = await renderLoadedApp();
  await waitFor(() => expect(second.result.current.messages.g1?.[0].pending).toBe(false), {
    timeout: 4000,
  });
  const bobTotal = count("put-bob");
  await settle(1200);
  expect(count("put")).toBe(1);
  expect(count("put-bob")).toBe(bobTotal);
}, 15000); // Waits for several of the 1-second retries

it("doubles the retry delay up to a minute", () => {
  const delays = [nextRetryDelay()];
  while (delays.length < 9) delays.push(nextRetryDelay(delays[delays.length - 1]));
  expect(delays).toEqual([1, 2, 4, 8, 16, 32, 60, 60, 60].map((s) => s * 1000));
});

it("backs off, but retries in order at once for a new message or when back online", async () => {
  await addBobToGroup();
  let status = 500;
  const attempts: string[] = [];
  server.onPut = (_, message) => {
    attempts.push(message);
    return status;
  };
  const { result } = await renderLoadedApp();
  const send = (text: string) =>
    act(async () => void (await result.current.sendMessage("c1", text)));

  await send("first");
  await settle(5500);
  // Without backoff there would be at least 5 attempts by now.
  expect(attempts.length).toBeGreaterThanOrEqual(2);
  expect(attempts.length).toBeLessThanOrEqual(3);

  status = 201;
  attempts.length = 0;
  await send("second");
  await waitFor(() => expect(attempts).toHaveLength(2), { timeout: 1500 });
  const texts = await Promise.all(
    attempts.map(async (m) => JSON.parse(await decryptMessage(m, server.key)).message),
  );
  expect(texts).toEqual(["first", "second"]);

  status = 500;
  attempts.length = 0;
  await send("third");
  // After the third failure the next retry is 4 seconds away.
  await waitFor(() => expect(attempts).toHaveLength(3), { timeout: 15000 });
  await settle();
  status = 201;
  attempts.length = 0;
  window.dispatchEvent(new Event("online"));
  await waitFor(() => expect(attempts).toHaveLength(1), { timeout: 1500 });
}, 40000);
