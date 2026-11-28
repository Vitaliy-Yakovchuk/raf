export function createTestRunInterruption(signals: Pick<NodeJS.Process, 'on' | 'off'> = process) {
  let current: string | null = null;
  const subscribers = new Set<(signal: string) => void>();
  const record = (signal: string) => {
    current ??= signal;
    for (const callback of subscribers) callback(current);
  };
  const interrupt = () => record('SIGINT');
  const terminate = () => record('SIGTERM');
  signals.on('SIGINT', interrupt); signals.on('SIGTERM', terminate);
  return {
    current: () => current,
    subscribe: (callback: (signal: string) => void) => {
      subscribers.add(callback);
      if (current) callback(current);
      return () => { subscribers.delete(callback); };
    },
    close: () => {
      subscribers.clear();
      signals.off('SIGINT', interrupt); signals.off('SIGTERM', terminate);
    },
  };
}
import type { TestRunResult } from './test-runs.ts';

export function interruptedTestRunResult(result: TestRunResult, signal: string | null, hint?: { id: string; text: string }): TestRunResult {
  if (!signal || !result.testKind || result.timedOut) return result;
  const interrupted: TestRunResult = { ...result, outcome: 'interrupted', signal,
    failureKinds: [...new Set<TestRunResult['failureKinds'][number]>([...result.failureKinds, 'interruption'])],
    hintIds: [...result.hintIds], hints: [...result.hints] };
  if (!result.cleanup.complete) {
    interrupted.groupState = 'reconcile'; interrupted.nextAction = 'reconcile';
  } else if (result.testKind === 'integration') {
    interrupted.groupState = 'incomplete'; interrupted.nextAction = 'complete-integration';
  } else {
    if (result.groupState === 'complete') interrupted.groupState = 'idle';
    interrupted.nextAction = 'retry';
  }
  if (hint && !interrupted.hintIds.includes(hint.id)) {
    interrupted.hintIds.push(hint.id); interrupted.hints.push(hint.text);
  }
  return interrupted;
}

