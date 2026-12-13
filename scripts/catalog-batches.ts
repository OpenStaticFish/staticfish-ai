import { isDeepStrictEqual } from "node:util";
import type { Request } from "./contracts";
import { byteCount, require } from "./runtime";

type ObjectValue = Record<string, unknown>;
type Catalogs = NonNullable<Request["data"]["catalogs"]>;
const batchLimit = 60_000;

function object(value: unknown): value is ObjectValue {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function* strings(value: ObjectValue, path: string[] = []): Generator<[string[], string]> {
  for (const key of Object.keys(value).sort()) {
    const entry = value[key];
    const next = [...path, key];
    if (object(entry)) yield* strings(entry, next);
    else if (typeof entry === "string") yield [next, entry];
  }
}

function lookup(value: unknown, path: string[]): { exists: boolean; value?: unknown; blocked?: boolean } {
  for (const key of path) {
    if (!object(value)) return { exists: false, blocked: true };
    if (!Object.hasOwn(value, key)) return { exists: false };
    value = value[key];
  }
  return { exists: true, value };
}

function put(value: ObjectValue, path: string[], entry: unknown): void {
  let current = value;
  for (const key of path.slice(0, -1)) {
    if (!Object.hasOwn(current, key)) Object.defineProperty(current, key, {
      value: {}, enumerable: true, configurable: true, writable: true,
    });
    require(object(current[key]), "Catalog path conflicts with an existing value");
    current = current[key] as ObjectValue;
  }
  Object.defineProperty(current, path[path.length - 1]!, {
    value: entry, enumerable: true, configurable: true, writable: true,
  });
}

// Use the sum of standalone entries as a conservative upper bound, avoiding
// repeated serialization of the growing batch for large catalogs.
export function catalogBatches(request: Request): Request[] {
  const catalogs = request.data.catalogs ?? {};
  const mode = request.task;
  require(mode === "i18n-missing" || mode === "i18n-quality", "Invalid catalog task");
  const batches: Request[] = [];
  for (const target of Object.keys(catalogs).sort()) {
    const { before, source } = catalogs[target]!;
    require(object(before) && object(source), "Catalogs must contain JSON objects");
    let partialBefore: ObjectValue = {};
    let partialSource: ObjectValue = {};
    let size = 0;
    const flush = () => {
      if (!size) return;
      const subset: Catalogs = { [target]: { before: partialBefore as Catalogs[string]["before"],
        source: partialSource as Catalogs[string]["source"] } };
      batches.push({ ...request, data: { ...request.data, catalogs: subset } });
      partialBefore = {};
      partialSource = {};
      size = 0;
    };
    for (const [path, translation] of strings(source)) {
      const existing = lookup(before, path);
      if (existing.blocked || (mode === "i18n-missing" ? existing.exists : typeof existing.value !== "string")) continue;
      const oneBefore: ObjectValue = {};
      const oneSource: ObjectValue = {};
      if (existing.exists) put(oneBefore, path, existing.value);
      put(oneSource, path, translation);
      const cost = byteCount(JSON.stringify({ [target]: { before: oneBefore, source: oneSource } })) + 2;
      require(cost <= batchLimit, "A catalog key or value is too large for a model request");
      if (size + cost > batchLimit) flush();
      if (existing.exists) put(partialBefore, path, existing.value);
      put(partialSource, path, translation);
      size += cost;
    }
    flush();
  }
  return batches;
}

// Apply only paths present in this batch, never replacing unrelated objects.
export function mergeCatalog(original: ObjectValue, batchSource: unknown, proposed: unknown): void {
  require(object(batchSource) && object(proposed), "Invalid catalog batch");
  for (const [path] of strings(batchSource)) {
    const next = lookup(proposed, path);
    if (next.exists && !isDeepStrictEqual(lookup(original, path).value, next.value)) put(original, path, next.value);
  }
}
