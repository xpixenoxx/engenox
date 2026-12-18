// config/env.ts — lightweight .env.local auto-loader for local gateway dev.
//
// Walks up from cwd (or module dir) up to 5 parent directories to load `.env.local`
// without adding runtime dependencies or logging secret values. Explicit environment
// variables always take precedence (only undefined or empty keys are filled).

import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

function stripMatchingQuotes(value: string): string {
  if (value.length >= 2) {
    const first = value[0];
    const last = value[value.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return value.slice(1, -1);
    }
  }
  return value;
}

function findLocalEnvPath(startDir: string): string | null {
  let current = resolve(startDir);
  for (let depth = 0; depth <= 5; depth++) {
    const candidate = resolve(current, ".env.local");
    if (existsSync(candidate)) {
      return candidate;
    }
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return null;
}

/**
 * Load variables from the nearest `.env.local` into `process.env` without overriding
 * already-set non-empty variables. Returns the loaded file path or `null`.
 */
export function loadLocalEnvFile(startDir?: string): string | null {
  const cwdStart = startDir ?? process.cwd();
  const moduleDir = dirname(fileURLToPath(import.meta.url));
  const envPath = findLocalEnvPath(cwdStart) ?? findLocalEnvPath(moduleDir);
  if (!envPath) {
    return null;
  }

  let raw: string;
  try {
    raw = readFileSync(envPath, "utf8");
  } catch {
    return null;
  }

  for (const rawLine of raw.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    const line = trimmed.startsWith("export ") ? trimmed.slice(7).trim() : trimmed;
    const eqIdx = line.indexOf("=");
    if (eqIdx <= 0) continue;

    const key = line.slice(0, eqIdx).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;

    let value = line.slice(eqIdx + 1).trim();
    // Strip inline `# comment` only when unquoted
    if (value && value[0] !== '"' && value[0] !== "'") {
      const hashIdx = value.indexOf(" #");
      if (hashIdx >= 0) {
        value = value.slice(0, hashIdx).trim();
      }
    }
    value = stripMatchingQuotes(value);

    const existing = process.env[key];
    if (existing === undefined || existing === "") {
      process.env[key] = value;
    }
  }

  return envPath;
}
