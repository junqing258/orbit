import path from "node:path";

import { startBackend, type BackendConfig, type BackendHandle } from "./transport";
import { errorMessage } from "./util";

const MAX_BOOTSTRAP_FRAME_BYTES = 4096;
const DESKTOP_PROTOCOL_VERSION = 1;
const MAX_TOKEN_BYTES = 512;

interface CliConfig extends BackendConfig {
  generatedToken: boolean;
}

function parseArgs(argv: string[]): CliConfig {
  const envPort = process.env.ORBIT_DAEMON_PORT;
  let port = envPort ? Number(envPort) : 0;
  if (!Number.isInteger(port) || port < 0 || port > 65_535) {
    throw new Error(`ORBIT_DAEMON_PORT 不是有效端口: ${envPort}`);
  }
  const origins = (process.env.ORBIT_DAEMON_ORIGINS ?? "")
    .split(",")
    .map((origin) => origin.trim())
    .filter((origin) => origin.length > 0);
  const config: CliConfig = {
    port,
    token: process.env.ORBIT_DAEMON_TOKEN ?? "",
    allowedOrigins: origins,
    dataDir: process.env.ORBIT_DAEMON_DATA_DIR ?? null,
    testApi: ["1", "true"].includes(
      (process.env.ORBIT_DAEMON_TEST_API ?? "").toLowerCase(),
    ),
    desktopSidecar: false,
    fallbackCredentials: ["1", "true"].includes(
      (process.env.ORBIT_DAEMON_FALLBACK_CREDENTIALS ?? "").toLowerCase(),
    ),
    generatedToken: false,
  };

  const args = [...argv];
  while (args.length > 0) {
    const argument = args.shift()!;
    const equals = argument.indexOf("=");
    const flag = equals >= 0 ? argument.slice(0, equals) : argument;
    const inline = equals >= 0 ? argument.slice(equals + 1) : null;
    const value = (): string => {
      if (inline !== null) return inline;
      const next = args.shift();
      if (next === undefined) throw new Error(`${flag} 缺少参数`);
      return next;
    };
    switch (flag) {
      case "--port": {
        const raw = value();
        const parsed = Number(raw);
        if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65_535) {
          throw new Error(`--port 不是有效端口: ${raw}`);
        }
        config.port = parsed;
        break;
      }
      case "--token":
        config.token = value();
        break;
      case "--allow-origin":
        config.allowedOrigins.push(value());
        break;
      case "--data-dir":
        config.dataDir = path.resolve(value());
        break;
      case "--test-api":
        config.testApi = true;
        break;
      case "--desktop-sidecar":
        config.desktopSidecar = true;
        break;
      case "--fallback-credentials":
        config.fallbackCredentials = true;
        break;
      case "--help":
      case "-h":
        process.stdout.write(
          "orbit-backend [--port <端口>] [--token <令牌>] \\\n" +
            "             [--allow-origin <页面来源>]... [--data-dir <目录>] [--test-api]\n" +
            "orbit-backend --desktop-sidecar [--data-dir <目录>] [--fallback-credentials]\n",
        );
        process.exit(0);
      default:
        throw new Error(`未知参数: ${argument}`);
    }
  }

  if (config.fallbackCredentials) {
    if (!config.desktopSidecar) {
      throw new Error("临时凭据存储只用于桌面开发模式");
    }
    if (!config.dataDir) {
      throw new Error("临时凭据存储需要显式的 --data-dir");
    }
  }
  config.generatedToken = config.token.trim().length === 0;
  return config;
}

function readBootstrapFrame(): Promise<string> {
  return new Promise((resolve, reject) => {
    let bytes = Buffer.alloc(0);
    let settled = false;
    const finish = (error: Error | null, frame?: string) => {
      if (settled) return;
      settled = true;
      process.stdin.off("data", onData);
      process.stdin.off("error", onError);
      if (error) reject(error);
      else resolve(frame ?? "");
    };
    const onData = (chunk: Buffer) => {
      bytes = Buffer.concat([bytes, chunk]);
      const newline = bytes.indexOf(0x0a);
      if (newline >= 0) {
        finish(null, bytes.subarray(0, newline).toString("utf8"));
        return;
      }
      if (bytes.length > MAX_BOOTSTRAP_FRAME_BYTES) {
        finish(new Error("桌面模式启动帧过大"));
      }
    };
    const onError = (error: Error) => finish(error);
    process.stdin.on("data", onData);
    process.stdin.on("error", onError);
    process.stdin.resume();
  });
}

async function runDesktopSidecar(config: CliConfig): Promise<void> {
  const frame = await readBootstrapFrame();
  if (frame.length > MAX_BOOTSTRAP_FRAME_BYTES) {
    throw new Error("桌面模式启动帧过大");
  }
  let bootstrap: { version?: unknown; token?: unknown };
  try {
    bootstrap = JSON.parse(frame);
  } catch {
    throw new Error("桌面模式启动帧不是有效 JSON");
  }
  if (bootstrap.version !== DESKTOP_PROTOCOL_VERSION) {
    throw new Error(`不支持的桌面模式协议版本: ${String(bootstrap.version)}`);
  }
  const token =
    typeof bootstrap.token === "string" ? bootstrap.token.trim() : "";
  if (!token) throw new Error("桌面模式启动帧缺少令牌");
  if (token.length > MAX_TOKEN_BYTES) throw new Error("桌面模式令牌过长");

  const effective: BackendConfig = {
    ...config,
    token,
    port: 0,
    allowedOrigins: [],
    testApi: false,
    desktopSidecar: true,
  };
  const handle = await startBackend(effective);
  installShutdown(handle);
  // Any frame data after the bootstrap is ignored; only EOF means the parent
  // has exited.
  process.stdin.on("data", () => {});
  process.stdin.on("end", () => {
    void shutdownAndExit(handle);
  });
  process.stdin.resume();

  const ready = JSON.stringify({
    type: "ready",
    version: DESKTOP_PROTOCOL_VERSION,
    url: handle.url,
  });
  process.stdout.write(`${ready}\n`);
}

async function runStandalone(config: CliConfig): Promise<void> {
  const handle = await startBackend(config);
  installShutdown(handle);
  process.stdout.write(`orbit-backend listening on ${handle.url}\n`);
  if (config.generatedToken) {
    process.stdout.write(`ORBIT_DAEMON_TOKEN=${handle.token}\n`);
  }
  await new Promise<void>(() => {
    // The HTTP listener keeps the process alive until a signal arrives.
  });
}

function installShutdown(handle: BackendHandle): void {
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.once(signal, () => {
      void shutdownAndExit(handle);
    });
  }
}

async function shutdownAndExit(handle: BackendHandle): Promise<void> {
  try {
    await handle.shutdown();
  } catch (error) {
    console.error(`orbit-backend shutdown failed: ${errorMessage(error)}`);
  }
  process.exit(0);
}

async function main(): Promise<void> {
  const config = parseArgs(process.argv.slice(2));
  if (config.desktopSidecar) {
    await runDesktopSidecar(config);
  } else {
    await runStandalone(config);
  }
}

void main().catch((error) => {
  console.error(`orbit-backend: ${errorMessage(error)}`);
  process.exit(1);
});
