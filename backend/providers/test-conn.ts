import type { ProviderFormat, ProviderModel, ProviderTestResult } from "../types";
import {
  listRemoteModels,
  probeProvider,
  type ProviderCatalogConfig,
} from "../kernel/catalog";
import { isProviderFormat } from "../kernel/providers";

export interface ProviderConnectionOptions {
  apiFormat?: ProviderFormat;
  authMode?: "bearer" | "x-api-key" | "none";
  headers?: Record<string, string>;
  defaultModel?: string | null;
  models?: ProviderModel[];
  transport?: ProviderCatalogConfig["transport"];
}

function toConfig(
  baseUrl: string,
  apiKey: string | null | undefined,
  options: ProviderConnectionOptions,
): ProviderCatalogConfig {
  return {
    baseUrl,
    apiKey: apiKey ?? null,
    apiFormat: isProviderFormat(options.apiFormat) ? options.apiFormat : "openai-responses",
    authMode: options.authMode,
    headers: options.headers,
    defaultModel: options.defaultModel,
    models: options.models,
    transport: options.transport,
  };
}

/** Protocol-specific minimal connection probe for the selected provider format. */
export async function testProviderConnection(
  baseUrl: string,
  apiKey: string | null,
  options: ProviderConnectionOptions = {},
): Promise<ProviderTestResult> {
  return probeProvider(toConfig(baseUrl, apiKey, options));
}

/** Fetches available model IDs from a provider's model-list endpoint. */
export async function fetchProviderModels(
  baseUrl: string,
  apiKey: string | null | undefined,
  options: ProviderConnectionOptions = {},
): Promise<ProviderModel[]> {
  return listRemoteModels(toConfig(baseUrl, apiKey, options));
}
