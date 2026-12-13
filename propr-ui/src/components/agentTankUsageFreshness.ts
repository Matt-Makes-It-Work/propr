import { useEffect, useState } from 'react';
import type { AgentTankUsageResponse, AgentUsageData } from '../api/revertApi';
import { getProviderDisplayName } from './agentTankMetrics';
import { formatRelativeTime } from '../utils/dateFormat';

/**
 * How current the Usage rows are. In bundled mode a usage probe that was
 * skipped (no free Fly Machine), is still running or failed leaves the rows of
 * the last successful measurement in place, marked stale: the block never
 * disappears because one probe measured nothing.
 */

const NOTHING_NEW = 'The latest usage probe measured nothing new.';
const KNOWN_PROVIDER_NAMES = ['claude', 'codex', 'antigravity', 'agy', 'grok', 'opencode', 'gemini', 'cursor', 'copilot'];

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function detailMentionsProvider(provider: string, detail: string): boolean {
  const names = new Set([provider, getProviderDisplayName(provider)].filter(Boolean));
  return [...names].some(name => new RegExp(`\\b${escapeRegExp(name)}\\b`, 'i').test(detail));
}

function detailNamesOnlyOtherProvider(provider: string, detail: string): boolean {
  if (detailMentionsProvider(provider, detail)) return false;
  return KNOWN_PROVIDER_NAMES.some(other => new RegExp(`\\b${escapeRegExp(other)}\\b`, 'i').test(detail));
}

/**
 * A short line for a usage probe that has never measured anything; the full
 * reason the backend gave stays on hover.
 */
export function waitingMessage(detail: string | undefined): string {
  if (detail && /fly-machines capacity/.test(detail)) return 'Waiting for a free Fly Machine to measure usage';
  if (detail && /sprites capacity/.test(detail)) return 'Waiting for a free Sprite to measure usage';
  if (detail && /capacity/.test(detail)) return 'Waiting for free capacity to measure usage';
  if (detail && /still (starting|running)/.test(detail)) return 'Measuring usage…';
  return 'Usage has not been measured yet';
}

/** "as of 12m ago" for a row shown from its last measurement. */
export function asOf(measuredAt: string | undefined, now: number): string {
  const relative = formatRelativeTime(measuredAt, now);
  return relative ? `as of ${relative}` : 'not current';
}

export interface UsageFreshness {
  /** The probe never measured anything: the block says what it waits for instead of showing rows. */
  waiting: boolean;
  waitingText: string;
  /** Why nothing new was measured, for hover text. */
  issue: string;
  /** Hover text for a stale row; undefined for a current one. */
  rowTitle(agent: string): string | undefined;
  /** Per-provider failure reason for a stale row when that specific provider failed; undefined otherwise. */
  rowFailure(agent: string): string | undefined;
  /** "as of …" for the oldest stale row shown; undefined when every row is current. */
  note?: string;
}

export function describeFreshness(data: AgentTankUsageResponse, agents: AgentUsageData[], now: number): UsageFreshness {
  const stale = new Set(data.stale ?? []);
  const hasPerProviderDetails = data.staleDetails !== undefined;
  const shownStale = agents.filter(agent => stale.has(agent.name));
  const oldest = shownStale
    .map(agent => data.measuredAt?.[agent.name])
    .filter((value): value is string => !!value)
    .sort()[0];
  const waitingText = waitingMessage(data.detail);
  const measuredPrefix = (agent: string) =>
    `Last measured ${asOf(data.measuredAt?.[agent], now).replace(/^as of /, '')}.`;
  return {
    // Never measured: the run failed, or (bundled mode) it settled with no rows
    // but a probe issue, such as a failed Claude pre-refresh before any success.
    waiting: agents.length === 0
      && (data.error === 'bundled_run_failed' || (data.mode === 'bundled' && !!data.detail)),
    waitingText,
    issue: data.detail ?? waitingText,
    rowTitle: agent => {
      if (!stale.has(agent)) return undefined;
      const ownDetail = hasPerProviderDetails
        ? (data.staleDetails?.[agent] ?? data.agents?.[agent]?.error)
        : (data.agents?.[agent]?.error ?? (data.detail && !detailNamesOnlyOtherProvider(agent, data.detail) ? data.detail : undefined));
      const reason = ownDetail ?? NOTHING_NEW;
      return `${measuredPrefix(agent)} ${reason}`;
    },
    rowFailure: agent => {
      if (!stale.has(agent)) return undefined;
      const ownDetail = hasPerProviderDetails
        ? (data.staleDetails?.[agent] ?? data.agents?.[agent]?.error)
        : (data.agents?.[agent]?.error ?? (data.detail && detailMentionsProvider(agent, data.detail) ? data.detail : undefined));
      if (!ownDetail) return undefined;
      return `${measuredPrefix(agent)} ${ownDetail}`;
    },
    ...(shownStale.length > 0 ? { note: asOf(oldest, now) } : {}),
  };
}

/** The current time, re-read every minute while a row is stale so "as of 12m ago" keeps aging. */
export function useMinuteClock(usage: AgentTankUsageResponse | null | undefined): number {
  const [now, setNow] = useState(() => Date.now());
  const active = (usage?.stale?.length ?? 0) > 0;
  const resetKey = usage;
  useEffect(() => {
    setNow(Date.now());
    if (!active) return undefined;
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, [active, resetKey]);
  return now;
}
