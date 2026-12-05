/** Direct React Activity host with controlled native storage; not a device-navigation test. */
import { beforeEach, expect, it, vi } from "vitest";
import React from "react";

vi.mock("../../src/api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/api/client")>();
  const { makeApiMock, ApiError } = await import("../helpers/apiMock");
  return { ...actual, ApiError, api: makeApiMock() };
});
vi.mock("../../src/store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/store")>();
  return { ...actual, useSession: () => ({ touchActivity: () => {}, unlockDays: 30 }) };
});

const { api } = await import("../../src/api/client");
const { QuestionScreen } = await import("../../src/screens/QuestionScreen");
const { vault } = await import("../../src/vault");
const { buildAad, encrypt } = await import("../../src/crypto/envelope");
const { textOf, touchableByLabel } = await import("../helpers/rtr");
const { resetApi } = await import("../helpers/apiMock");
const storage = (await import("../helpers/storageMock")).default;
const dataKey = Buffer.alloc(32, 5);
const FOR_DATE = "2026-09-03";
const questionBlob = (question: string, forDate: string, patternPid: string): string =>
  encrypt(dataKey, Buffer.from(JSON.stringify({ for_date: forDate, question, pattern_pid: patternPid })), buildAad("question", "user-1", forDate)).toString("base64");

beforeEach(async () => {
  const { __setLocaleForTests } = await import("../../src/strings"); __setLocaleForTests("en");
  resetApi(api as never);
  storage.__reset();
  vault.lock();
  vault.unlock({ masterKey: Buffer.alloc(32), authKey: Buffer.alloc(32, 1), dataKey: Buffer.from(dataKey) }, "user-1");
});

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const responseText = "What repeats?";
const feedbackKey = "@mindpattern/question_feedback.user-1";
const failureCopyText = "Your answer stays on this device; it could not be saved just now.";
const uncertainCopyText = "Your answer may have been saved. To avoid a duplicate, it cannot be sent again right now.";

type GateKind = "read" | "write" | "writeThenReject" | "rejectDispatchedWrite";
async function activityFixture(kind: GateKind = "read") {
  const { Activity } = await import("react");
  const { default: RTR, act } = await import("react-test-renderer");
  const feedbackModule = await import("../../src/questionFeedback");
  const realRecord = feedbackModule.beginFeedbackTap;
  const records: Array<{settled: Promise<"resolved" | "rejected">}> = [];
  const record = vi.spyOn(feedbackModule, "beginFeedbackTap").mockImplementation((...args) => {
    const attempt = realRecord(...args);
    records.push({settled: attempt.result.then(() => "resolved" as const, () => "rejected" as const)});
    return attempt;
  });
  vi.mocked(api.insights).mockResolvedValue({ phase: "insight", active_days: 31, days_remaining: 0 } as never);
  vi.mocked(api.questionToday).mockResolvedValue({ for_date: FOR_DATE, blob: questionBlob(responseText, FOR_DATE, "pid-1") } as never);
  let release!: () => void, reject!: (reason: Error) => void, entered!: () => void;
  const blocked = new Promise<void>((resolve, fail) => { release = resolve; reject = fail; });
  const started = new Promise<void>(resolve => { entered = resolve; });
  const get0 = storage.getItem.bind(storage), set0 = storage.setItem.bind(storage);
  let held = false;
  const get = vi.spyOn(storage, "getItem").mockImplementation(async (key) => {
    if (kind === "read" && key === feedbackKey && !held) { held = true; entered(); await blocked; }
    return get0(key);
  });
  const set = vi.spyOn(storage, "setItem").mockImplementation(async (key, value) => {
    if (key === feedbackKey && !held && (kind === "writeThenReject" || kind === "rejectDispatchedWrite")) {
      held = true;
      if (kind === "writeThenReject") await set0(key, value);
      entered(); await blocked;
      throw new Error("native write acknowledgment unavailable");
    }
    if (kind === "write" && key === feedbackKey && !held) { held = true; entered(); await blocked; }
    return set0(key, value);
  });
  const nav = { navigate: vi.fn() };
  const view = (mode: "visible" | "hidden") => <Activity mode={mode}><QuestionScreen navigation={nav} /></Activity>;
  let root!: ReturnType<typeof RTR.create>;
  const settle = async () => { for (let n = 0; n < 4; n++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); }); };
  await act(async () => { root = RTR.create(view("visible")); });
  await settle(); expect(textOf(root)).toContain(responseText);
  return {
    root, nav, records, started, release, reject,
    settle,
    async press(label: string) { await act(async () => { touchableByLabel(root, label).props.onPress(); }); },
    async setMode(mode: "visible" | "hidden") { await act(async () => root.update(view(mode))); await settle(); },
    async finishRecord(index: number) { let result!: "resolved" | "rejected"; await act(async () => { result = await records[index]!.settled; }); await settle(); return result; },
    async cleanup() { release(); await Promise.allSettled(records.map(row => row.settled)); await settle(); get.mockRestore(); set.mockRestore(); record.mockRestore(); await act(async () => root.unmount()); },
  };
}

it.each(["hidden", "visible"] as const)("retires feedback presses captured before the question view was hidden, even when it is %s", async mode => {
  const { act } = await import("react-test-renderer");
  const h = await activityFixture();
  try {
    const pendingPress = touchableByLabel(h.root, "This resonated").props.onPress;
    await h.setMode("hidden");
    if (mode === "visible") await h.setMode("visible");

    await act(async () => pendingPress());
    await h.settle();
    expect(h.records).toHaveLength(0);
    h.release();
    expect(await storage.getItem(feedbackKey)).toBeNull();

    if (mode === "visible") {
      await h.press("This resonated");
      expect(await h.finishRecord(0)).toBe("resolved");
      expect(await storage.getItem(feedbackKey)).not.toBeNull();
    }
  } finally {
    await h.cleanup();
  }
});

it("ignores refresh and draft presses captured before a question view is replaced", async () => {
  const { act } = await import("react-test-renderer");
  const { t } = await import("../../src/strings");
  const h = await activityFixture();
  try {
    const refreshLabel = t("question.refresh");
    const retiredRefresh = touchableByLabel(h.root, refreshLabel).props.onPress;
    const retiredDraft = touchableByLabel(h.root, t("question.writeAbout")).props.onPress;
    await h.setMode("hidden");
    await h.setMode("visible");
    const previousReads = vi.mocked(api.insights).mock.calls.length;

    await act(async () => { retiredRefresh(); retiredDraft(); });
    await h.settle();
    expect(api.insights).toHaveBeenCalledTimes(previousReads);
    expect(h.nav.navigate).not.toHaveBeenCalled();

    await h.press(refreshLabel);
    await h.settle();
    expect(api.insights).toHaveBeenCalledTimes(previousReads + 1);
  } finally {
    await h.cleanup();
  }
});

