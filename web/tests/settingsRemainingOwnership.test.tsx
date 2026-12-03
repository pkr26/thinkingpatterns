import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { api, ApiError, sessionAbortSignal } from "../src/api/client";
import * as cadence from "../src/measureCadence";
import * as reauth from "../src/reauth";
import { t } from "../src/strings";
import { vault } from "../src/vault";
import { SettingsView } from "../src/views/Settings";
import { installSession, resetTestState } from "./helpers/api";
import { buttonByLabel, press, pressSwitch, render, textOf, typeInto, waitForResult } from "./helpers/rtr";

const owner = "provider-review-owner";
const unlock = (keyByte: number) => vault.unlock({
  authKey: new Uint8Array(32).fill(3), dataKey: new Uint8Array(32).fill(keyByte),
}, owner);

beforeEach(() => {
  resetTestState();
  installSession(owner);
  unlock(7);
  vi.spyOn(api, "meta").mockResolvedValue({
    version: "1", api_version: "v1", unlock_days: 30, sharing_available: false,
    sharing_disclosure_version: "v3", audio_available: false, llm_available: true,
    llm_provider_name: "Review provider", llm_data_retention: "No retention",
    llm_policy_fingerprint: "reviewed-policy", llm_disclosure_version: "v3",
  });
  vi.spyOn(api, "getLlmConsent").mockResolvedValue({ enabled: false, active_for_current_policy: false,
    llm_consent_at: null, llm_consent_disclosure: null, llm_consent_policy: null });
  vi.spyOn(api, "getVoiceConsent").mockResolvedValue({ enabled: false, active_for_current_policy: false,
    voice_consent_at: null, voice_consent_disclosure: null, voice_consent_policy: null });
  vi.spyOn(api, "keyEnvelope").mockResolvedValue({ key_scheme: "v1", salt: "", kdf_params: null, wrapped_data_key: null });
  vi.spyOn(api, "accessLogPage").mockResolvedValue({ rows: [], nextCursor: null });
});

afterEach(() => { vi.restoreAllMocks(); resetTestState(); });

it.each(["unchanged", "replaced"] as const)("handles a disputed provider approval when the account's data key is %s", async keyState => {
  let rejectApproval!: (reason: Error) => void;
  const response = new Promise<never>((_, reject) => { rejectApproval = reject; });
  const change = vi.spyOn(api, "setLlmConsent").mockReturnValue(response);
  vi.spyOn(reauth, "freshStepUp").mockResolvedValue({ ok: true, proof: "fresh-review-proof" });
  const root = await render(<SettingsView onLockdown={() => undefined} />);
  await waitForResult(() => textOf(root).includes(t("settings.llmStatusOff")), "the available provider");
  await pressSwitch(root, t("settings.llmStatusOff"));
  await typeInto(root, t("settings.reauthPasswordField"), "review password");
  await press(root, t("settings.reauthConfirm"));
  expect(change).toHaveBeenCalledWith(true, "fresh-review-proof", {
    reviewed_policy_fingerprint: "reviewed-policy", reviewed_disclosure_version: "v3",
  });

  const session = sessionAbortSignal();
  const readsBeforeConflict = vi.mocked(api.meta).mock.calls.length;
  if (keyState === "replaced") await act(async () => { unlock(9); });
  expect(sessionAbortSignal()).toBe(session);
  await act(async () => { rejectApproval(new ApiError(409, "Provider terms changed", "consent_review_required")); });

  expect(buttonByLabel(root, t("settings.reauthConfirm"))).toBe(false);
  const noticeVisible = textOf(root).includes(t("settings.consentReviewRequired"));
  expect(noticeVisible).toBe(keyState === "unchanged");
  expect(vi.mocked(api.meta).mock.calls.length - readsBeforeConflict).toBe(keyState === "unchanged" ? 1 : 0);
});

