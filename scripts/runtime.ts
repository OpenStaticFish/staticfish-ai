import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { visit } from "jsonc-parser";
import type { z } from "zod";
import { requestSchema } from "./contracts";

export class InputError extends Error {}

export function require(condition: unknown, message: string): asserts condition {
  if (!condition) throw new InputError(message);
}

export function env(name: string): string {
  const value = process.env[name];
  require(value, `Missing ${name}`);
  return value;
}

export function loadJson(text: string): unknown {
  const value: unknown = JSON.parse(text);
  const objects: Set<string>[] = [];
  visit(text, {
    onObjectBegin: () => { objects.push(new Set()); },
    onObjectProperty: (key) => {
      const keys = objects.at(-1);
      require(keys && !keys.has(key), "Duplicate JSON keys");
      keys.add(key);
    },
    onObjectEnd: () => { objects.pop(); },
  });
  return value;
}

export function parse<T>(schema: z.ZodType<T>, value: unknown, message: string): T {
  const result = schema.safeParse(value);
  require(result.success, message);
  return result.data;
}

export function checkedPath(path: string, editable = false): string {
  const parts = path.split("/");
  require(/^[A-Za-z0-9_@.-]+(?:\/[A-Za-z0-9_@.-]+)*$/.test(path)
    && parts.every((part) => part !== "." && part !== ".."), "Invalid repository path");
  if (editable) {
    const blocked = new Set(["agents.md", "claude.md", "opencode.json", "opencode.jsonc"]);
    require(parts.every((part) => !part.startsWith("."))
      && !blocked.has(parts.at(-1)!.toLowerCase()), "Protected path cannot be edited");
  }
  return path;
}

export function within(path: string, prefix: string): boolean {
  return path === prefix || path.startsWith(`${prefix}/`);
}

function workPath(name: string): string {
  const directory = join(env("RUNNER_TEMP"), "staticfish");
  mkdirSync(directory, { mode: 0o700, recursive: true });
  return join(directory, name);
}

export function readState(name: string): unknown {
  return loadJson(readFileSync(workPath(name), "utf8"));
}

export function readRequest() {
  return parse(requestSchema, readState("request.json"), "Invalid request artifact");
}

export function saveState(name: string, value: unknown): void {
  writeFileSync(workPath(name), JSON.stringify(value), { mode: 0o600 });
}

export function clearState(name: string): void {
  rmSync(workPath(name), { force: true });
}

export function output(key: string, value: string): void {
  appendFileSync(env("GITHUB_OUTPUT"), `${key}=${value}\n`);
}

export function summary(text: string): void {
  appendFileSync(env("GITHUB_STEP_SUMMARY"), `## StaticFish AI\n\n${text}\n\n`);
}

export function digest(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

export function byteCount(text: string): number {
  return Buffer.byteLength(text);
}