it("clears an earlier question while the same account's replacement key is loading", async () => {
  const { act } = await import("react-test-renderer");
  const h = await activityFixture();
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  try {
    await h.setMode("hidden");
    await act(async () => vault.unlock({ masterKey: Buffer.alloc(32), authKey: Buffer.alloc(32, 2), dataKey: Buffer.from(dataKey) }, "user-1"));
    vi.mocked(api.insights).mockImplementationOnce(async () => {
      await pending;
      return { phase: "insight", active_days: 31, days_remaining: 0 } as never;
    });
    await h.setMode("visible");
    expect(textOf(h.root)).not.toContain(responseText);
    release();
    await h.settle();
    expect(textOf(h.root)).toContain(responseText);
  } finally { release(); await h.cleanup(); }
});

it("loads the replacement account while an older first-frame lookup is pending", async () => {
  const { default: RTR, act } = await import("react-test-renderer");
  const keys = vault.get().dataKey;
  const replacementQuestion = "Question for the replacement account";
  const phase = { phase: "insight", active_days: 31, days_remaining: 0 } as never;
  let release!: () => void;
  const previous = new Promise<void>(resolve => { release = resolve; });
  vi.mocked(api.insights).mockImplementationOnce(async () => { await previous; return phase; }).mockResolvedValue(phase);
  let root!: ReturnType<typeof RTR.create>;
  function NativeFirstFrame() {
    React.useLayoutEffect(() => {
      touchableByLabel(root, "Show today's question").props.onPress();
      vault.unlock({ masterKey: Buffer.alloc(32), authKey: Buffer.alloc(32, 2), dataKey: keys }, "user-2");
      vi.mocked(api.getUserId).mockResolvedValue("user-2");
      const payload = Buffer.from(JSON.stringify({ for_date: FOR_DATE, question: replacementQuestion, pattern_pid: "pid-new" }));
      const blob = encrypt(keys, payload, buildAad("question", "user-2", FOR_DATE)).toString("base64");
      vi.mocked(api.questionToday).mockResolvedValue({ for_date: FOR_DATE, blob } as never);
    }, []);
    return <QuestionScreen navigation={{ navigate: vi.fn() }} />;
  }
  try {
    await act(async () => { root = RTR.create(<NativeFirstFrame />); });
    await act(async () => { await new Promise<void>(resolve => setTimeout(resolve, 0)); });
    expect(api.insights).toHaveBeenCalledTimes(2);
    expect(textOf(root)).toContain(replacementQuestion);
    await act(async () => release());
    expect(textOf(root)).toContain(replacementQuestion);
  } finally {
    release();
    if (root) await act(async () => root.unmount());
  }
});

it("can display authenticated question text when the provider omits its date", async () => {
  const h = await activityFixture();
  try {
    const date = null as unknown as string;
    const question = "The next question";
    vi.mocked(api.questionToday).mockResolvedValueOnce({
      for_date: date,
      blob: questionBlob(question, date, "pid-new"),
    } as never);
    await h.press("Refresh");
    await h.settle();
    expect(textOf(h.root)).toContain(question);
    expect(textOf(h.root)).not.toContain(responseText);
  } finally { await h.cleanup(); }
});

it("restores feedback retry when its rejected save settles after Activity reappears", async () => {
  const h = await activityFixture();
  try {
    await h.press("This resonated"); await h.started;
    await h.setMode("hidden"); await h.setMode("visible");
    expect(textOf(h.root)).toContain(responseText); h.release();
    expect(await h.finishRecord(0)).toBe("rejected");
    expect(await storage.getItem(feedbackKey)).toBeNull();
    expect(textOf(h.root)).toContain("This resonated");
    expect(textOf(h.root)).toContain(failureCopyText);
    await h.press("This resonated"); expect(await h.finishRecord(1)).toBe("resolved");
    expect(await storage.getItem(feedbackKey)).not.toBeNull();
  } finally { await h.cleanup(); }
}, 10000);

it("restores feedback retry when its rejected save settles while Activity is hidden", async () => {
  const h = await activityFixture();
  let releasePhase!: () => void;
  const phase = new Promise<void>(resolve => { releasePhase = resolve; });
  try {
    await h.press("This resonated"); await h.started;
    await h.setMode("hidden"); h.release(); expect(await h.finishRecord(0)).toBe("rejected");
    vi.mocked(api.insights).mockImplementationOnce(async () => {
      await phase;
      return { phase: "insight", active_days: 31, days_remaining: 0 } as never;
    });
    await h.setMode("visible");
    expect(textOf(h.root)).toContain(responseText);
    expect(textOf(h.root)).not.toContain("This resonated");
    expect(textOf(h.root)).not.toContain("Not me");
    releasePhase();
    await h.settle();
    expect(textOf(h.root)).toContain("This resonated");
    expect(await storage.getItem(feedbackKey)).toBeNull();
    await h.press("Not me"); expect(await h.finishRecord(1)).toBe("resolved");
    expect(await storage.getItem(feedbackKey)).not.toBeNull();
  } finally { releasePhase(); await h.cleanup(); }
}, 10000);

it.each(["credential scope", "local key"] as const)("does not publish a hidden feedback failure after its %s retires", async retirement => {
  const { advanceLocalWriteScope, freezeLocalKeyWrites, installLocalDataKey } = await import("../../src/localWriteGuard");
  const h = await activityFixture();
  try {
    await h.press("This resonated");
    await h.started;
    await h.setMode("hidden");
    if (retirement === "credential scope") advanceLocalWriteScope();
    else freezeLocalKeyWrites("user-1");
    h.release();
    expect(await h.finishRecord(0)).toBe("rejected");

    await h.setMode("visible");
    expect(textOf(h.root)).toContain(responseText);
    expect(textOf(h.root)).toContain("This resonated");
    expect(textOf(h.root)).not.toContain(failureCopyText);
    expect(await storage.getItem(feedbackKey)).toBeNull();
  } finally {
    if (retirement === "local key") installLocalDataKey("user-1", vault.get().dataKey);
    await h.cleanup();
  }
}, 10000);

