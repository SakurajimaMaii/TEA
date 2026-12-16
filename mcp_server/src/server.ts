import { DeviceError } from "./device/types.js";
import { inspectJevConfig, type JevConfigStatus } from "./jev/config.js";
import { JevService } from "./jev/service.js";
import { TeaKernel } from "./kernel.js";
import { MapCache, MapRuntimeContext } from "./map/index.js";
import { ReplManager } from "./repl/manager.js";
import { SessionManager } from "./session.js";

export class TeaServer {
  readonly sessions: SessionManager;
  readonly maps: MapCache;
  readonly kernel: TeaKernel;
  readonly repl: ReplManager;
  clientRoot: string | null = null;
  private cachedJev: JevService | null = null;

  constructor(options: { sessions?: SessionManager; jevService?: JevService } = {}) {
    this.sessions = options.sessions ?? new SessionManager();
    this.maps = new MapCache();
    if (options.jevService) this.cachedJev = options.jevService;
    this.kernel = new TeaKernel(this);
    this.repl = new ReplManager(this, this.kernel);
  }

  getJevConfigStatus(env: NodeJS.ProcessEnv = process.env): JevConfigStatus {
    if (this.cachedJev) {
      return { status: "configured", config: this.cachedJev.config };
    }
    return inspectJevConfig(env);
  }

  hasJevService(): boolean {
    return this.getJevConfigStatus().status === "configured";
  }

  getJevService(): JevService {
    if (!this.cachedJev) {
      const status = this.getJevConfigStatus();
      if (status.status !== "configured") {
        throw DeviceError.failure(
          "vision_not_configured",
          "Visual localization service is not configured in this server environment.",
        );
      }
      this.cachedJev = new JevService(status.config);
    }
    return this.cachedJev;
  }

  mapContext(): MapRuntimeContext {
    const active = this.sessions.getActive();
    return {
      activeWorkspace: active?.workspaceDir ?? null,
      clientRoot: this.clientRoot,
      activePlatform: active?.platform ?? null,
      currentForeground: active?.currentPage ?? null,
    };
  }

  async dispose(): Promise<void> {
    await this.sessions.stopAsync();
    await this.repl.dispose();
  }
}
