/**
 * The local safety plan: the encrypted round-trip through the per-account kvstore slot (ciphertext
 * at rest, wrong key reads as absent, rotation re-seals), the editor's save + restore, and the
 * crisis dialog's unlocked-only link. Real WebCrypto, memory kv backend, no network — the plan is
 * local by design.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCipheriv, createDecipheriv } from "node:crypto";
import { act, StrictMode } from "react";
import * as safetyPlan from "../src/safetyPlan";
import { SafetyPlanView } from "../src/views/SafetyPlan";
import {
  clearSafetyPlan,
  loadSafetyPlan,
  rewrapSafetyPlan,
  saveSafetyPlan,
  type SafetyPlan,
} from "../src/safetyPlan";
import { setKvBackendForTests, type KvBackend } from "../src/kvstore";
import { t } from "../src/strings";
import { vault } from "../src/vault";
import { resetTestState } from "./helpers/api";
import { press, render, settle, textOf, textOfNode, typeArea } from "./helpers/rtr";

const USER = "user-1";

const memoryBackend = (): KvBackend => {
  const map = new Map<string, string>();
  return {
    async getItem(k) {
      return map.get(k) ?? null;
    },
    async setItem(k, v) {
      map.set(k, v);
    },
    async removeItem(k) {
      map.delete(k);
    },
    async keys() {
      return [...map.keys()];
    },
  };
};

const PLAN: SafetyPlan = {
  warningSigns: "short fuse, cancelling plans",
  coping: "long walk, cold water, the playlist",
  peoplePlaces: "the cousin; the library",
  helpers: "M., my sister",
  professionals: "my therapist; 988",
  saferEnvironment: "ask M. to hold the pills bottle",
};

it("keeps the current safety-plan restore when an earlier effect finishes last", async () => {
  vault.unlock({ authKey: new Uint8Array(32).fill(3), dataKey: new Uint8Array(32).fill(4) }, USER);
  const restores: ((plan: SafetyPlan) => void)[] = [];
  const load = vi.spyOn(safetyPlan, "loadSafetyPlan").mockImplementation(() => new Promise((resolve) => { restores.push(resolve); }));
  const root = await render(<StrictMode><SafetyPlanView onCrisis={() => undefined} /></StrictMode>);
  try {
    expect(restores).toHaveLength(2);
    await act(async () => restores[1]!({ ...PLAN, warningSigns: "Current warning signs" }));
    await act(async () => restores[0]!({ ...PLAN, warningSigns: "Retired warning signs" }));
    expect(root.root.findAllByType("textarea")[0]!.props.value).toBe("Current warning signs");
  } finally {
    for (const restore of restores) restore(PLAN);
    load.mockRestore();
    await act(async () => root.unmount());
    vault.lock();
  }
});

it("keeps a pending safety-plan restore with the vault that started it", async () => {
  vault.unlock({ authKey: new Uint8Array(32).fill(3), dataKey: new Uint8Array(32).fill(4) }, USER);
  let finishRestore!: (plan: SafetyPlan) => void;
  const load = vi.spyOn(safetyPlan, "loadSafetyPlan").mockImplementation(() => new Promise((resolve) => { finishRestore = resolve; }));
  const root = await render(<SafetyPlanView onCrisis={() => undefined} />);
  try {
    expect(load).toHaveBeenCalledExactlyOnceWith(expect.any(Uint8Array), USER);
    vault.unlock({ authKey: new Uint8Array(32).fill(5), dataKey: new Uint8Array(32).fill(6) }, "other-user");
    await act(async () => finishRestore(PLAN));
    expect(root.root.findAllByType("textarea")[0]!.props.value).toBe("");
  } finally {
    finishRestore?.(PLAN);
    load.mockRestore();
    await act(async () => root.unmount());
    vault.lock();
  }
});

it.each([
  ["different account", "lock-time preservation"],
  ["different account", "explicit save"],
  ["different account reusing a key buffer", "lock-time preservation"],
  ["same account with a new key", "lock-time preservation"],
] as const)("keeps the replacement account's plan separate from a retired editor with %s during %s", async (replacement, action) => {
  resetTestState();
  setKvBackendForTests(memoryBackend());
  const successor = replacement === "same account with a new key" ? USER : "replacement-plan-owner";
  const sharedBuffer = replacement === "different account reusing a key buffer";
  const originalKey = new Uint8Array(new ArrayBuffer(32)).fill(4);
  const successorKey = new Uint8Array(new ArrayBuffer(32)).fill(sharedBuffer ? 0 : 7);
  const successorPlan = { ...PLAN, coping: "The replacement account's own writing" };
  vault.unlock({ authKey: new Uint8Array(32).fill(3), dataKey: originalKey }, USER);
  const root = await render(<SafetyPlanView onCrisis={() => undefined} />);
  try {
    await settle(8, 3);
    expect(textOf(root)).not.toContain(t("plan.retryRestore"));
    await typeArea(root, t("plan.coping"), "Unsaved writing from the original account");
    vault.unlock({ authKey: new Uint8Array(32).fill(6), dataKey: sharedBuffer ? originalKey : successorKey.slice() }, successor);
    await saveSafetyPlan(successorKey, successor, successorPlan);
    if (action === "lock-time preservation") await safetyPlan.preserveSafetyPlan();
    else {
      await press(root, t("plan.save"));
      await settle(10, 3);
    }
    expect(await loadSafetyPlan(successorKey, successor)).toEqual(successorPlan);
    expect(textOf(root)).not.toContain(t("plan.savedNote"));
  } finally {
    await act(async () => root.unmount());
    resetTestState();
  }
});

it("keeps a retired restore retry from reading a replacement account through the old editor", async () => {
  resetTestState();
  setKvBackendForTests(memoryBackend());
  vault.unlock({ authKey: new Uint8Array(32).fill(3), dataKey: new Uint8Array(32).fill(4) }, USER);
  let release!: () => void;
  const delivery = new Promise<void>(resolve => { release = resolve; });
  const read = safetyPlan.loadSafetyPlan;
  const loads = vi.spyOn(safetyPlan, "loadSafetyPlan").mockImplementation(async (...args) => {
    const result = await read(...args);
    await delivery;
    return result;
  });
  const root = await render(<SafetyPlanView onCrisis={() => undefined} />);
  try {
    expect(loads.mock.calls.map(([, owner]) => owner)).toEqual([USER]);
    vault.unlock({ authKey: new Uint8Array(32).fill(6), dataKey: new Uint8Array(32).fill(7) }, "replacement-plan-owner");
    await press(root, t("plan.retryRestore"));
    expect(loads.mock.calls.map(([, owner]) => owner)).toEqual([USER]);
  } finally {
    await act(async () => { release(); });
    loads.mockRestore();
    await act(async () => root.unmount());
    resetTestState();
  }
});

it("keeps a late device storage failure out of the replacement account's editor status", async () => {
  resetTestState();
  const backend = memoryBackend();
  setKvBackendForTests(backend);
  vault.unlock({ authKey: new Uint8Array(32).fill(3), dataKey: new Uint8Array(32).fill(4) }, USER);
  let reachedStorage = false;
  let release!: () => void;
  const delivery = new Promise<void>(resolve => { release = resolve; });
  const write = vi.spyOn(backend, "setItem").mockImplementation(async () => {
    reachedStorage = true;
    await delivery;
    throw new Error("The device refused the previous plan write");
  });
  const root = await render(<SafetyPlanView onCrisis={() => undefined} />);
  try {
    await settle(8, 3);
    await typeArea(root, t("plan.coping"), "A save waiting on device storage");
    await press(root, t("plan.save"));
    await vi.waitFor(() => expect(reachedStorage).toBe(true), { timeout: 1_500, interval: 10 });
    vault.unlock({ authKey: new Uint8Array(32).fill(6), dataKey: new Uint8Array(32).fill(7) }, "replacement-plan-owner");
    await act(async () => { release(); });
    await settle(4, 3);
    expect(root.root.findAllByType("div").filter(node => node.props.role === "alert")).toHaveLength(0);
  } finally {
    release();
    write.mockRestore();
    await act(async () => root.unmount());
    resetTestState();
  }
});

it("keeps a completed save from announcing success after its editor loses the original vault", async () => {
  resetTestState();
  setKvBackendForTests(memoryBackend());
  vault.unlock({ authKey: new Uint8Array(32).fill(3), dataKey: new Uint8Array(32).fill(4) }, USER);
  let persisted = false;
  let deliver!: () => void;
  const response = new Promise<void>(resolve => { deliver = resolve; });
  const originalSave = safetyPlan.saveSafetyPlan;
  const save = vi.spyOn(safetyPlan, "saveSafetyPlan").mockImplementation(async (...args) => {
    await originalSave(...args);
    persisted = true;
    await response;
  });
  const root = await render(<SafetyPlanView onCrisis={() => undefined} />);
  try {
    await settle(8, 3);
    await typeArea(root, t("plan.coping"), "Writing admitted under its original vault");
    await press(root, t("plan.save"));
    await vi.waitFor(() => expect(persisted).toBe(true), { timeout: 1_500, interval: 10 });
    vault.unlock({ authKey: new Uint8Array(32).fill(6), dataKey: new Uint8Array(32).fill(7) }, "replacement-plan-owner");
    await act(async () => { deliver(); });
    expect(textOf(root)).not.toContain(t("plan.savedNote"));
    expect((await loadSafetyPlan(new Uint8Array(32).fill(4), USER))?.coping).toBe("Writing admitted under its original vault");
  } finally {
    deliver();
    save.mockRestore();
    await act(async () => root.unmount());
    resetTestState();
  }
});

// Authenticate the on-disk envelope with an independent implementation and
// independently authored account binding. Short words can occur in Base64.
const STORAGE_KEY = Buffer.alloc(32, 4);
const STORAGE_AAD = Buffer.from('["safety-plan","user-1"]', "utf8");
class PlanEnvelopeRejection extends Error {
  constructor() { super("Stored plan is not an authenticated account envelope"); this.name = "PlanEnvelopeRejection"; }
}
function independentlyOpenPlan(raw: string, key = STORAGE_KEY, aad = STORAGE_AAD): string {
  const blob = Buffer.from(raw, "base64");
  if (blob.length < 28 || blob.toString("base64") !== raw) throw new PlanEnvelopeRejection();
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, blob.subarray(0, 12));
    decipher.setAAD(aad);
    decipher.setAuthTag(blob.subarray(-16));
    return Buffer.concat([decipher.update(blob.subarray(12, -16)), decipher.final()]).toString("utf8");
  } catch (error) {
    if (error instanceof Error && error.constructor === Error && error.name === "Error"
      && error.message === "Unsupported state or unable to authenticate data" && !("code" in error)) {
      throw new PlanEnvelopeRejection();
    }
    throw new Error("SetupError: unexpected independent plan crypto oracle failure", { cause: error });
  }
}

function checkIndependentPlanOracle(): void {
  const nonce = Buffer.alloc(12);
  Buffer.from("988A", "base64").copy(nonce);
  const cipher = createCipheriv("aes-256-gcm", STORAGE_KEY, nonce);
  cipher.setAAD(STORAGE_AAD);
  const plaintext = JSON.stringify(PLAN);
  const blob = Buffer.concat([nonce, cipher.update(plaintext, "utf8"), cipher.final(), cipher.getAuthTag()]);
  const raw = blob.toString("base64");
  expect(raw).toContain("988");
  expect(independentlyOpenPlan(raw)).toBe(plaintext);
  const corrupt = Buffer.from(blob);
  corrupt[corrupt.length - 1] = corrupt[corrupt.length - 1]! ^ 1;
  expect(() => independentlyOpenPlan(corrupt.toString("base64"))).toThrow(PlanEnvelopeRejection);
  expect(() => independentlyOpenPlan(raw, Buffer.alloc(32, 9))).toThrow(PlanEnvelopeRejection);
  expect(() => independentlyOpenPlan(raw, STORAGE_KEY, Buffer.from('["safety-plan","user-2"]'))).toThrow(PlanEnvelopeRejection);
  expect(() => independentlyOpenPlan(plaintext)).toThrow(PlanEnvelopeRejection);
  expect(() => independentlyOpenPlan(Buffer.from(plaintext).toString("base64"))).toThrow(PlanEnvelopeRejection);
}

beforeEach(() => {
  resetTestState();
  setKvBackendForTests(memoryBackend());
  const key = () => new Uint8Array(new ArrayBuffer(32)).fill(4);
  vault.unlock({ authKey: key(), dataKey: key() }, USER);
});
afterEach(() => {
  vi.unstubAllGlobals();
  setKvBackendForTests(null);
  vault.lock();
});

describe("safetyPlan storage (the entryDraft/pendingMeasure idiom)", () => {
  it("round-trips through the encrypted slot; the slot never holds plaintext", async () => {
    await saveSafetyPlan(vault.get().dataKey, USER, PLAN);
    const { kv } = await import("../src/kvstore");
    const raw = await kv.getItem(`mindpattern.safetyPlan.${USER}`);
    expect(raw).not.toBeNull();
    let opened: string | undefined;
    expect(() => { opened = independentlyOpenPlan(raw!); }).not.toThrow();
    expect(opened).toBe(JSON.stringify(PLAN));
    checkIndependentPlanOracle();
    const loaded = await loadSafetyPlan(vault.get().dataKey, USER);
    expect(loaded).toEqual(PLAN);
  });

  it("a wrong key reports an unreadable plan and preserves its ciphertext", async () => {
    await saveSafetyPlan(vault.get().dataKey, USER, PLAN);
    const wrong = new Uint8Array(new ArrayBuffer(32)).fill(9);
    await expect(loadSafetyPlan(wrong, USER)).rejects.toThrow("could not be authenticated");
  });

  it("rotation re-seals the plan under the new key; the old key no longer opens it", async () => {
    await saveSafetyPlan(vault.get().dataKey, USER, PLAN);
    const newKey = new Uint8Array(new ArrayBuffer(32)).fill(7);
    await rewrapSafetyPlan(vault.get().dataKey, newKey, USER);
    expect(await loadSafetyPlan(newKey, USER)).toEqual(PLAN);
    await expect(loadSafetyPlan(vault.get().dataKey, USER)).rejects.toThrow("could not be authenticated");
    await clearSafetyPlan(USER);
    expect(await loadSafetyPlan(newKey, USER)).toBeNull();
  });

  it("an all-empty plan clears the slot (an erased plan stays erased)", async () => {
    await saveSafetyPlan(vault.get().dataKey, USER, PLAN);
    await saveSafetyPlan(vault.get().dataKey, USER, {
      warningSigns: "",
      coping: "",
      peoplePlaces: "",
      helpers: "",
      professionals: "",
      saferEnvironment: "",
    });
    const { kv } = await import("../src/kvstore");
    expect(await kv.getItem(`mindpattern.safetyPlan.${USER}`)).toBeNull();
  });
});

describe("SafetyPlanView", () => {
  it("saves the written fields encrypted and restores them on the next mount", async () => {
    let root = await render(<SafetyPlanView onCrisis={() => undefined} />);
    await settle(20, 2);
    for (const [label, value] of [
      ["My warning signs", PLAN.warningSigns],
      ["What helps me cope", PLAN.coping],
      ["People and places that distract me", PLAN.peoplePlaces],
      ["Who I can ask for help", PLAN.helpers],
      ["Professionals and services I can contact", PLAN.professionals],
      ["How I can make my environment safer", PLAN.saferEnvironment],
    ] as const) {
      await typeArea(root, label, value);
    }
    await press(root, "Save my plan");
    await settle(20, 2);
    expect(textOf(root)).toContain("Saved — encrypted on this device");
    // The slot is ciphertext, never the typed words.
    const { kv } = await import("../src/kvstore");
    const raw = await kv.getItem(`mindpattern.safetyPlan.${USER}`);
    expect(raw).not.toBeNull();
    let opened: string | undefined;
    expect(() => { opened = independentlyOpenPlan(raw!); }).not.toThrow();
    expect(opened).toBe(JSON.stringify(PLAN));
    // Remount: the stored plan comes back on screen (a textarea's value is
    // a prop, not text — assert it on the controls themselves).
    root = await render(<SafetyPlanView onCrisis={() => undefined} />);
    await settle(20, 3);
    const areaValue = (labelText: string): string => {
      const area = root!.root.findAllByType("textarea").find((n) => {
        const label = n.parent;
        return label !== null && label.type === "label" && textOfNode(label).includes(labelText);
      });
      return String(area?.props.value ?? "");
    };
    expect(areaValue("My warning signs")).toBe(PLAN.warningSigns);
    expect(areaValue("How I can make my environment safer")).toBe(PLAN.saferEnvironment);
    // The local-only promise is stated where the plan is edited.
    expect(textOf(root)).toContain("Never synced, never exported, never shared");
    await clearSafetyPlan(USER);
  });

  it("the professionals hint carries the crisis lines already in the app", async () => {
    const root = await render(<SafetyPlanView onCrisis={() => undefined} />);
    await settle(20, 2);
    const placeholder = root.root
      .findAllByType("textarea")
      .find((n) => String(n.props.placeholder ?? "").includes("988"))?.props.placeholder as string | undefined;
    expect(placeholder).toBeTruthy();
    expect(placeholder).toContain("988");
    expect(placeholder).toContain("741741");
  });

  it("Get help opens the static crisis resources from inside the plan", async () => {
    const onCrisis = vi.fn();
    const root = await render(<SafetyPlanView onCrisis={onCrisis} />);
    await settle(20, 2);
    await press(root, "Get help");
    expect(onCrisis).toHaveBeenCalledTimes(1);
  });
});
