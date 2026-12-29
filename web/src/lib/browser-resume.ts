/**
 * Browser wake & trailing refresh coordinator.
 *
 * Coalesces bursty `focus`, `pageshow` (BFCache restore), `online`, and `visibilitychange`
 * signals into at most one wake tick per animation frame so laptop lid-open never triggers
 * overlapping refresh storms.
 */

export class TrailingRefreshCoordinator {
  private running = false;
  private pending = false;

  constructor(private readonly task: () => Promise<void> | void) {}

  trigger(): void {
    if (this.running) {
      this.pending = true;
      return;
    }
    this.runLoop();
  }

  private runLoop(): void {
    this.running = true;
    Promise.resolve()
      .then(() => this.task())
      .catch(() => undefined)
      .finally(() => {
        if (this.pending) {
          this.pending = false;
          this.runLoop();
        } else {
          this.running = false;
        }
      });
  }
}

export class BrowserResumeController {
  private rafId: number | null = null;
  private disposed = false;

  constructor(private readonly onResume: () => void) {}

  private schedule = () => {
    if (this.disposed || this.rafId !== null) return;
    if (typeof requestAnimationFrame === "function") {
      this.rafId = requestAnimationFrame(() => {
        this.rafId = null;
        if (!this.disposed) this.onResume();
      });
    } else {
      this.rafId = window.setTimeout(() => {
        this.rafId = null;
        if (!this.disposed) this.onResume();
      }, 0) as unknown as number;
    }
  };

  private onVisibilityChange = () => {
    if (typeof document === "undefined" || document.visibilityState === "visible") {
      this.schedule();
    }
  };

  private onFocus = () => this.schedule();
  private onOnline = () => this.schedule();
  private onPageShow = () => this.schedule();

  attach(): () => void {
    if (typeof window === "undefined" || typeof document === "undefined") return () => undefined;
    window.addEventListener("focus", this.onFocus);
    window.addEventListener("online", this.onOnline);
    window.addEventListener("pageshow", this.onPageShow);
    document.addEventListener("visibilitychange", this.onVisibilityChange);
    return () => this.detach();
  }

  detach(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.rafId !== null) {
      if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(this.rafId);
      else window.clearTimeout(this.rafId);
      this.rafId = null;
    }
    if (typeof window !== "undefined") {
      window.removeEventListener("focus", this.onFocus);
      window.removeEventListener("online", this.onOnline);
      window.removeEventListener("pageshow", this.onPageShow);
    }
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", this.onVisibilityChange);
    }
  }
}
