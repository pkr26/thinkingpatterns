import { beforeEach, expect, it, vi } from "vitest";
import React from "react";
import { Platform } from "react-native";
import ReactTestRenderer, { act } from "react-test-renderer";
import { __resetAudioMock, fakeRecorderStatus, recorderControls } from "./helpers/expoAudioMock";
import * as files from "./helpers/expoFsMock";
import { discardTakeFile, useVoiceRecorder } from "../src/audio/recorder";

let latest: ReturnType<typeof useVoiceRecorder> | undefined;
function PublicRecorderConsumer() {
  latest = useVoiceRecorder({ permissionDenied: "Microphone denied", failed: "Recording failed" });
  return null;
}
beforeEach(() => {
  vi.restoreAllMocks();
  __resetAudioMock();
  files.__resetFiles();
  latest = undefined;
});

it("stopping the public recorder stops the Expo recorder before returning a take", async () => {
  const uri = `${files.cacheDirectory}public-hook-contract.m4a`;
  const speech = "cHVibGljIHJlY29yZGVyIHNwZWVjaA==";
  let root: ReactTestRenderer.ReactTestRenderer | undefined;
  const publicOperations: Promise<unknown>[] = [];
  const own = <T,>(operation: Promise<T>): Promise<T> => {
    publicOperations.push(operation);
    return operation;
  };
  try {
    await files.writeAsStringAsync(uri, speech);
    fakeRecorderStatus.url = uri;
    fakeRecorderStatus.durationMillis = 2000;
    await act(async () => { root = ReactTestRenderer.create(<PublicRecorderConsumer />); });
    expect(latest, "The exported hook supplies its documented recorder interface").toBeDefined();
    expect(latest?.state).toBe("idle");
    expect(latest?.take).toBeNull();
    if (!latest) return; // The assertion above already failed for a missing public interface.
    await act(async () => { await own(latest!.start()); });
    expect(latest.state, "An admitted public start reaches recording").toBe("recording");
    expect(latest.error).toBeNull();
    await act(async () => { await own(latest!.stop()); });
    // This is the mocked Expo recorder's externally reported status, not a
    // private hook ref or a claim about physical-device behavior.
    expect(fakeRecorderStatus.isRecording, "The native recorder must be stopped when its public stop settles").toBe(false);
    expect(latest.state).toBe("stopped");
    expect(latest.error).toBeNull();
    expect(latest.take).toEqual({ uri, base64: speech, mime: "audio/m4a", durationSeconds: 2 });
    expect(await files.readAsStringAsync(uri)).toBe(speech);
  } finally {
    await Promise.allSettled(publicOperations);
    try {
      if (root) await act(async () => { root!.unmount(); });
      // The hook owns asynchronous disposal; keep this task isolated until
      // its public/native promise jobs have had an ordinary event-loop turn.
      await act(async () => { await new Promise<void>(resolve => setTimeout(resolve, 0)); });
      await act(async () => { await new Promise<void>(resolve => setTimeout(resolve, 0)); });
    } finally {
      await discardTakeFile({ uri, base64: speech, mime: "audio/m4a", durationSeconds: 2 });
    }
  }
}, 12000);

it("discards an incomplete take when native stop rejects despite a reported file", async () => {
  const uri = `${files.cacheDirectory}incomplete-stop.m4a`;
  let root: ReactTestRenderer.ReactTestRenderer | undefined;
  try {
    await act(async () => { root = ReactTestRenderer.create(<PublicRecorderConsumer />); });
    await act(async () => { await latest!.start(); });
    fakeRecorderStatus.url = uri;
    files.__seedFile(uri, "SU5DT01QTEVURQ==");
    recorderControls.stop.mockRejectedValueOnce(new Error("native recorder could not finalize"));

    await act(async () => { await latest!.stop(); });
    expect(latest!.error).toBe("Recording failed");
    expect(latest!.take).toBeNull();
    expect(files.readAsStringAsync).not.toHaveBeenCalled();
    expect(files.__hasFile(uri)).toBe(false);

    const replacement = `${files.cacheDirectory}completed-retry.m4a`;
    recorderControls.prepareToRecordAsync.mockImplementationOnce(async () => {
      fakeRecorderStatus.url = replacement;
      files.__seedFile(replacement, "TkVX");
    });
    await act(async () => { await latest!.start(); await latest!.stop(); });
    expect(latest!.error).toBeNull();
    expect(latest!.take).toMatchObject({ uri: replacement, base64: "TkVX" });
  } finally {
    if (root) await act(async () => { root!.unmount(); });
  }
});

it("cleans a late native URI that disappears during stop", async () => {
  const uri = `${files.cacheDirectory}released-at-stop.m4a`;
  let root: ReactTestRenderer.ReactTestRenderer | undefined;
  try {
    await act(async () => { root = ReactTestRenderer.create(<PublicRecorderConsumer />); });
    await act(async () => { await latest!.start(); });
    fakeRecorderStatus.url = uri;
    files.__seedFile(uri, "VElNQ0FQ");
    recorderControls.stop.mockImplementationOnce(async () => {
      fakeRecorderStatus.url = null;
      fakeRecorderStatus.isRecording = false;
    });
    await act(async () => { await latest!.stop(); });
    expect(latest!.error).toBe("Recording failed");
    expect(latest!.take).toBeNull();
    expect(files.__hasFile(uri)).toBe(false);
  } finally {
    if (root) await act(async () => { root!.unmount(); });
  }
});

