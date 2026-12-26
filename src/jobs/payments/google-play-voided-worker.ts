import type { GooglePlayService } from "../../modules/payments/application/google-play-service.js";

export class GooglePlayVoidedWorker {
  private timer: NodeJS.Timeout | undefined;
  private running = false;

  constructor(
    private readonly googlePlay: GooglePlayService,
    private readonly intervalMs: number,
  ) {}

  start(): void {
    if (this.timer) return;
    if (!this.googlePlay.isConfigured()) return;
    this.timer = setInterval(() => {
      void this.tick().catch(() => undefined);
    }, this.intervalMs);
    this.timer.unref();
    void this.tick().catch(() => undefined);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      await this.googlePlay.syncVoidedPurchases(48);
      await this.googlePlay.retryUnacknowledgedPurchases();
    } finally {
      this.running = false;
    }
  }
}
