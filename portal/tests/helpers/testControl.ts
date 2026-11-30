export { drainPortalDraftWritesForTests } from "../../src/noteDrafts";

export function runTestControl<Args extends unknown[], Result>(control: (...args: Args) => Result, ...args: Args): Result {
  return control(...args);
}
