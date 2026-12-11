import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openUrl } from "@tauri-apps/plugin-opener";
import { ipc } from "@/lib/ipc/client";
import {
  installDaemonRuntime,
  installTauriRuntimeFlag,
  uninstallDaemonRuntime,
  uninstallTauriRuntimeFlag,
} from "@/test/mockTauri";
import { useStaticServerStore } from "@/stores/staticServerStore";
import { StaticPreviewPanel } from "./StaticPreviewPanel";

vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn() }));

describe("StaticPreviewPanel", () => {
  beforeEach(() => {
    installTauriRuntimeFlag();
    installDaemonRuntime();
    vi.mocked(openUrl).mockResolvedValue();
    useStaticServerStore.setState({
      status: {
        enabled: true,
        running: true,
        bindLan: true,
        bindAddress: "0.0.0.0:18420",
        port: 18420,
        advertisedHost: "192.168.1.88",
        baseUrl: "http://192.168.1.88:18420",
        lanAvailable: true,
        candidates: [{ ip: "192.168.1.88", interface: "en0", isPreferred: true }],
        rootDir: "/Users/test/Library/Application Support/Orbit/sites",
        autoInjectPrompt: true,
        lastError: null,
      },
      sites: [
        {
          slug: "sales-dashboard",
          name: "sales-dashboard",
          kind: "directory",
          url: "http://192.168.1.88:18420/sales-dashboard/",
          entryPath: "sales-dashboard/index.html",
          fullPath: "/Users/test/Library/Application Support/Orbit/sites/sales-dashboard",
          updatedAt: 1700000000000,
          sizeBytes: 2048,
        },
      ],
      loading: false,
      error: null,
    });
  });

  afterEach(() => {
    uninstallTauriRuntimeFlag();
    uninstallDaemonRuntime();
    Reflect.deleteProperty(navigator, "clipboard");
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  it("renders LAN base URL and site actions", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    const del = vi.spyOn(ipc, "staticSiteDelete").mockResolvedValue();
    vi.spyOn(ipc, "staticSiteList").mockResolvedValue([]);

    render(<StaticPreviewPanel />);

    expect(screen.getByText("局域网已就绪")).toBeVisible();
    expect(screen.getByText("http://192.168.1.88:18420")).toBeVisible();
    expect(screen.getByText("http://192.168.1.88:18420/sales-dashboard/")).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "打开" }));
    await waitFor(() =>
      expect(openUrl).toHaveBeenCalledWith("http://192.168.1.88:18420/sales-dashboard/"),
    );

    fireEvent.click(screen.getByRole("button", { name: "复制网址" }));
    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith("http://192.168.1.88:18420/sales-dashboard/"),
    );

    fireEvent.click(screen.getByRole("button", { name: "删除 sales-dashboard" }));
    await waitFor(() => expect(del).toHaveBeenCalledWith("sales-dashboard"));
  });
});
