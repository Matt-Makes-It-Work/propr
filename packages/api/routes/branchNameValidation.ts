import { isSafeBranchName } from '@propr/core';

type ValidationResult<T> = { ok: true; value: T } | { ok: false; error: string };

export function normalizeOptionalBranchName(value: unknown, fieldName: string, repoName: string): ValidationResult<string | undefined> {
  if (value === undefined) return { ok: true, value: undefined };
  if (typeof value !== 'string') return { ok: false, error: `Invalid ${fieldName} format for ${repoName}: must be a string` };
  const trimmed = value.trim();
  if (!trimmed) return { ok: true, value: undefined };
  return isSafeBranchName(trimmed)
    ? { ok: true, value: trimmed }
    : { ok: false, error: `Invalid ${fieldName} format for ${repoName}: contains whitespace or branch characters unsupported by ProPR` };
}
