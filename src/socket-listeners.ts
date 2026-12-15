export class SocketListeners {
  private active = true;
  private readonly removers: Array<() => void> = [];

  constructor(private readonly report: (error: unknown) => void) {}

  add<Type extends string, Listener>(
    socket: {
      addEventListener(type: NoInfer<Type>, listener: NoInfer<Listener>): void;
      removeEventListener(type: NoInfer<Type>, listener: NoInfer<Listener>): void;
    },
    type: Type,
    listener: Listener,
  ): void {
    if (!this.active) {
      return;
    }
    const remove = () => socket.removeEventListener(type, listener);
    this.removers.push(remove);
    try {
      socket.addEventListener(type, listener);
    } finally {
      // A host can retire the connection before installing the listener.
      if (!this.active) {
        this.remove(remove);
      }
    }
  }

  dispose(): void {
    this.active = false;
    for (const remove of this.removers.splice(0)) {
      this.remove(remove);
    }
  }

  private remove(action: () => void): void {
    try {
      action();
    } catch (error) {
      this.report(error);
    }
  }
}
