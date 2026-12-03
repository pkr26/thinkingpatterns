import { expect, it, vi } from "vitest";
import type { SecureStoreBackend } from "../src/secureStore";
import { runTestControl } from "./helpers/testControl";

it("preserves a replacement account when deletion resumes before cold-start credential hydration", async () => {
  // Native storage survives a JS process restart. Both client modules use
  // their real encrypted credential writer and reader over the same slots.
  let deviceKey: string | null = null;
  const slots = new Map<string, string>();
  const durable: SecureStoreBackend = {
    readDeviceKey: async () => deviceKey,
    writeDeviceKey: async value => { deviceKey = value; },
    getItem: async key => slots.get(key) ?? null,
    setItem: async (key, value) => { slots.set(key, value); },
    removeItem: async key => { slots.delete(key); },
  };
  const deletedOwner = "d".repeat(32);
  const replacementOwner = "e".repeat(32);
  const install = async () => {
    const { setSecureStoreBackend } = await import("../src/secureStore");
    runTestControl(setSecureStoreBackend, durable);
    return (await import("../src/api/client")).api;
  };

  const previous = await install();
  await previous.setSession("replacement-token", replacementOwner, "bob");
  vi.resetModules();
  const restarted = await install();
  await expect(restarted.retireDeletedSession(deletedOwner)).rejects.toMatchObject({ code: "stale_operation" });
  expect(await restarted.getUserId()).toBe(replacementOwner);
  expect(await restarted.getUsername()).toBe("bob");
  expect(await restarted.isLoggedIn()).toBe(true);
});
