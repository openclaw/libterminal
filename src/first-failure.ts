export class FirstFailure {
  private failure?: { error: unknown };

  run(action: () => void): void {
    try {
      action();
    } catch (error) {
      this.failure ??= { error };
    }
  }

  rethrow(): void {
    if (this.failure) {
      throw this.failure.error;
    }
  }
}
