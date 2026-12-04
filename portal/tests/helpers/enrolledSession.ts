import type { TokenResponse } from "../../src/api";

export const enrolledSession: TokenResponse = {
  token: "verified-enrollment-token", user_id: "therapist", role: "therapist",
  expires_in: 86400, mfa_enrollment_required: false,
};
