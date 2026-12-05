import { expect, it, vi } from "vitest";
import { AuthenticatorQr } from "../src/AuthenticatorQr";
import { render, textOf } from "./helpers/rtr";
import { expectPublicObservation } from "./helpers/publicObservation";

vi.mock("../src/TotpQr", () => { throw new Error("The browser could not load the QR image module"); });

it("explains how to continue enrolling when the optional QR module is unavailable", async () => {
  const uri = "otpauth://totp/MindPattern:clinician?secret=JBSWY3DPEHPK3PXP";
  const root = await render(<AuthenticatorQr uri={uri} />);
  await expectPublicObservation("Authenticator enrollment keeps the manual setup instructions available", () => textOf(root),
    view => view.includes("QR code unavailable. Enter the setup secret in your authenticator app."));
  expect(root.root.findAllByType("svg")).toEqual([]);
});
