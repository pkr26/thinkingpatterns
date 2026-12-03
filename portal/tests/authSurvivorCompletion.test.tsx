// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { auth, clearSession, hasSession } from "../src/api";
import * as crypto from "../src/crypto";
import { LoginView } from "../src/views/LoginView";

it("checks the clinician registration policy again after returning to sign-in", async () => {
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  let finish!: (value: { sharing_available: boolean }) => void;
  const response = new Promise<{ sharing_available: boolean }>((ok) => { finish = ok; });
  const meta = vi.spyOn(auth, "meta").mockResolvedValueOnce({ sharing_available: false }).mockReturnValueOnce(response);
  async function click(label: string) {
    const button = Array.from(host.querySelectorAll("button")).find((node) => node.textContent === label);
    if (!button || button.disabled) throw new Error("SetupError: no active button " + label);
    await act(async () => button.click());
  }
  try {
    await act(async () => root.render(<LoginView onReady={vi.fn()} />));
    await click("Create a therapist account instead");
    expect(host.textContent).toContain("New clinician enrollment is unavailable on this server.");
    await click("Back to sign in");
    await click("Create a therapist account instead");
    expect(host.textContent).toContain("Checking this server's clinician enrollment policy");
    expect(host.textContent).not.toContain("New clinician enrollment is unavailable on this server.");
    await act(async () => finish({ sharing_available: true }));
    expect(host.textContent).not.toContain("Checking this server's clinician enrollment policy");
    expect(meta).toHaveBeenCalledTimes(2);
  } finally { finish({sharing_available:false}); await act(async () => root.unmount()); host.remove(); meta.mockRestore(); }
});

it.each([false, true])("hands off only a current sign-in when the original form has retired=%s", async (retired) => {
  clearSession();
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  let finish!: (value: Awaited<ReturnType<typeof auth.login>>) => void;
  const pending = new Promise<Awaited<ReturnType<typeof auth.login>>>((resolve) => { finish = resolve; });
  const login = vi.spyOn(auth, "login").mockReturnValue(pending);
  const revoke = vi.spyOn(auth, "logoutBearer").mockResolvedValue(null);
  vi.spyOn(auth, "saltFor").mockResolvedValue({ salt: "QUJDREVGR0hJSktMTU5PUA==" });
  vi.spyOn(crypto, "deriveMasterKey").mockImplementation(async () => new Uint8Array(32));
  vi.spyOn(crypto, "derivePortalKeys").mockImplementation(async () => ({
    authKey: new Uint8Array(32), wrapKek: new Uint8Array(32), noteKey: new Uint8Array(32),
  }));
  const ready = vi.fn();
  async function type(selector: string, value: string) {
    const input = host.querySelector<HTMLInputElement>(selector)!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }
  try {
    await act(async () => root.render(<LoginView onReady={ready} />));
    await type('input[autocomplete="username"]', "reader");
    await type('input[autocomplete="current-password"]', "test password");
    const submit = host.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    await act(async () => submit.click());
    expect(login).toHaveBeenCalledOnce();
    if (retired) await act(async () => root.render(<p>Replacement screen</p>));
    const token = { token: "test-owned-token", user_id: "a".repeat(32), expires_in: 120, role: "therapist" };
    await act(async () => finish(token));
    if (retired) {
      expect(ready).not.toHaveBeenCalled();
      expect(revoke).toHaveBeenCalledWith(window.location.origin, token.token);
      expect(hasSession()).toBe(false);
    } else {
      expect(ready).toHaveBeenCalledOnce();
      expect(ready.mock.calls[0]?.[1]).toEqual(token);
      expect(revoke).not.toHaveBeenCalled();
      expect(hasSession()).toBe(true);
    }
  } finally { await act(async () => root.unmount()); clearSession(); vi.restoreAllMocks(); host.remove(); }
});
