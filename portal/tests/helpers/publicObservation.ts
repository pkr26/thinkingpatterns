import { act } from "react";
import { expect } from "vitest";

/**
 * Wait for a specific rendered or transport-visible contract while React
 * publishes the results of the genuine producers owned by the test.
 * The observation is reported on failure. Host and fixture failures
 * raised by the sampler retain their own diagnostic.
 */
export async function expectPublicObservation<T>(
  description: string,
  sample: () => T,
  meetsContract: (value: T) => boolean,
): Promise<void> {
  const deadline = Date.now() + 4_000;
  let value = sample();
  while (!meetsContract(value) && Date.now() < deadline) {
    await act(async () => { await new Promise<void>(resolve => setTimeout(resolve, 5)); });
    value = sample();
  }
  expect(value, description).toSatisfy(meetsContract);
}
