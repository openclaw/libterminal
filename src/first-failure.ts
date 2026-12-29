export class FirstFailure {
  private failure?: { error: unknown };

  run(action: () => void): void {
    try {
      action();
    } catch (error) {
      this.failure ??= { error };
    }
  }

  runEach<T>(items: readonly T[], action: (item: T) => void): void {
    for (const item of items) {
      this.run(() => action(item));
    }
  }

  rethrow(): void {
    if (this.failure) {
      throw this.failure.error;
    }
  }
}
