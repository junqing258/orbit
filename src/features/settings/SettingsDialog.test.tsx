import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ipc } from "@/lib/ipc/client";
import { useProviderStore } from "@/stores/providerStore";
import { useUiStore } from "@/stores/uiStore";
import { SettingsDialog } from "./SettingsDialog";

describe("CC Switch provider management", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    useUiStore.setState({ settingsOpen: true });
    useProviderStore.setState({ providers: [], ccswitchStatus: null, refreshing: false });
  });

  it("opens CC Switch from settings to manage providers", async () => {
    const open = vi.spyOn(ipc, "ccswitchOpen").mockResolvedValue();
    render(<SettingsDialog />);
    fireEvent.click(screen.getByRole("button", { name: "打开 CC Switch" }));
    await waitFor(() => expect(open).toHaveBeenCalledOnce());
    expect(screen.queryByText("新增自定义供应商")).not.toBeInTheDocument();
    expect(screen.getByText(/请在 CC Switch 中添加供应商/)).toBeVisible();
  });

  it("shows launch failures and allows retrying", async () => {
    const open = vi.spyOn(ipc, "ccswitchOpen")
      .mockRejectedValueOnce("无法打开 CC Switch，请确认已安装")
      .mockResolvedValueOnce();
    render(<SettingsDialog />);
    const button = screen.getByRole("button", { name: "打开 CC Switch" });
    fireEvent.click(button);
    expect(await screen.findByRole("alert")).toHaveTextContent("无法打开 CC Switch，请确认已安装");
    fireEvent.click(button);
    await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
    expect(open).toHaveBeenCalledTimes(2);
  });
});