it("keeps provider availability unknown when metadata fails and offers withdrawal for an existing voice grant", async () => {
  vi.mocked(api.meta).mockRejectedValue(new ApiError(503, "Offline"));
  const root = await render(<SettingsView onLockdown={() => undefined} />);
  await waitForResult(() => buttonByLabel(root, t("settings.llmRetry")), "the provider retry action");
  expect(textOf(root)).not.toContain(t("settings.voiceNotOffered"));
  expect(buttonByLabel(root, t("settings.voiceDisable"))).toBe(false);

  vi.mocked(api.getVoiceConsent).mockResolvedValue({ enabled: true, active_for_current_policy: false,
    voice_consent_at: null, voice_consent_disclosure: null, voice_consent_policy: null });
  await press(root, t("settings.llmRetry"));
  await waitForResult(() => buttonByLabel(root, t("settings.voiceDisable")), "withdrawal of the existing grant");
  expect(textOf(root)).not.toContain(t("settings.voiceNotOffered"));
});

it.each(["voice", "llm"] as const)("offers withdrawal after an accepted %s approval even when a retry lost the prior consent details", async kind => {
  vi.mocked(api.meta).mockResolvedValueOnce({
    version: "1", api_version: "v1", unlock_days: 30, sharing_available: false, sharing_disclosure_version: "v3",
    llm_available: true, llm_provider_name: "Review provider", llm_data_retention: "Transient",
    llm_policy_fingerprint: "llm-review", llm_disclosure_version: "v3",
    audio_available: true, stt_provider_name: "Transcription", stt_data_retention: "Transient",
    stt_policy_fingerprint: "voice-review", stt_disclosure_version: "v2",
  }).mockRejectedValue(new ApiError(503, "Provider details unavailable"));
  vi.spyOn(cadence, "readMeasureCadence").mockRejectedValueOnce(new Error("Preference storage unavailable"));
  vi.spyOn(reauth, "freshStepUp").mockResolvedValue({ ok: true, proof: "fresh-review-proof" });
  const voice = vi.spyOn(api, "setVoiceConsent").mockImplementation(async (...args) => ({ enabled: args[0],
    active_for_current_policy: args[0], voice_consent_at: null, voice_consent_disclosure: null, voice_consent_policy: null }));
  const llm = vi.spyOn(api, "setLlmConsent").mockImplementation(async (...args) => ({ enabled: args[0],
    active_for_current_policy: args[0], llm_consent_at: null, llm_consent_disclosure: null, llm_consent_policy: null }));
  const root = await render(<SettingsView onLockdown={() => undefined} />);
  const label = t(kind === "voice" ? "settings.voiceStatusOff" : "settings.llmStatusOff");
  await waitForResult(() => textOf(root).includes(label) && buttonByLabel(root, t("settings.cadenceRetry")), "available consent and reminder retry");
  await pressSwitch(root, label);
  vi.mocked(api.getLlmConsent).mockRejectedValue(new ApiError(503, "Consent temporarily unavailable"));
  vi.mocked(api.getVoiceConsent).mockRejectedValue(new ApiError(503, "Consent temporarily unavailable"));
  await press(root, t("settings.cadenceRetry"));
  await waitForResult(() => buttonByLabel(root, t("settings.llmRetry")), "the failed provider refresh");
  await typeInto(root, t("settings.reauthPasswordField"), "review password");
  await press(root, t("settings.reauthConfirm"));
  const change = kind === "voice" ? voice : llm;
  expect(change).toHaveBeenCalledWith(true, "fresh-review-proof", {
    reviewed_policy_fingerprint: `${kind}-review`, reviewed_disclosure_version: kind === "voice" ? "v2" : "v3",
  });
  expect(textOf(root)).toContain(t(kind === "voice" ? "settings.voiceEnabledNote" : "settings.llmEnabledNote"));
  const withdraw = t(kind === "voice" ? "settings.voiceDisable" : "settings.llmDisable");
  expect(buttonByLabel(root, withdraw)).toBe(true);
  await press(root, withdraw);
  await typeInto(root, t("settings.reauthPasswordField"), "review password");
  await press(root, t("settings.reauthConfirm"));
  expect(change.mock.calls.map(([enabled]) => enabled)).toEqual([true, false]);
  expect(buttonByLabel(root, withdraw)).toBe(false);
});
