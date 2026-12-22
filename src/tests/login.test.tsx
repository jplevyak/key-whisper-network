import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { AuthProvider, useAuth } from "@/contexts/AuthContext";
import { arrayBufferToBase64 } from "@/utils/encryption";
import { db } from "@/utils/indexedDB";
import { secureStorage } from "@/utils/secureStorage";

const REGISTERED = new Uint8Array([1, 1, 1]);
const OTHER = new Uint8Array([2, 2, 2]);
const getCredential = vi.fn();

/** Makes the browser return this passkey. Its ID doubles as its PRF secret. */
const usePasskey = (id: Uint8Array, supportsPrf = true) =>
  getCredential.mockResolvedValue({
    rawId: id.slice().buffer,
    getClientExtensionResults: () =>
      supportsPrf ? { prf: { results: { first: id } } } : {},
  });

/** Renders a fresh app, as after a page reload, and logs in. */
const login = async (allowAnyPasskey?: boolean) => {
  secureStorage.clearKey();
  const { result } = renderHook(() => useAuth(), { wrapper: AuthProvider });
  await waitFor(() => expect(result.current.isLoading).toBe(false));
  await act(async () => {
    await result.current.login("me", allowAnyPasskey);
  });
  return result;
};

beforeEach(() => {
  getCredential.mockReset();
  vi.stubGlobal("PublicKeyCredential", {
    isUserVerifyingPlatformAuthenticatorAvailable: async () => true,
  });
  Object.defineProperty(navigator, "credentials", {
    value: { get: getCredential },
    configurable: true,
  });
  localStorage.setItem("passkey-credential-id", arrayBufferToBase64(REGISTERED.buffer));
  localStorage.setItem("passkey-saltForKeyGen", arrayBufferToBase64(new Uint8Array(32).buffer));
});

it("only offers the registered passkey", async () => {
  usePasskey(REGISTERED);
  const auth = await login();
  expect(auth.current.isAuthenticated).toBe(true);
  const { allowCredentials } = getCredential.mock.calls[0][0].publicKey;
  expect(allowCredentials).toHaveLength(1);
  expect([...allowCredentials[0].id]).toEqual([...REGISTERED]);
});

it("rejects a passkey that does not unlock the data, and leaves the data intact", async () => {
  usePasskey(REGISTERED);
  await login();
  await db.set("contacts", "all", "[1]");

  usePasskey(OTHER);
  const failed = await login(true);
  expect(failed.current.isAuthenticated).toBe(false);
  expect(failed.current.loginProblem).toBe("unreadable");

  usePasskey(REGISTERED);
  const ok = await login();
  expect(ok.current.isAuthenticated).toBe(true);
  expect(ok.current.loginProblem).toBeNull();
  expect(await db.get("contacts", "all")).toBe("[1]");
});

it("remembers a different passkey once it has unlocked the data", async () => {
  usePasskey(OTHER);
  await login(true);
  expect(getCredential.mock.calls[0][0].publicKey.allowCredentials).toEqual([]);
  expect(localStorage.getItem("passkey-credential-id")).toBe(arrayBufferToBase64(OTHER.buffer));
});

it("rejects a login without PRF when the data needs it, then recovers", async () => {
  usePasskey(REGISTERED);
  await login();
  await db.set("contacts", "all", "[1]");

  usePasskey(REGISTERED, false);
  expect((await login()).current.isAuthenticated).toBe(false);

  usePasskey(REGISTERED);
  expect((await login()).current.isAuthenticated).toBe(true);
  expect(await db.get("contacts", "all")).toBe("[1]");
});

it("allows the first login without PRF support", async () => {
  usePasskey(REGISTERED, false);
  expect((await login()).current.isAuthenticated).toBe(true);
});
