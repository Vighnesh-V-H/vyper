import { ProviderRequestError, ProviderResponseError } from "../errors";
import { isRecord } from "../util/is-record";

export async function requestJson(
  url: string,
  init: RequestInit,
  provider: string,
): Promise<unknown> {
  let response: Response;
  try {
    response = await fetch(url, init);
  } catch (error) {
    throw new ProviderRequestError(
      `${provider} request failed: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }

  if (!response.ok) {
    const detail = (await response.text()).slice(0, 2_000);
    throw new ProviderRequestError(
      `${provider} request failed (${response.status} ${response.statusText})${detail ? `: ${detail}` : ""}`,
    );
  }

  try {
    return await response.json();
  } catch (error) {
    throw new ProviderResponseError(`${provider} returned invalid JSON`, {
      cause: error,
    });
  }
}

export function responseObject(value: unknown, provider: string): Record<string, unknown> {
  if (!isRecord(value)) {
    throw new ProviderResponseError(`${provider} response must be an object`);
  }
  return value;
}

export function responseArray(value: unknown, label: string): unknown[] {
  if (!Array.isArray(value)) {
    throw new ProviderResponseError(`${label} must be an array`);
  }
  return value;
}

export function responseString(value: unknown, label: string): string {
  if (typeof value !== "string") {
    throw new ProviderResponseError(`${label} must be a string`);
  }
  return value;
}

export function responseArguments(value: unknown, label: string): Record<string, unknown> {
  if (value === undefined) return {};
  if (!isRecord(value)) {
    throw new ProviderResponseError(`${label} must be an object`);
  }
  return { ...value };
}
