import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { vault } from "../src/vault";
import { EntryView } from "../src/views/Entry";
import { installSession, jsonResponse, resetTestState, stubFetch } from "./helpers/api";
import { press, render, textOf, typeArea, waitForResult } from "./helpers/rtr";

afterEach(() => { vi.unstubAllGlobals(); resetTestState(); });

it("explains why a draft cannot be saved if the key vault locks before the press", async () => {
  resetTestState();
  const owner = "locked-draft-owner";
  installSession(owner);
  vault.unlock({ authKey: crypto.getRandomValues(new Uint8Array(32)), dataKey: crypto.getRandomValues(new Uint8Array(32)) }, owner);
  const requests = stubFetch(() => jsonResponse({ id: "unexpected" }, { status: 201 }));
  const saved = vi.fn();
  const view = await render(<EntryView onSaved={saved} />);
  try {
    await waitForResult(() => !view.root.findByType("textarea").props.disabled, "hydrated writing field");
    await typeArea(view, "How was today?", "A draft to keep through lock.");
    vault.lock();
    await press(view, "Save entry");
    expect(textOf(view)).toContain("Your session locked — sign in again.");
    expect(view.root.findByType("textarea").props.value).toBe("A draft to keep through lock.");
    expect(saved).not.toHaveBeenCalled();
    expect(requests).not.toHaveBeenCalled();
  } finally {
    await act(async () => view.unmount());
  }
});
