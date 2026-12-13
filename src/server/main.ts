import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { Config } from './config.js';
import { buildApp } from './http/app.js';
import { authRoutes } from './http/auth-routes.js';
import { AuditLog } from './audit.js';
import { DeviceStore } from './auth/devices.js';
import { EnrollCodes } from './auth/enroll.js';
import { TokenBucket } from './auth/ratelimit.js';
import { SessionStore } from './auth/sessions.js';
import { simpleWebAuthnVerifier } from './auth/webauthn.js';
import { apiRoutes } from './http/api-routes.js';
import { liveRoutes } from './live/hub.js';
import { PendingInputTracker } from './pending/tracker.js';
import { AgentService } from './agents/service.js';
import { HerdrClient } from './herdr/client.js';
import { loadIdentityKey, setIdentityKey } from './identity.js';
import { launchRoutes } from './http/launch-routes.js';
import { AgentDetector } from './launch/agents.js';
import { Launcher } from './launch/launcher.js';
import { SessionCatalog } from './launch/sessions.js';
import { uploadRoutes } from './http/upload-routes.js';
import { UploadStore } from './uploads/store.js';

const root = resolve(import.meta.dirname, '../..');

export function resolveStaticDir(): string {
  const web = resolve(root, 'dist/web');
  if (!existsSync(resolve(web, 'index.html'))) throw new Error('找不到前端构建产物 dist/web，请先运行 npm run build');
  return web;
}

export function buildDeps(config: Config) {
  const data = config.paths.dataDir;
  // agent、对话记录和操作回执的标识都用它：持久化后网关重启不会让手机上的页面失效
  setIdentityKey(loadIdentityKey(join(data, 'identity.key')));
  const herdr = new HerdrClient({ socketPath: config.herdr.socket });
  return {
    config,
    herdr,
    agents: new AgentService({ herdr, config }),
    pending: new PendingInputTracker(),
    devices: new DeviceStore(join(data, 'devices.json')),
    sessions: new SessionStore(join(data, 'sessions.json')),
    enroll: new EnrollCodes(join(data, 'enroll.json')),
    limiter: new TokenBucket({ capacity: 10, refillPerMs: 10 / 60_000 }),
    loginLimiter: new TokenBucket({ capacity: 60, refillPerMs: 60 / 60_000 }),
    audit: new AuditLog(join(config.paths.stateDir, 'audit.log')),
    verifier: simpleWebAuthnVerifier(),
    uploads: new UploadStore({ root: config.paths.uploadDir }),
    launch: {
      detector: new AgentDetector({ override: config.launch.agents }),
      catalog: new SessionCatalog({ config }),
      launcher: new Launcher({ herdr }),
    },
  };
}

export async function startServer(config: Config): Promise<FastifyInstance> {
  const deps = buildDeps(config);
  const app = await buildApp({
    config, staticDir: resolveStaticDir(), readiness: () => deps.agents.readiness(),
    plugins: [authRoutes(deps), apiRoutes(deps), uploadRoutes(deps), launchRoutes(deps), liveRoutes(deps)],
  });
  await app.listen({ host: config.gateway.host, port: config.gateway.port });
  // 后台检测本机装了哪些 agent，第一次打开新建页时不用等登录 shell
  deps.launch.detector.warm();
  // 清掉过期的上传（也包括上次运行留下的）；失败不影响启动
  void deps.uploads.cleanup().catch(() => {});
  return app;
}
