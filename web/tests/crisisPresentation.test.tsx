import { afterEach, expect, it, vi } from "vitest";
import { CrisisCard, crisisSmsLink } from "../src/crisis";
import { __setLocaleForTests, t } from "../src/strings";
import { vault } from "../src/vault";
import { publicSurface } from "./helpers/publicSurface";
import { press, render } from "./helpers/rtr";
afterEach(() => { __setLocaleForTests("en"); vault.lock(); });
it.each(["en", "es"] as const)("renders accessible public resource actions and support copy in %s without a session", async locale => {
  __setLocaleForTests(locale); vault.lock(); const root = await render(<CrisisCard onClose={() => {}} />);
  expect(publicSurface(root.toJSON())).toMatchSnapshot();
});
it("keeps resource actions before the unlocked plan link and submits both dialog actions", async () => {
  const key = () => new Uint8Array(new ArrayBuffer(32)); vault.unlock({ authKey: key(), dataKey: key() }, "crisis-owner");
  const close = vi.fn(), plan = vi.fn(); const root = await render(<CrisisCard onClose={close} onMakeSafetyPlan={plan} />);
  expect(publicSurface(root.toJSON())).toMatchSnapshot();
  const buttons = root.root.findAllByType("button");
  for (const button of buttons) await press(root, String(button.children.find(child => typeof child === "string")));
  expect(close).toHaveBeenCalledOnce(); expect(plan).toHaveBeenCalledOnce();
});

it("keeps support links available without exposing an unavailable safety-plan action", async () => {
  const key = () => new Uint8Array(new ArrayBuffer(32));
  vault.unlock({ authKey: key(), dataKey: key() }, "support-owner");
  const root = await render(<CrisisCard onClose={() => {}} />);
  expect(root.root.findAllByType("a").map(link => link.props.href)).toContain(crisisSmsLink());
  const labels = root.root.findAllByType("button").flatMap(button => button.children);
  expect(labels).not.toContain(t("crisis.makePlan"));
});

it("preserves the SMS body for a browser that cannot parse SMS URLs", () => {
  class TextOnlyUrl extends URL {
    constructor(input: string | URL, base?: string | URL) {
      if (String(input).startsWith("sms:")) throw new TypeError("Unsupported protocol");
      super(input, base);
    }
  }
  vi.stubGlobal("URL", TextOnlyUrl);
  try {
    expect(crisisSmsLink()).toMatch(/^sms:[0-9]+&body=HOME$/);
  } finally {
    vi.unstubAllGlobals();
  }
});
