import path from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";

const DEV_DAEMON_URL = process.env.ORBIT_DAEMON_URL ?? "http://127.0.0.1:43917";
const DEV_DAEMON_TOKEN = process.env.ORBIT_DAEMON_TOKEN ?? "orbit-dev-token";

/**
 * 浏览器开发时注入后端连接信息。桌面壳会在页面脚本之前注入自己的连接，
 * 这里只做兜底，不能覆盖已有的值。
 */
function daemonBootstrap(): Plugin {
  const connection = JSON.stringify({
    url: DEV_DAEMON_URL,
    token: DEV_DAEMON_TOKEN,
  });
  return {
    name: "orbit-daemon-bootstrap",
    apply: "serve",
    transformIndexHtml() {
      // Electron 开发模式下 renderer 必须通过 preload 桥拿到后端连接，
      // 不能把部署 daemon 的凭据写进页面。
      if (process.env.ORBIT_ELECTRON === "1") return [];
      return [
        {
          tag: "script",
          children: `window.__ORBIT_DAEMON__ = window.__ORBIT_DAEMON__ || ${connection};`,
          injectTo: "head-prepend",
        },
      ];
    },
  };
}

export default defineConfig({
  plugins: [react(), tailwindcss(), daemonBootstrap()],
  clearScreen: false,
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "src"),
    },
  },
  server: {
    port: 1420,
    strictPort: true,
    watch: {
      ignored: ["**/src-tauri/**", "**/crates/**", "**/target/**", "**/dist-electron/**"],
    },
  },
});
