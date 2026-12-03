import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { api, ApiError } from "../src/api/client";
import * as reauth from "../src/reauth";
import * as cadence from "../src/measureCadence";
import { t } from "../src/strings";
import { vault } from "../src/vault";
import { SettingsView } from "../src/views/Settings";
import { installSession, resetTestState } from "./helpers/api";
import { press, pressSwitch, render, textOf, textOfNode, typeInto, waitForResult } from "./helpers/rtr";

const owner = "settings-consent-state";
const llmOff = {
  enabled: false, active_for_current_policy: false,
  llm_consent_at: null, llm_consent_disclosure: null, llm_consent_policy: null,
};

beforeEach(() => {
  resetTestState();
  installSession(owner);
  vault.unlock({ authKey: new Uint8Array(new ArrayBuffer(32)).fill(4), dataKey: new Uint8Array(new ArrayBuffer(32)).fill(7) }, owner);
  vi.spyOn(api, "meta").mockResolvedValue({
    version: "1", api_version: "v1", unlock_days: 30, llm_available: true, llm_provider_name: "Journal translation",
    llm_data_retention: "Transient processing", llm_policy_fingerprint: "current-translation", llm_disclosure_version: "v3",
    sharing_available: false, sharing_disclosure_version: "v3", audio_available: false,
  });
  vi.spyOn(api, "getLlmConsent").mockResolvedValue(llmOff);
  vi.spyOn(api, "getVoiceConsent").mockResolvedValue({
    enabled: false, active_for_current_policy: false, voice_consent_at: null, voice_consent_disclosure: null, voice_consent_policy: null,
  });
  vi.spyOn(api, "keyEnvelope").mockResolvedValue({ key_scheme: "v1", salt: "", kdf_params: null, wrapped_data_key: null });
  vi.spyOn(api, "accessLogPage").mockResolvedValue({ rows: [], nextCursor: null });
});

afterEach(() => {
  vi.restoreAllMocks();
  resetTestState();
});

it("shows an unused provider as off without asking the patient to renew a previous agreement", async () => {
  const root = await render(<SettingsView onLockdown={() => undefined} />);
  await waitForResult(() => textOf(root).includes(t("settings.llmStatusOff")), "the disabled provider state");
  expect(textOf(root)).not.toContain(t("settings.llmStaleNote"));
});

it("announces a pending check-in reminder read in its own settings card", async () => {
  let finish!: (pref: cadence.MeasureCadencePref) => void;
  const pending = new Promise<cadence.MeasureCadencePref>(resolve => { finish = resolve; });
  const read = vi.spyOn(cadence, "readMeasureCadence").mockReturnValue(pending);
  const root = await render(<SettingsView onLockdown={() => undefined} />);
  await waitForResult(() => read.mock.calls.length > 0, "the reminder preference read");
  const card = root.root.findAllByType("section").find(section =>
    section.findAllByType("h2").some(heading => textOfNode(heading) === t("settings.cadenceTitle")));
  expect(card).toBeDefined();
  const statuses = () => card!.findAllByType("p").filter(paragraph => paragraph.props.role === "status").map(textOfNode);
  const pendingStatuses = statuses();
  await act(async () => { finish({ enabled: false, intervalWeeks: 4, snoozedUntil: null }); });
  await waitForResult(() => textOf(root).includes(t("settings.remindMeasures")), "saved reminder preference");
  expect(pendingStatuses).toContain(t("common.loading"));
  expect(statuses()).not.toContain(t("common.loading"));
});

it("clears the previous withdrawal confirmation when a new approval needs a fresh provider review", async () => {
  const on = { ...llmOff, enabled: true, active_for_current_policy: true };
  vi.mocked(api.getLlmConsent).mockResolvedValueOnce(on);
  const change = vi.spyOn(api, "setLlmConsent")
    .mockResolvedValueOnce(llmOff)
    .mockRejectedValueOnce(new ApiError(409, "Provider terms changed", "consent_review_required"));
  vi.spyOn(reauth, "freshStepUp").mockResolvedValue({ ok: true, proof: "reviewed-test-policy" });
  const root = await render(<SettingsView onLockdown={() => undefined} />);
  const submit = async (label: string) => {
    await waitForResult(() => textOf(root).includes(label), "the provider consent status");
    await pressSwitch(root, label);
    await typeInto(root, t("settings.reauthPasswordField"), "test password");
    await press(root, t("settings.reauthConfirm"));
  };

  await submit(t("settings.llmStatusEnabled"));
  await waitForResult(() => textOf(root).includes(t("settings.llmDisabledNote")), "the withdrawal confirmation");
  await submit(t("settings.llmStatusOff"));
  await waitForResult(() => textOf(root).includes(t("settings.consentReviewRequired")), "the changed policy notice");
  expect(change.mock.calls.map(([enabled]) => enabled)).toEqual([false, true]);
  expect(textOf(root)).not.toContain(t("settings.llmDisabledNote"));
});