it.each(["credential scope", "local key", "vault key"] as const)("retires revalidated feedback when its %s changes before settlement", async retirement => {
  const { act } = await import("react-test-renderer");
  const { advanceLocalWriteScope, freezeLocalKeyWrites, installLocalDataKey } = await import("../../src/localWriteGuard");
  const h = await activityFixture("writeThenReject");
  try {
    await h.press("This resonated");
    await h.started;
    await h.setMode("hidden");
    await h.setMode("visible");
    expect(textOf(h.root)).toContain(responseText);
    expect(textOf(h.root)).not.toContain(uncertainCopyText);

    await act(async () => {
      if (retirement === "credential scope") advanceLocalWriteScope();
      else if (retirement === "local key") freezeLocalKeyWrites("user-1");
      else vault.unlock({ masterKey: Buffer.alloc(32), authKey: Buffer.alloc(32, 2), dataKey: Buffer.from(dataKey) }, "user-1");
    });
    h.release();
    expect(await h.finishRecord(0)).toBe("rejected");
    expect(textOf(h.root)).not.toContain(uncertainCopyText);
  } finally {
    if (retirement === "local key") installLocalDataKey("user-1", vault.get().dataKey);
    await h.cleanup();
  }
}, 10000);

it("does not restore old feedback or show its failure on a successor question", async () => {
  const h = await activityFixture();
  try {
    await h.press("This resonated"); await h.started; await h.setMode("hidden");
    vi.mocked(api.questionToday).mockResolvedValue({ for_date: FOR_DATE, blob: questionBlob("A newer question?", FOR_DATE, "pid-2") } as never);
    await h.setMode("visible"); expect(textOf(h.root)).toContain("A newer question?");
    await h.press("Not me"); h.release();
    expect(await h.finishRecord(0)).toBe("rejected"); expect(await h.finishRecord(1)).toBe("resolved");
    expect(textOf(h.root)).not.toContain(failureCopyText); expect(textOf(h.root)).not.toContain("Not me");
    const { decrypt } = await import("../../src/crypto/envelope");
    const stored = (await storage.getItem(feedbackKey))!;
    const plain = decrypt(dataKey, Buffer.from(stored, "base64"), buildAad("feedback-local", "user-1"));
    expect(JSON.parse(plain.toString("utf8"))).toMatchObject([{pid: "pid-2", resonated: false}]);
  } finally { await h.cleanup(); }
}, 10000);

it("does not reopen feedback when the in-flight committed save succeeds after reappearance", async () => {
  const h = await activityFixture("write");
  try {
    await h.press("This resonated"); await h.started;
    await h.setMode("hidden"); await h.setMode("visible"); h.release();
    expect(await h.finishRecord(0)).toBe("resolved");
    expect(await storage.getItem(feedbackKey)).not.toBeNull();
    expect(textOf(h.root)).not.toContain("This resonated"); expect(textOf(h.root)).not.toContain(failureCopyText);
  } finally { await h.cleanup(); }
}, 10000);

it("does not publish an old account feedback failure into a successor account", async () => {
  const h = await activityFixture();
  const nextKey = Buffer.alloc(32, 88), nextOwner = "user-2";
  try {
    await h.press("This resonated"); await h.started; await h.setMode("hidden");
    const nextBlob = encrypt(nextKey, Buffer.from(JSON.stringify({ for_date: FOR_DATE, question: "Next account question?", pattern_pid: "pid-b" })), buildAad("question", nextOwner, FOR_DATE)).toString("base64");
    vault.unlock({ masterKey: Buffer.alloc(32), authKey: Buffer.alloc(32, 9), dataKey: Buffer.from(nextKey) }, nextOwner);
    vi.mocked(api.getUserId).mockResolvedValue(nextOwner);
    vi.mocked(api.questionToday).mockResolvedValue({ for_date: FOR_DATE, blob: nextBlob } as never);
    await h.setMode("visible"); expect(textOf(h.root)).toContain("Next account question?");
    await h.press("Not me"); h.release();
    expect(await h.finishRecord(0)).toBe("rejected"); expect(await h.finishRecord(1)).toBe("resolved");
    expect(textOf(h.root)).not.toContain(failureCopyText); expect(textOf(h.root)).not.toContain("Not me");
    const raw = await storage.getItem("@mindpattern/question_feedback.user-2"); expect(raw).not.toBeNull();
    const { decrypt } = await import("../../src/crypto/envelope");
    const decoded = decrypt(nextKey, Buffer.from(raw!, "base64"), buildAad("feedback-local", nextOwner));
    expect(JSON.parse(decoded.toString("utf8"))).toMatchObject([{pid: "pid-b", resonated: false}]);
    expect(await storage.getItem(feedbackKey)).toBeNull();
  } finally { await h.cleanup(); nextKey.fill(0); }
}, 10000);

it("keeps the normal visible feedback failure and retry behavior", async () => {
  const h = await activityFixture();
  try {
    await h.press("This resonated"); await h.started; h.reject(new Error("storage unavailable"));
    expect(await h.finishRecord(0)).toBe("rejected");
    expect(textOf(h.root)).toContain(failureCopyText); expect(textOf(h.root)).toContain("This resonated");
    await h.press("Not me"); expect(await h.finishRecord(1)).toBe("resolved");
    expect(await storage.getItem(feedbackKey)).not.toBeNull();
  } finally { await h.cleanup(); }
}, 10000);

it("drops a hidden deferred failure before a successor account becomes visible", async () => {
  const h = await activityFixture();
  const nextKey = Buffer.alloc(32, 89), nextOwner = "user-2";
  try {
    await h.press("This resonated"); await h.started; await h.setMode("hidden"); h.release();
    expect(await h.finishRecord(0)).toBe("rejected");
    const blob = encrypt(nextKey, Buffer.from(JSON.stringify({ for_date: FOR_DATE, question: "Next account question?", pattern_pid: "pid-b" })), buildAad("question", nextOwner, FOR_DATE)).toString("base64");
    vault.unlock({ masterKey: Buffer.alloc(32), authKey: Buffer.alloc(32, 9), dataKey: Buffer.from(nextKey) }, nextOwner);
    vi.mocked(api.getUserId).mockResolvedValue(nextOwner);
    vi.mocked(api.questionToday).mockResolvedValue({ for_date: FOR_DATE, blob } as never);
    await h.setMode("visible");
    expect(textOf(h.root)).toContain("Next account question?"); expect(textOf(h.root)).not.toContain(failureCopyText);
    await h.press("Not me"); expect(await h.finishRecord(1)).toBe("resolved");
    expect(await storage.getItem("@mindpattern/question_feedback.user-2")).not.toBeNull();
    expect(await storage.getItem(feedbackKey)).toBeNull();
  } finally { await h.cleanup(); nextKey.fill(0); }
}, 10000);

