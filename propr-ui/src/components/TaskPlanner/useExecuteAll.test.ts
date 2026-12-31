import { renderHook } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import type { PlanIssue } from '../../api/planIssuesApi';
import { useExecuteAll } from './useExecuteAll';

it('starts the pending issue when the other issue was skipped', () => {
  const issues = [{ issue_number: 1, status: 'skipped' }, { issue_number: 2, status: 'pending' }] as PlanIssue[];
  const handleImplementIssue = vi.fn();
  const handleQueueRemaining = vi.fn();
  const { result } = renderHook(() => useExecuteAll({
    issues, executionIntent: { canExecute: true, issue: issues[1] }, isReadOnly: false,
    isSavingExecutionSettings: false, implementingIssue: null, queueingRemaining: false,
    handleImplementIssue, handleQueueRemaining,
  }));
  result.current.handleExecuteAll();
  expect(handleImplementIssue).toHaveBeenCalledWith(2, undefined);
  expect(handleQueueRemaining).not.toHaveBeenCalled();
});
