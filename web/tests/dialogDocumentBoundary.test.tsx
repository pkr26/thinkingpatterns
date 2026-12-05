// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { Dialog } from "../src/ui";

it("inerts background controls inside the body while preserving the document head", async () => {
  const mount = document.createElement("div");
  const outside = document.createElement("button");
  document.body.append(outside, mount);
  outside.focus();
  const root = createRoot(mount);

  try {
    try {
      await act(async () => {
        root.render(<Dialog title="Account help" onClose={vi.fn()}><button>Continue</button></Dialog>);
      });
      expect(outside.hasAttribute("inert")).toBe(true);
      expect(document.head.hasAttribute("inert")).toBe(false);
      expect(document.activeElement?.textContent).toBe("Continue");
    } finally {
      await act(async () => { root.unmount(); });
    }
    expect(outside.hasAttribute("inert")).toBe(false);
    expect(document.activeElement).toBe(outside);
  } finally {
    mount.remove();
    outside.remove();
  }
});
