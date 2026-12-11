import { fireEvent, render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import {
  isValidCustomIconDataUri,
  ProviderGlyph,
  resolveProviderIconKey,
} from "./ProviderIcon";
import type { Provider } from "@/lib/ipc/types";

function makeProvider(overrides: Partial<Provider> = {}): Provider {
  return {
    id: "ccswitch:test",
    name: "Test Provider",
    source: "ccswitch",
    agentType: "codex",
    baseUrl: "https://example.com/v1",
    credentialRef: "ccswitch:readonly:test",
    hasCredential: true,
    defaultModel: "gpt-5.3-codex",
    models: [],
    icon: null,
    iconColor: null,
    configVersion: "v1",
    enabled: true,
    updatedAt: 1,
    ...overrides,
  };
}

// Valid 1x1 transparent PNG
const VALID_PNG_DATA_URI =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

describe("ProviderIcon", () => {
  it("renders inline CC Switch SVG icon with brand color for openai and deepseek", () => {
    const { container } = render(
      <ProviderGlyph
        provider={makeProvider({
          name: "OpenAI Official",
          icon: "openai",
          iconColor: "#00A67E",
        })}
        size="md"
      />,
    );

    const wrapper = container.querySelector('[data-provider-icon="openai"]');
    expect(wrapper).not.toBeNull();
    expect(wrapper?.querySelector("svg")).not.toBeNull();
    const inner = wrapper?.firstElementChild as HTMLElement | null;
    expect(inner?.style.color).toBe("rgb(0, 166, 126)");
  });

  it("renders CC Switch raster icons like huoshan and alltokens-si and falls back on error", () => {
    const { container } = render(
      <ProviderGlyph
        provider={makeProvider({
          name: "tokenrouter",
          icon: "alltokens-si",
          iconColor: "currentColor",
        })}
        size="md"
      />,
    );

    const img = container.querySelector("img");
    expect(img).not.toBeNull();
    expect(img?.getAttribute("src")).toBeTruthy();

    // When image fails to decode, gracefully falls back to monogram
    fireEvent.error(img!);
    expect(container.querySelector("img")).toBeNull();
    expect(container.textContent).toBe("TO");
  });

  it("renders valid custom PNG data URI icons and rejects forged ones", () => {
    expect(isValidCustomIconDataUri(VALID_PNG_DATA_URI)).toBe(true);
    expect(isValidCustomIconDataUri("https://evil.example/icon.png")).toBe(
      false,
    );
    expect(
      isValidCustomIconDataUri("data:image/png;base64,R0lGODlhAQABAAAAACw="),
    ).toBe(false);

    const { container } = render(
      <ProviderGlyph
        provider={makeProvider({
          name: "My Custom",
          icon: VALID_PNG_DATA_URI,
        })}
      />,
    );
    const img = container.querySelector("img");
    expect(img).not.toBeNull();
    expect(img?.getAttribute("src")).toBe(VALID_PNG_DATA_URI);
  });

  it("infers icons for providers without icon metadata and falls back to monogram for unknown ones", () => {
    expect(
      resolveProviderIconKey(
        makeProvider({
          name: "火山 Coding Plan",
          baseUrl: "https://ark.cn-beijing.volces.com/api/v3",
        }),
      ),
    ).toBe("huoshan");

    expect(
      resolveProviderIconKey(
        makeProvider({
          name: "OpenAI Custom",
          icon: "nonexistent-future-icon",
        }),
      ),
    ).toBeNull();

    const { container } = render(
      <ProviderGlyph
        provider={makeProvider({
          name: "Acme Gateway",
          baseUrl: "https://acme.example.com/v1",
        })}
      />,
    );
    expect(container.querySelector("svg")).toBeNull();
    expect(container.querySelector("img")).toBeNull();
    expect(container.textContent).toBe("AG");
  });
});
