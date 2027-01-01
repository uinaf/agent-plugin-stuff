export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isArray(value: unknown): value is Array<unknown> {
  return Array.isArray(value);
}

export function get(value: unknown, key: string): unknown {
  return isRecord(value) ? value[key] : undefined;
}

export function parseJson(text: string): unknown {
  const parsed: unknown = JSON.parse(text);

  return parsed;
}

export function isStringArray(value: unknown): value is Array<string> {
  return isArray(value) && value.every((item) => typeof item === "string");
}

export function isStringRecord(value: unknown): value is Record<string, string> {
  return isRecord(value) && Object.values(value).every((item) => typeof item === "string");
}
