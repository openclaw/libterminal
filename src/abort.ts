export const abortedResult = Symbol("aborted");

export async function ignoreCleanupFailure(returned: Promise<unknown> | undefined): Promise<void> {
  try {
    await returned;
  } catch {
    // The caller has already failed or completed cancellation.
  }
}