it.each([false, true])("honors the Android native finalization receipt (finalized=%s)", async finalized => {
  const uri = `${files.cacheDirectory}android-receipt.m4a`;
  let root: ReactTestRenderer.ReactTestRenderer | undefined;
  const platform = Platform.OS;
  Platform.OS = "android";
  try {
    await act(async () => { root = ReactTestRenderer.create(<PublicRecorderConsumer />); });
    fakeRecorderStatus.url = uri;
    files.__seedFile(uri, "QU5EUk9JRA==");
    await act(async () => { await latest!.start(); });
    const receipt = { canRecord: false, isRecording: false, durationMillis: 2100, ...(finalized ? { url: uri } : {}) };
    recorderControls.stop.mockImplementationOnce(async () => receipt as unknown as void);
    await act(async () => { await latest!.stop(); });
    expect(latest!.error).toBe(finalized ? null : "Recording failed");
    expect(latest!.take?.uri).toBe(finalized ? uri : undefined);
    expect(files.__hasFile(uri)).toBe(finalized);
  } finally {
    if (root) await act(async () => { root!.unmount(); });
    Platform.OS = platform;
  }
});

it.each([
  ["legacy void result", undefined, true],
  ["empty URL", { url: "" }, false],
  ["non-string URL", { url: ["native-recording"] }, false],
  ["malformed result", "recording status", false],
] as const)("handles an Android native stop with %s", async (_description, receipt, accepted) => {
  const uri = `${files.cacheDirectory}android-stop-receipt.m4a`;
  let root: ReactTestRenderer.ReactTestRenderer | undefined;
  const platform = Platform.OS;
  Platform.OS = "android";
  try {
    await act(async () => { root = ReactTestRenderer.create(<PublicRecorderConsumer />); });
    fakeRecorderStatus.url = uri;
    files.__seedFile(uri, "QU5EUk9JRA==");
    await act(async () => { await latest!.start(); });
    recorderControls.stop.mockImplementationOnce(async () => receipt as unknown as void);

    await act(async () => { await latest!.stop(); });

    expect(latest!.take?.uri).toBe(accepted ? uri : undefined);
    expect(latest!.error).toBe(accepted ? null : "Recording failed");
    expect(files.__hasFile(uri)).toBe(accepted);
  } finally {
    if (root) await act(async () => { root!.unmount(); });
    Platform.OS = platform;
  }
});

it("owns both files when native media reset replaces the recorder during a start", async () => {
  const prepared = `${files.cacheDirectory}before-media-reset.m4a`;
  const recording = `${files.cacheDirectory}after-media-reset.m4a`;
  let root: ReactTestRenderer.ReactTestRenderer | undefined;
  try {
    await act(async () => { root = ReactTestRenderer.create(<PublicRecorderConsumer />); });
    recorderControls.prepareToRecordAsync.mockImplementationOnce(async () => {
      fakeRecorderStatus.url = prepared;
      files.__seedFile(prepared, "UFJFUEFSRUQ=");
    });
    recorderControls.record.mockImplementationOnce(() => {
      fakeRecorderStatus.url = recording;
      files.__seedFile(recording, "UkVDT1JESU5H");
    });
    await act(async () => { await latest!.start(); });
    fakeRecorderStatus.url = null;
    await act(async () => { await latest!.stop(); });
    expect(files.__hasFile(prepared)).toBe(false);
    expect(files.__hasFile(recording)).toBe(false);
    expect(latest!.take).toBeNull();
  } finally {
    if (root) await act(async () => { root!.unmount(); });
  }
});

it.each(["reset", "unmount"] as const)("captures a late cache file at %s before the queued disposal runs", async action => {
  const recorded = `${files.cacheDirectory}held-recording.m4a`;
  const replacement = `${files.cacheDirectory}late-native-reset.m4a`;
  let root: ReactTestRenderer.ReactTestRenderer | undefined;
  let releaseRead!: (value: string) => void;
  const read = new Promise<string>(resolve => { releaseRead = resolve; });
  let startedRead!: () => void;
  const admitted = new Promise<void>(resolve => { startedRead = resolve; });
  let stopping: Promise<void> | undefined;
  try {
    await act(async () => { root = ReactTestRenderer.create(<PublicRecorderConsumer />); });
    fakeRecorderStatus.url = recorded;
    files.__seedFile(recorded, "QUJD");
    await act(async () => { await latest!.start(); });
    files.readAsStringAsync.mockImplementationOnce(() => {
      startedRead();
      return read;
    });
    await act(async () => {
      stopping = latest!.stop();
      await admitted;
    });

    fakeRecorderStatus.url = replacement;
    files.__seedFile(replacement, "TkVX");
    await act(async () => {
      if (action === "reset") latest!.reset();
      else { root!.unmount(); root = undefined; }
    });
    fakeRecorderStatus.url = null;
    await act(async () => {
      releaseRead("QUJD");
      await stopping;
    });
    expect(files.__hasFile(recorded)).toBe(false);
    expect(files.__hasFile(replacement)).toBe(false);
  } finally {
    releaseRead("QUJD");
    await stopping;
    if (root) await act(async () => { root!.unmount(); });
  }
});
