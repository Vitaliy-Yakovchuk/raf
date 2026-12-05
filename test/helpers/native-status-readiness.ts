import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import { redactDeliveryText } from '../../src/delivery-diagnostic.ts';
import { observeRunnerScreen, readNativeComposer, readNativeSessionId, nextRunnerAction, type ProtocolSettings } from '../../src/runner-protocols.ts';

export function nativeStatusReadiness(settings: ProtocolSettings, readyScreen: string, sessionId: string, screenFor: (keys: string[]) => string, afterPoll?: (screen: string) => string) {
  const identity = settings.native!.identity;
  if (identity.source === 'session_start') throw new Error('Expected status command');
  const source = readFileSync(new URL('../../src/production-runtime.ts', import.meta.url), 'utf8');
  const tree = ts.createSourceFile('production-runtime.ts', source, ts.ScriptTarget.Latest, true);
  let readiness: ts.Expression | undefined;
  let protocol: ts.Expression | undefined;
  let lastScreen: ts.Expression | undefined;
  const visit = (node: ts.Node): void => {
    if (ts.isBinaryExpression(node) && node.left.getText(tree) === 'transport.waitReady') readiness = node.right;
    if (ts.isBinaryExpression(node) && node.left.getText(tree) === 'transport.lastScreen') lastScreen = node.right;
    if (ts.isVariableDeclaration(node) && node.name.getText(tree) === 'protocol' && node.initializer) protocol = node.initializer;
    ts.forEachChild(node, visit);
  };
  visit(tree);
  assert.ok(readiness && protocol && lastScreen);
  let pane = readyScreen;
  let inspections = 0;
  const calls: string[][] = [];
  const context = vm.createContext({
    settings,
    native: settings.native,
    availability: { version: settings.version },
    request: { runId: 'native-status', brief: 'Synthetic launch' },
    redactDeliveryText,
    deliveryPhase: 'before_submission',
    deliveryRetried: false,
    observeRunnerScreen,
    nextRunnerAction,
    readNativeSessionId,
    readNativeComposer,
    tools: { current: () => undefined },
    emptyComposer: (screen: string) => readNativeComposer(settings, screen)?.input === '',
    composerInput: (screen: string) => readNativeComposer(settings, screen)?.input,
    nativeId: null as string | null,
    actual: undefined,
    assignedId: sessionId,
    deferred: false,
    identityCommand: identity.command,
    requestedStatus: false,
    submittedStatus: false,
    retriedStatus: false,
    statusSubmissionPending: false,
    statusDeadline: 0,
    dismissed: false,
    statusScreen: '',
    screenReadyRecorded: false,
    nativeIdRecorded: false,
    workspaceTrustDenied: false,
    screen: pane,
    screenCapturedAt: undefined,
    now: () => '2026-11-08T10:30:00.000Z',
    Date,
    process: { stderr: { write: () => true } },
    setTimeout: (callback: () => void, ms: number) => {
      if (ms === settings.timeouts.pollMs) {
        if (afterPoll) pane = afterPoll(pane);
        callback();
      }
      return 1;
    },
    clearTimeout: () => {},
    recordLaunchStage: () => {},
    adapterSession: {},
    adapter: {
      inspect: async () => {
        assert.ok(++inspections <= 8, 'readiness kept polling the synthetic screen');
        return context.nativeProtocol.observe(pane);
      },
    },
    sendKeys: async (keys: string[]) => {
      calls.push([...keys]);
      pane = screenFor(keys);
    },
  });
  const program = ts.transpileModule(
    `globalThis.nativeProtocol = ${protocol.getText(tree)}; globalThis.waitReady = ${readiness.getText(tree)}; globalThis.lastScreen = ${lastScreen.getText(tree)};`,
    { compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext } },
  ).outputText;
  vm.runInContext(program, context);
  return { context, calls };
}