it.each(["writeThenReject", "rejectDispatchedWrite"] as const)("does not reopen an ambiguous dispatched feedback write: %s", async (kind) => {
  const h = await activityFixture(kind);
  try {
    await h.press("This resonated"); await h.started;
    await h.setMode("hidden"); await h.setMode("visible"); h.release();
    expect(await h.finishRecord(0)).toBe("rejected");
    expect(textOf(h.root)).not.toContain("This resonated");
    expect(textOf(h.root)).not.toContain(failureCopyText);
    expect(textOf(h.root)).toContain(uncertainCopyText);
    const raw = await storage.getItem(feedbackKey);
    if (kind === "writeThenReject") {
      expect(raw).not.toBeNull();
      const { decrypt } = await import("../../src/crypto/envelope");
      const plain = decrypt(dataKey, Buffer.from(raw!, "base64"), buildAad("feedback-local", "user-1"));
      const events = JSON.parse(plain.toString("utf8"));
      expect(events).toMatchObject([{pid: "pid-1", resonated: true}]); expect(events).toHaveLength(1);
    } else expect(raw).toBeNull();
  } finally { await h.cleanup(); }
}, 10000);

it("drops a deferred failure after the same account installs a replacement key generation", async () => {
  const h = await activityFixture();
  try {
    await h.press("This resonated"); await h.started; await h.setMode("hidden"); h.release();
    expect(await h.finishRecord(0)).toBe("rejected");
    vault.unlock({ masterKey: Buffer.alloc(32), authKey: Buffer.alloc(32, 2), dataKey: Buffer.from(dataKey) }, "user-1");
    await h.setMode("visible");
    expect(textOf(h.root)).toContain(responseText);
    expect(textOf(h.root)).not.toContain(failureCopyText);
    expect(textOf(h.root)).toContain("This resonated");
    expect(await storage.getItem(feedbackKey)).toBeNull();
  } finally { await h.cleanup(); }
}, 10000);

it("marks write dispatch only immediately before the native storage call", async () => {
  const { beginFeedbackTap } = await import("../../src/questionFeedback");
  const read = vi.spyOn(storage, "getItem").mockRejectedValueOnce(new Error("read failed"));
  try {
    const noWrite = beginFeedbackTap(vault.get().dataKey, "user-1", "pid-1", true, () => true);
    await expect(noWrite.result).rejects.toThrow("read failed");
    expect(noWrite.status.dispatched).toBe(false);
    let dispatchedWrite!: ReturnType<typeof beginFeedbackTap>;
    const write = vi.spyOn(storage, "setItem").mockImplementationOnce(async () => {
      expect(dispatchedWrite.status.dispatched).toBe(true);
      throw new Error("write acknowledgment failed");
    });
    try {
      dispatchedWrite = beginFeedbackTap(vault.get().dataKey, "user-1", "pid-1", true, () => true);
      await expect(dispatchedWrite.result).rejects.toThrow("write acknowledgment failed");
      expect(dispatchedWrite.status.dispatched).toBe(true);
    } finally { write.mockRestore(); }
  } finally { read.mockRestore(); }
});

it("reopens the original account's answer after its hidden attempt settled without a write", async () => {
  const { act } = await import("react-test-renderer");
  const h = await activityFixture();
  try {
    await h.press("This resonated");
    await h.started;
    await h.setMode("hidden");

    vi.mocked(api.getUserId).mockResolvedValue("user-2");
    await act(async () => vault.unlock({ masterKey: Buffer.alloc(32), authKey: Buffer.alloc(32, 3), dataKey: Buffer.alloc(32, 9) }, "user-2"));
    h.release();
    expect(await h.finishRecord(0)).toBe("rejected");
    expect(await storage.getItem(feedbackKey)).toBeNull();

    vi.mocked(api.getUserId).mockResolvedValue("user-1");
    await act(async () => vault.unlock({ masterKey: Buffer.alloc(32), authKey: Buffer.alloc(32, 1), dataKey: Buffer.from(dataKey) }, "user-1"));
    await h.setMode("visible");
    expect(textOf(h.root)).toContain(responseText);
    expect(textOf(h.root)).toContain("This resonated");
    expect(textOf(h.root)).not.toContain(uncertainCopyText);

    await h.press("This resonated");
    expect(await h.finishRecord(1)).toBe("resolved");
    expect(await storage.getItem(feedbackKey)).not.toBeNull();
  } finally { await h.cleanup(); }
});

it("changes the opaque vault generation on key replacement and lock, but not auth-key adoption", () => {
  const first = vault.dataKeyGeneration();
  vault.adoptAuthKey(Buffer.alloc(32, 14)); expect(vault.dataKeyGeneration()).toBe(first);
  vault.unlock({ masterKey: Buffer.alloc(32), authKey: Buffer.alloc(32, 2), dataKey: Buffer.from(dataKey) }, "user-1");
  const replacement = vault.dataKeyGeneration(); expect(replacement).not.toBe(first);
  vault.lock(); expect(vault.dataKeyGeneration()).not.toBe(replacement);
});

it("keeps the visible answer latched with honest uncertainty after write-then-reject", async () => {
  const h = await activityFixture("writeThenReject");
  try {
    await h.press("This resonated"); await h.started; h.release();
    expect(await h.finishRecord(0)).toBe("rejected");
    expect(textOf(h.root)).toContain(uncertainCopyText); expect(textOf(h.root)).not.toContain("This resonated");
    const raw = (await storage.getItem(feedbackKey))!;
    const { decrypt } = await import("../../src/crypto/envelope");
    const plain = decrypt(dataKey, Buffer.from(raw, "base64"), buildAad("feedback-local", "user-1"));
    expect(JSON.parse(plain.toString("utf8"))).toHaveLength(1);
  } finally { await h.cleanup(); }
}, 10000);

it("shows the uncertain result in Spanish without reopening retry", async () => {
  const { __setLocaleForTests, t } = await import("../../src/strings"); __setLocaleForTests("es");
  const h = await activityFixture("writeThenReject");
  try {
    await h.press(t("question.resonated")); await h.started; h.release();
    expect(await h.finishRecord(0)).toBe("rejected");
    expect(textOf(h.root)).toContain("Es posible que se haya guardado su respuesta. Para evitar duplicados, no puede volver a enviarla ahora.");
    expect(textOf(h.root)).not.toContain(t("question.resonated"));
  } finally { await h.cleanup(); __setLocaleForTests("en"); }
}, 10000);

