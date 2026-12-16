import { describe, expect, it } from "vitest";

import {
  CLIPBOARD_WRITE_PERMISSION,
  isPermissionGranted,
} from "./permissions";

const trusted = (url: string) => url.startsWith("app://orbit/");

describe("isPermissionGranted", () => {
  it("allows clipboard writes from trusted pages", () => {
    expect(
      isPermissionGranted(
        CLIPBOARD_WRITE_PERMISSION,
        "app://orbit/index.html",
        trusted,
      ),
    ).toBe(true);
  });

  it("denies clipboard writes from untrusted or missing URLs", () => {
    expect(
      isPermissionGranted(
        CLIPBOARD_WRITE_PERMISSION,
        "https://example.com/",
        trusted,
      ),
    ).toBe(false);
    expect(isPermissionGranted(CLIPBOARD_WRITE_PERMISSION, undefined, trusted)).toBe(
      false,
    );
  });

  it("denies other permissions even from trusted pages", () => {
    expect(isPermissionGranted("media", "app://orbit/index.html", trusted)).toBe(
      false,
    );
    expect(isPermissionGranted("clipboard-read", "app://orbit/index.html", trusted)).toBe(
      false,
    );
  });
});
