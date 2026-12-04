import { secureStore } from "../../src/secureStore";

/** Session publication writes the token and issuing origin as one credential. */
export async function storedBearer(): Promise<string | null> {
  const raw = await secureStore.getItem("@mindpattern/token");
  return raw === null ? null : JSON.parse(raw).token;
}