it("does not carry a hidden old-account latch into an identical successor question", async () => {
  const h = await activityFixture();
  const nextOwner = "user-2", nextKey = Buffer.alloc(32, 90);
  try {
    await h.press("This resonated"); await h.started; await h.setMode("hidden");
    const blob = encrypt(nextKey, Buffer.from(JSON.stringify({ for_date: FOR_DATE, question: responseText, pattern_pid: "pid-1" })), buildAad("question", nextOwner, FOR_DATE)).toString("base64");
    vault.unlock({ masterKey: Buffer.alloc(32), authKey: Buffer.alloc(32, 9), dataKey: Buffer.from(nextKey) }, nextOwner);
    vi.mocked(api.getUserId).mockResolvedValue(nextOwner); vi.mocked(api.questionToday).mockResolvedValue({ for_date: FOR_DATE, blob } as never);
    await h.setMode("visible"); expect(textOf(h.root)).toContain(responseText); expect(textOf(h.root)).toContain("This resonated");
    await h.press("Not me"); h.release(); expect(await h.finishRecord(0)).toBe("rejected"); expect(await h.finishRecord(1)).toBe("resolved");
    expect(textOf(h.root)).not.toContain(failureCopyText); expect(textOf(h.root)).not.toContain(uncertainCopyText);
    expect(await storage.getItem(feedbackKey)).toBeNull(); expect(await storage.getItem("@mindpattern/question_feedback.user-2")).not.toBeNull();
  } finally { await h.cleanup(); nextKey.fill(0); }
}, 10000);

it("keeps a dispatched same-account tap latched across a hidden vault replacement", async () => {
  const h = await activityFixture("writeThenReject");
  try {
    await h.press("This resonated"); await h.started; await h.setMode("hidden");
    vault.unlock({ masterKey: Buffer.alloc(32), authKey: Buffer.alloc(32, 2), dataKey: Buffer.from(dataKey) }, "user-1");
    await h.setMode("visible"); expect(textOf(h.root)).toContain(responseText); expect(textOf(h.root)).not.toContain("This resonated");
    h.release(); expect(await h.finishRecord(0)).toBe("rejected");
    expect(textOf(h.root)).not.toContain("This resonated"); expect(textOf(h.root)).toContain(uncertainCopyText);
    const raw = (await storage.getItem(feedbackKey))!; const { decrypt } = await import("../../src/crypto/envelope");
    const plain = decrypt(dataKey, Buffer.from(raw, "base64"), buildAad("feedback-local", "user-1"));
    expect(JSON.parse(plain.toString("utf8"))).toHaveLength(1);
  } finally { await h.cleanup(); }
}, 10000);

it("releases a same-account replacement latch only after the old pre-write attempt fails", async () => {
  const h = await activityFixture();
  try {
    await h.press("This resonated"); await h.started; await h.setMode("hidden");
    vault.unlock({ masterKey: Buffer.alloc(32), authKey: Buffer.alloc(32, 2), dataKey: Buffer.from(dataKey) }, "user-1");
    await h.setMode("visible"); expect(textOf(h.root)).not.toContain("This resonated");
    h.release(); expect(await h.finishRecord(0)).toBe("rejected");
    expect(textOf(h.root)).toContain("This resonated"); expect(textOf(h.root)).not.toContain(failureCopyText);
    expect(await storage.getItem(feedbackKey)).toBeNull();
  } finally { await h.cleanup(); }
}, 10000);

it("shows uncertain feedback after a dispatched rejection settles while hidden", async () => {
  const h = await activityFixture("writeThenReject");
  try {
    await h.press("This resonated"); await h.started; await h.setMode("hidden"); h.release();
    expect(await h.finishRecord(0)).toBe("rejected");
    await h.setMode("visible");
    expect(textOf(h.root)).toContain(uncertainCopyText); expect(textOf(h.root)).not.toContain("This resonated");
  } finally { await h.cleanup(); }
}, 10000);

it("does not transfer a hidden uncertain notice to a new account", async () => {
  const h = await activityFixture("writeThenReject");
  const nextOwner = "user-2", nextKey = Buffer.alloc(32, 91);
  try {
    await h.press("This resonated"); await h.started; await h.setMode("hidden"); h.release();
    expect(await h.finishRecord(0)).toBe("rejected");
    const blob = encrypt(nextKey, Buffer.from(JSON.stringify({ for_date: FOR_DATE, question: responseText, pattern_pid: "pid-1" })), buildAad("question", nextOwner, FOR_DATE)).toString("base64");
    vault.unlock({ masterKey: Buffer.alloc(32), authKey: Buffer.alloc(32, 9), dataKey: Buffer.from(nextKey) }, nextOwner);
    vi.mocked(api.getUserId).mockResolvedValue(nextOwner); vi.mocked(api.questionToday).mockResolvedValue({ for_date: FOR_DATE, blob } as never);
    await h.setMode("visible");
    expect(textOf(h.root)).toContain("This resonated"); expect(textOf(h.root)).not.toContain(uncertainCopyText);
  } finally { await h.cleanup(); nextKey.fill(0); }
}, 10000);

it("keeps an ambiguous answer latched after an actual same-account encrypted queue rekey", async () => {
  const { __resetLocalKeyLifecycleForTests, assertLocalWritesAllowed } = await import("../../src/localWriteGuard");
  const { prepareLocalRekey, markLocalRekeyPhase, resumeLocalRekey } = await import("../../src/localRekey");
  const { setSecureStoreBackend } = await import("../../src/secureStore");
  const { runTestControl } = await import("../helpers/testControl");
  runTestControl(__resetLocalKeyLifecycleForTests); runTestControl(setSecureStoreBackend, null);
  const h = await activityFixture("writeThenReject");
  const nextKey = Buffer.alloc(32, 92);
  try {
    await h.press("This resonated"); await h.started; await h.setMode("hidden");
    const before = (await storage.getItem(feedbackKey))!;
    let prepared = false;
    const preparing = prepareLocalRekey("user-1", dataKey, nextKey).then(() => { prepared = true; });
    void preparing.catch(() => {});
    await vi.waitFor(() => expect(() => assertLocalWritesAllowed("user-1")).toThrow());
    expect(prepared).toBe(false); h.release();
    expect(await h.finishRecord(0)).toBe("rejected"); await preparing;
    await markLocalRekeyPhase("user-1", "credential");
    await resumeLocalRekey("user-1", nextKey);
    const after = (await storage.getItem(feedbackKey))!; expect(after).not.toBe(before);
    const { decrypt } = await import("../../src/crypto/envelope");
    const plain = decrypt(nextKey, Buffer.from(after, "base64"), buildAad("feedback-local", "user-1"));
    expect(JSON.parse(plain.toString("utf8"))).toMatchObject([{pid: "pid-1", resonated: true}]);
    expect(JSON.parse(plain.toString("utf8"))).toHaveLength(1);
    const blob = encrypt(nextKey, Buffer.from(JSON.stringify({ for_date: FOR_DATE, question: responseText, pattern_pid: "pid-1" })), buildAad("question", "user-1", FOR_DATE)).toString("base64");
    vault.unlock({ masterKey: Buffer.alloc(32), authKey: Buffer.alloc(32, 2), dataKey: Buffer.from(nextKey) }, "user-1");
    vi.mocked(api.questionToday).mockResolvedValue({ for_date: FOR_DATE, blob } as never);
    await h.setMode("visible"); expect(textOf(h.root)).toContain(responseText);
    expect(textOf(h.root)).not.toContain("This resonated"); expect(textOf(h.root)).toContain(uncertainCopyText);
  } finally { await h.cleanup(); nextKey.fill(0); runTestControl(__resetLocalKeyLifecycleForTests); runTestControl(setSecureStoreBackend, null); }
}, 20000);

