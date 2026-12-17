// One lifetime per open PR, spanning switches away from the review and back.
export class ReviewMemory {
  constructor(readonly prefix: string) {}

  readonly keys = new Set<string>();
  private controller = new AbortController();
  readonly signal = this.controller.signal;

  track(key: string) {
    this.signal.throwIfAborted();
    this.keys.add(key);
    return key;
  }

  close() {
    this.controller.abort();
    this.keys.clear();
  }
}
