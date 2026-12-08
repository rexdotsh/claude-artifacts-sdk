export type JsonRecord = { readonly [key: string]: unknown };

export const isRecord = (value: unknown): value is JsonRecord =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const stringField = (record: JsonRecord, key: string): string | null => {
  const value = record[key];
  return typeof value === "string" ? value : null;
};

export const numberField = (record: JsonRecord, key: string): number | null => {
  const value = record[key];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
};

export const recordField = (record: JsonRecord, key: string): JsonRecord | null => {
  const value = record[key];
  return isRecord(value) ? value : null;
};

export const stringList = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