it("keeps an uncertain answer latched when recompute returns the same question", async () => {
  const { ApiError } = await import("../../src/api/client");
  const { decrypt } = await import("../../src/crypto/envelope");
  const h = await activityFixture("writeThenReject");
  try {
    await h.press("This resonated"); await h.started; h.release(); expect(await h.finishRecord(0)).toBe("rejected");
    await storage.setItem("@mindpattern/keyship_consent_user-1", "1");
    vi.mocked(api.questionToday).mockRejectedValueOnce(new ApiError(404, "no stored question"));
    await h.press("Refresh"); await h.settle(); expect(api.recompute).toHaveBeenCalledTimes(1);
    const sent = vi.mocked(api.recompute).mock.calls[0]![1]; expect(typeof sent).toBe("string");
    const plain = decrypt(dataKey, Buffer.from(sent as string, "base64"), buildAad("feedback", "user-1", new Date().toISOString().slice(0, 10)));
    expect(JSON.parse(plain.toString("utf8")).feedback).toMatchObject([{pid: "pid-1", resonated: true}]);
    expect(textOf(h.root)).toContain(responseText); expect(textOf(h.root)).toContain(uncertainCopyText);
    expect(textOf(h.root)).not.toContain("This resonated");
  } finally { await h.cleanup(); }
}, 10000);

it("allows a new answer when recompute returns a different question after uncertainty", async () => {
  const { ApiError } = await import("../../src/api/client"); const h = await activityFixture("writeThenReject");
  try {
    await h.press("This resonated"); await h.started; h.release(); expect(await h.finishRecord(0)).toBe("rejected");
    await storage.setItem("@mindpattern/keyship_consent_user-1", "1");
    vi.mocked(api.questionToday).mockRejectedValueOnce(new ApiError(404, "no stored question")).mockResolvedValueOnce({ for_date: FOR_DATE, blob: questionBlob("A different question?", FOR_DATE, "pid-2") } as never);
    await h.press("Refresh"); await h.settle();
    expect(textOf(h.root)).toContain("A different question?"); expect(textOf(h.root)).toContain("This resonated");
    expect(textOf(h.root)).not.toContain(uncertainCopyText);
  } finally { await h.cleanup(); }
}, 10000);

it("preserves the ordinary fresh-question reset after an acknowledged feedback save", async () => {
  const { ApiError } = await import("../../src/api/client"); const h = await activityFixture("write");
  try {
    await h.press("This resonated"); await h.started; h.release(); expect(await h.finishRecord(0)).toBe("resolved");
    await storage.setItem("@mindpattern/keyship_consent_user-1", "1");
    vi.mocked(api.questionToday).mockRejectedValueOnce(new ApiError(404, "no stored question"));
    await h.press("Refresh"); await h.settle();
    expect(textOf(h.root)).toContain(responseText); expect(textOf(h.root)).toContain("This resonated");
    expect(textOf(h.root)).not.toContain(uncertainCopyText);
  } finally { await h.cleanup(); }
}, 10000);

it("opens a fresh question after an acknowledged answer finishes in a replaced view", async () => {
  const { ApiError } = await import("../../src/api/client");
  const h = await activityFixture("write");
  try {
    await h.press("This resonated");
    await h.started;
    await h.setMode("hidden");
    await h.setMode("visible");
    h.release();
    expect(await h.finishRecord(0)).toBe("resolved");
    expect(textOf(h.root)).not.toContain("This resonated");

    await storage.setItem("@mindpattern/keyship_consent_user-1", "1");
    vi.mocked(api.questionToday).mockRejectedValueOnce(new ApiError(404, "no stored question"));
    await h.press("Refresh");
    await h.settle();
    expect(api.recompute).toHaveBeenCalledOnce();
    expect(textOf(h.root)).toContain(responseText);
    expect(textOf(h.root)).toContain("This resonated");
    expect(textOf(h.root)).not.toContain(uncertainCopyText);
  } finally { await h.cleanup(); }
});

it("does not count a pending account lookup as dispatched feedback on a fresh question", async () => {
  const { ApiError } = await import("../../src/api/client");
  const h = await activityFixture();
  let release!: (owner: string) => void;
  const accountLookup = new Promise<string>(resolve => { release = resolve; });
  vi.mocked(api.getUserId).mockReturnValueOnce(accountLookup);
  try {
    await h.press("This resonated");
    expect(h.records).toHaveLength(0);
    expect(textOf(h.root)).not.toContain("This resonated");
    h.release();
    await storage.setItem("@mindpattern/keyship_consent_user-1", "1");
    vi.mocked(api.questionToday).mockRejectedValueOnce(new ApiError(404, "no stored question"));
    await h.press("Refresh");
    await h.settle();
    expect(api.recompute).toHaveBeenCalledOnce();
    expect(textOf(h.root)).toContain(responseText);
    expect(textOf(h.root)).toContain("This resonated");
  } finally {
    release("user-1");
    await h.cleanup();
  }
});

it("restores feedback when a hidden account lookup failed before any native write and the vault was replaced", async () => {
  const h = await activityFixture();
  let finishLookup!: (owner: string | null) => void;
  const lookup = new Promise<string | null>(resolve => { finishLookup = resolve; });
  vi.mocked(api.getUserId).mockReturnValueOnce(lookup);
  try {
    await h.press("This resonated");
    await h.setMode("hidden");
    finishLookup(null);
    await h.settle();
    expect(h.records).toHaveLength(0);
    h.release();
    expect(await storage.getItem(feedbackKey)).toBeNull();

    vault.unlock({ masterKey: Buffer.alloc(32), authKey: Buffer.alloc(32), dataKey: Buffer.from(dataKey) }, "user-1");
    const renderFailure = await h.setMode("visible").then(() => undefined, (error: unknown) => error);
    expect(renderFailure).toBeUndefined();
    expect(textOf(h.root)).toContain(responseText);
    expect(textOf(h.root)).toContain("This resonated");
    expect(textOf(h.root)).not.toContain(uncertainCopyText);

    await h.press("Not me");
    expect(await h.finishRecord(0)).toBe("resolved");
    expect(await storage.getItem(feedbackKey)).not.toBeNull();
  } finally {
    finishLookup(null);
    await h.cleanup();
  }
}, 10000);

