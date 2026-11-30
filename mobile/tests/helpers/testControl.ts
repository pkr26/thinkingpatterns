/** Run a synchronous test fixture control with its original arguments. */
export function runTestControl<Args extends unknown[], Result>(control: (...args: Args) => Result, ...args: Args): Result {
  return control(...args);
}