it("clears the previous question when the insights response has no body and reloads when its phase returns", async () => {
  const h = await activityFixture();
  try {
    // A native HTTP 204 is exposed to the screen as null by the request client.
    vi.mocked(api.insights).mockResolvedValueOnce(null);
    await h.press("Refresh");
    await h.settle();
    expect(textOf(h.root)).toContain("unknown insights phase");
    expect(textOf(h.root)).not.toContain(responseText);
    expect(api.openProcessingSession).not.toHaveBeenCalled();

    await h.press("Show today's question");
    await h.settle();
    expect(textOf(h.root)).toContain(responseText);
    expect(textOf(h.root)).not.toContain("unknown insights phase");
  } finally {
    await h.cleanup();
  }
}, 10000);

it("keeps the reloaded question when a request from a hidden visit subsequently fails", async () => {
  const { ApiError } = await import("../../src/api/client");
  const h = await activityFixture();
  let rejectPrevious!: (err: Error) => void;
  const previous = new Promise<never>((_resolve, reject) => { rejectPrevious = reject; });
  vi.mocked(api.questionToday).mockReturnValueOnce(previous);
  try {
    await h.press("Refresh");
    await h.settle();
    expect(api.questionToday).toHaveBeenCalledTimes(2);
    await h.setMode("hidden");

    const successor = "Which moment stayed with you after you returned?";
    vi.mocked(api.questionToday).mockResolvedValue({ for_date: FOR_DATE, blob: questionBlob(successor, FOR_DATE, "successor") });
    await h.setMode("visible");
    expect(textOf(h.root)).toContain(successor);

    rejectPrevious(new ApiError(503, "old question lookup failed"));
    await h.settle();
    expect(textOf(h.root)).toContain(successor);
    expect(textOf(h.root)).not.toContain("The server hit a problem");
  } finally {
    rejectPrevious(new ApiError(503, "old question lookup failed"));
    await h.cleanup();
  }
}, 10000);

it("shows the uncertain save notice after returning to an undated question", async () => {
  const h = await activityFixture("writeThenReject");
  try {
    vi.mocked(api.questionToday).mockResolvedValue({ for_date: "", blob: questionBlob(responseText, "", "pid-1") });
    await h.press("Refresh");
    await h.settle();
    await h.press("This resonated");
    await h.started;
    await h.setMode("hidden");
    h.release();
    expect(await h.finishRecord(0)).toBe("rejected");

    await h.setMode("visible");
    expect(textOf(h.root)).toContain(responseText);
    expect(textOf(h.root)).toContain(uncertainCopyText);
    expect(textOf(h.root)).not.toContain("This resonated");
  } finally {
    await h.cleanup();
  }
}, 10000);

it("keeps an in-flight dispatched answer latched through same-question recompute", async () => {
  const { ApiError } = await import("../../src/api/client"); const h = await activityFixture("write");
  try {
    await h.press("This resonated"); await h.started;
    await storage.setItem("@mindpattern/keyship_consent_user-1", "1");
    vi.mocked(api.questionToday).mockRejectedValueOnce(new ApiError(404, "no stored question"));
    await h.press("Refresh"); await h.settle(); expect(api.recompute).toHaveBeenCalledTimes(1);
    expect(textOf(h.root)).toContain(responseText); expect(textOf(h.root)).not.toContain("This resonated");
    h.release(); expect(await h.finishRecord(0)).toBe("resolved");
    expect(textOf(h.root)).not.toContain("This resonated");
  } finally { await h.cleanup(); }
}, 10000);

it("does not transfer an uncertain old answer to a different reloaded question", async () => {
  const h = await activityFixture("writeThenReject");
  try {
    await h.press("This resonated"); await h.started; await h.setMode("hidden");
    vault.unlock({ masterKey: Buffer.alloc(32), authKey: Buffer.alloc(32, 2), dataKey: Buffer.from(dataKey) }, "user-1");
    vi.mocked(api.questionToday).mockResolvedValue({ for_date: FOR_DATE, blob: questionBlob("A different question?", FOR_DATE, "pid-2") } as never);
    await h.setMode("visible"); h.release(); expect(await h.finishRecord(0)).toBe("rejected");
    expect(textOf(h.root)).toContain("A different question?"); expect(textOf(h.root)).toContain("This resonated");
    expect(textOf(h.root)).not.toContain(uncertainCopyText);
  } finally { await h.cleanup(); }
}, 10000);

it("allows a new answer for the same text and pid on a different server date", async () => {
  const { ApiError } = await import("../../src/api/client"); const h = await activityFixture("writeThenReject");
  try {
    await h.press("This resonated"); await h.started; h.release(); expect(await h.finishRecord(0)).toBe("rejected");
    await storage.setItem("@mindpattern/keyship_consent_user-1", "1");
    const nextDate = "2026-09-04";
    vi.mocked(api.questionToday).mockRejectedValueOnce(new ApiError(404, "no stored question")).mockResolvedValueOnce({ for_date: nextDate, blob: questionBlob(responseText, nextDate, "pid-1") } as never);
    await h.press("Refresh"); await h.settle();
    expect(textOf(h.root)).toContain(responseText); expect(textOf(h.root)).toContain("This resonated");
    expect(textOf(h.root)).not.toContain(uncertainCopyText);
  } finally { await h.cleanup(); }
}, 10000);

it("does not reopen an uncertain same-content answer when the returned date is empty", async () => {
  const { ApiError } = await import("../../src/api/client"); const h = await activityFixture("writeThenReject");
  try {
    await h.press("This resonated"); await h.started; h.release(); expect(await h.finishRecord(0)).toBe("rejected");
    await storage.setItem("@mindpattern/keyship_consent_user-1", "1");
    vi.mocked(api.questionToday).mockRejectedValueOnce(new ApiError(404, "no stored question")).mockResolvedValueOnce({ for_date: "", blob: questionBlob(responseText, "", "pid-1") } as never);
    await h.press("Refresh"); await h.settle();
    expect(textOf(h.root)).toContain(responseText); expect(textOf(h.root)).not.toContain("This resonated");
  } finally { await h.cleanup(); }
}, 10000);


it("reloads after Activity reappears while an older phase request is pending", async () => {
  const { Activity } = await import("react");
  const { default: RTR, act } = await import("react-test-renderer");
  let release!: (value: any) => void;
  const held = new Promise<any>(resolve => { release = resolve; });
  const requests: Promise<any>[] = [];
  vi.mocked(api.insights).mockImplementation(() => {
    const promise = requests.length === 0 ? held : Promise.resolve({ phase: "insight", active_days: 31, days_remaining: 0 });
    requests.push(promise);
    return promise as never;
  });
  vi.mocked(api.questionToday).mockResolvedValue({ for_date: FOR_DATE, blob: questionBlob("Current question?", FOR_DATE, "current-pid") } as never);
  const view = (mode: "visible" | "hidden") => <Activity mode={mode}><QuestionScreen navigation={{ navigate: vi.fn() }} /></Activity>;
  const settle = async () => { for (let n = 0; n < 4; n++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); }); };
  let root!: ReturnType<typeof RTR.create>;
  await act(async () => { root = RTR.create(view("visible")); });
  try {
    expect(requests).toHaveLength(1);
    await act(async () => { root.update(view("hidden")); });
    await act(async () => { root.update(view("visible")); });
    await settle();
    expect(requests).toHaveLength(2);
    expect(textOf(root)).toContain("Current question?");
    await act(async () => { release({ phase: "baseline", active_days: 1, days_remaining: 29 }); await Promise.allSettled(requests); });
    await settle();
    expect(textOf(root)).toContain("Current question?");
  } finally {
    release({ phase: "baseline", active_days: 1, days_remaining: 29 });
    await act(async () => { await Promise.allSettled(requests); });
    await settle();
    await act(async () => { root.unmount(); });
  }
}, 10000);


it("a stored next-day question with unchanged text permits one new feedback answer without recomputation", async () => {
  const h = await activityFixture("writeThenReject");
  try {
    await h.press("This resonated"); await h.started; h.release();
    expect(await h.finishRecord(0)).toBe("rejected");
    expect(textOf(h.root)).toContain(uncertainCopyText);
    expect(textOf(h.root)).not.toContain("This resonated");

    const nextDate = "2026-09-04";
    vi.mocked(api.questionToday).mockResolvedValue({
      for_date: nextDate, blob: questionBlob(responseText, nextDate, "pid-1"),
    } as never);
    await h.press("Refresh"); await h.settle();
    expect(api.recompute).not.toHaveBeenCalled();
    expect(api.openProcessingSession).not.toHaveBeenCalled();
    expect(textOf(h.root)).toContain(responseText);
    expect(textOf(h.root)).toContain("This resonated");
    expect(textOf(h.root)).not.toContain(uncertainCopyText);

    await h.press("Not me");
    expect(await h.finishRecord(1)).toBe("resolved");
    const { decrypt } = await import("../../src/crypto/envelope");
    const raw = (await storage.getItem(feedbackKey))!;
    const plain = decrypt(dataKey, Buffer.from(raw, "base64"), buildAad("feedback-local", "user-1"));
    const events = JSON.parse(plain.toString("utf8"));
    expect(events).toHaveLength(2);
    expect(events).toMatchObject([{ pid: "pid-1", resonated: true }, { pid: "pid-1", resonated: false }]);
    expect(textOf(h.root)).not.toContain("This resonated");
  } finally { await h.cleanup(); }
}, 10000);


it("an uncertain undated question stays latched when a later stored response supplies a date", async () => {
  const h = await activityFixture("writeThenReject");
  try {
    // An undated stored question does not prove which day its answer belongs to.
    vi.mocked(api.questionToday).mockResolvedValue({
      for_date: "", blob: questionBlob(responseText, "", "pid-1"),
    } as never);
    await h.press("Refresh"); await h.settle();
    await h.press("This resonated"); await h.started; h.release();
    expect(await h.finishRecord(0)).toBe("rejected");
    expect(textOf(h.root)).toContain(uncertainCopyText);
    expect(textOf(h.root)).not.toContain("This resonated");
    const retained = await storage.getItem(feedbackKey);

    await h.press("Refresh"); await h.settle();
    expect(textOf(h.root)).toContain(responseText);
    expect(textOf(h.root)).not.toContain("This resonated");
    expect(textOf(h.root)).not.toContain(uncertainCopyText);

    const dated = "2026-09-04";
    vi.mocked(api.questionToday).mockResolvedValue({
      for_date: dated, blob: questionBlob(responseText, dated, "pid-1"),
    } as never);
    await h.press("Refresh"); await h.settle();
    expect(api.questionToday).toHaveBeenCalledTimes(4);
    expect(api.recompute).not.toHaveBeenCalled();
    expect(api.openProcessingSession).not.toHaveBeenCalled();
    expect(textOf(h.root)).toContain(responseText);
    expect(textOf(h.root)).not.toContain("This resonated");
    expect(await storage.getItem(feedbackKey)).toBe(retained);
    const { decrypt } = await import("../../src/crypto/envelope");
    const plain = decrypt(dataKey, Buffer.from(retained!, "base64"), buildAad("feedback-local", "user-1"));
    const events = JSON.parse(plain.toString("utf8"));
    expect(events).toHaveLength(1);
    expect(events).toMatchObject([{ pid: "pid-1", resonated: true }]);
  } finally { await h.cleanup(); }
}, 10000);


it("an acknowledged feedback write stays certain after Activity reappears and the stored question refreshes", async () => {
  const h = await activityFixture("write");
  try {
    await h.press("This resonated"); await h.started;
    await h.setMode("hidden"); await h.setMode("visible");
    h.release(); expect(await h.finishRecord(0)).toBe("resolved");
    expect(textOf(h.root)).toContain(responseText);
    expect(textOf(h.root)).not.toContain("This resonated");
    expect(textOf(h.root)).not.toContain(uncertainCopyText);
    const retained = await storage.getItem(feedbackKey);
    expect(retained).not.toBeNull();

    await h.press("Refresh"); await h.settle();
    expect(api.recompute).not.toHaveBeenCalled();
    expect(api.openProcessingSession).not.toHaveBeenCalled();
    expect(textOf(h.root)).toContain(responseText);
    expect(textOf(h.root)).not.toContain("This resonated");
    expect(textOf(h.root)).not.toContain(uncertainCopyText);
    expect(await storage.getItem(feedbackKey)).toBe(retained);
    const { decrypt } = await import("../../src/crypto/envelope");
    const plain = decrypt(dataKey, Buffer.from(retained!, "base64"), buildAad("feedback-local", "user-1"));
    const events = JSON.parse(plain.toString("utf8"));
    expect(events).toHaveLength(1);
    expect(events).toMatchObject([{ pid: "pid-1", resonated: true }]);
  } finally { await h.cleanup(); }
}, 10000);
