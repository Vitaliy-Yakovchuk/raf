import { activeRafCost, measureRafCost } from './raf-cost-runtime.ts';
import { recordLaunchStage } from './launch-timeline.ts';
import type { NativeIdentity } from './agy-session-start.ts';
import { hasValidNativeIdentity, sameProcessOwnership } from './process-identity.ts';
import { spawn } from 'node:child_process';
import { flushCompileCache } from 'node:module';
import { nodeHelperEnvironment } from './node-helper-environment.ts';
import { promises as fs } from 'node:fs';
import { createServer, createConnection, type Socket } from 'node:net';
import { randomUUID } from 'node:crypto';
import { dirname, isAbsolute, join } from 'node:path';
import { rafSocketRoot } from './raf-temporary-socket.ts';
import { createAgentReportWatcher } from './agent-report.ts';
import type { AdapterCommand, AdapterSelection } from './agent-adapters.ts';
import type { AgentReportExit, AgentReportPorts, AgentReportRequest, AgentReportResult } from './agent-report.ts';
import type { ProcessIdentity } from './session-state.ts';
import { commandFailure, failureContext, redactDiagnostic } from './cli-contract.ts';

export interface LaunchWrapperRequest extends AgentReportRequest {
  readonly statePath: string;
  readonly cwd: string;
  readonly tmuxSession: string;
  readonly selection: AdapterSelection;
  readonly brief: string;
  readonly readinessTimeoutMs: number;
}
export type LaunchReadiness =
  | { state: 'starting' }
  | { state: 'ready'; runnerSessionId: string | null; nativeIdentity?: NativeIdentity }
  | { state: 'auth_required' | 'permission_required' | 'unknown_screen' | 'timeout' | 'exited'; reason: string };
export type LaunchOwnership =
  | { state: 'owned'; identity: ProcessIdentity; processKind: 'agent' | 'runner-owned' }
  | { state: 'mismatch' | 'unknown' | 'exited'; reason: string };
export interface LaunchHandshake {
  readonly runId: string;
  readonly address: string;
  readonly reportPath: string;
  readonly identity: ProcessIdentity;
  readonly warnings?: readonly string[];
}
export interface LaunchWrapperPorts {
  readonly transport: {
    startWithoutInput(request: LaunchWrapperRequest, reportPath: string): Promise<void>;
    waitReady(timeoutMs: number): Promise<LaunchReadiness>;
    lastScreen?(): Promise<string | undefined>;
    ownership(): Promise<LaunchOwnership>;
    deliver(brief: string): Promise<void>;
    waitExit(): Promise<AgentReportExit>;
    stop(identity: ProcessIdentity): Promise<void>;
  };
  readonly report: Omit<AgentReportPorts, 'process' | 'result'>;
  readonly lifecycle: {
    started(handshake: LaunchHandshake): Promise<void>;
    acceptReport(result: AgentReportResult): Promise<void>;
    finish(handshake: LaunchHandshake, exit: AgentReportExit): Promise<void>;
    failed(runId: string, reason: string, recoverable: boolean, beforeSession: boolean): Promise<void>;
  };
  handshake(handshake: LaunchHandshake): Promise<void>;
}
export interface PersistentWrapperOptions {
  readonly workerCommand: AdapterCommand;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
}
export interface PersistentWrapperLaunch extends LaunchHandshake {
  readonly wrapperPid: number;
}
export type PersistentWrapperFailure = Error & { readonly wrapper: { terminate(): Promise<void> } };
const validIdentity = (identity: ProcessIdentity, request: LaunchWrapperRequest): boolean =>
  identity !== null && typeof identity === 'object' && Number.isSafeInteger(identity.pid) && identity.pid > 0 &&
  typeof identity.startedAt === 'string' && identity.startedAt.trim().length > 0 &&
  identity.runner === request.selection.runner && hasValidNativeIdentity(identity) &&
  (identity.nativeIdentity === undefined || !!identity.evidence?.machineId && !!identity.evidence?.bootId && !!identity.evidence?.tmuxSocket && !!identity.evidence?.tmuxPane && identity.evidence?.cwd === request.cwd && isAbsolute(identity.evidence?.executable ?? '')) &&
  identity.tmuxSession === request.tmuxSession && identity.evidence !== null && typeof identity.evidence === 'object' &&
  Object.keys(identity.evidence).length > 0 && Object.values(identity.evidence).every(value => typeof value === 'string' && value.length > 0) &&
  (identity.evidence.runId === request.runId || identity.evidence.runId === undefined && identity.nativeIdentity !== undefined && identity.evidence.cwd === request.cwd && isAbsolute(identity.evidence.executable ?? '') && !!identity.evidence.tmuxSocket && !!identity.evidence.tmuxPane) && typeof identity.evidence.command === 'string' && identity.evidence.command.trim().length > 0;

const sameIdentity = sameProcessOwnership;

async function within<T>(operation: Promise<T>, timeoutMs: number, stage: string): Promise<T> {
  const timer = setTimeout(() => process.stderr.write(`Warning: ${stage} still pending after ${timeoutMs} ms; waiting\n`), timeoutMs);
  try { return await operation; }
  finally { clearTimeout(timer); }
}

function withAccompanyingFailure(primary: unknown, cleanup: unknown): Error {
  const describe = (value: unknown) => value instanceof Error ? value.message : String(value);
  const secondary = failureContext(cleanup);
  const message = `${describe(primary)}; accompanying cleanup failure: ${secondary ? secondary.code + ': ' : ''}${describe(cleanup)}`;
  const context = failureContext(primary);
  return context ? commandFailure({ ...context, message, reason: message }) : new Error(message);
}

export async function runLaunchWrapper(request: LaunchWrapperRequest, ports: LaunchWrapperPorts): Promise<void> {
  if (!Number.isFinite(request.readinessTimeoutMs) || request.readinessTimeoutMs <= 0) throw new Error('Runner readiness timeout must be positive');
  let watcher: Awaited<ReturnType<typeof createAgentReportWatcher>> | undefined;
  let identity: ProcessIdentity | undefined;
  let attempted = false;
  let sessionCreated = false;
  let ended = false;
  let preservedScreen: { path: string; text: string } | undefined;
  const writePreservedScreen = async () => {
    if (!preservedScreen) return;
    await fs.mkdir(dirname(preservedScreen.path), { recursive: true, mode: 0o700 });
    await fs.writeFile(preservedScreen.path, preservedScreen.text, { mode: 0o600 });
  };
  const preserveLastScreen = async (): Promise<string> => {
    try {
      const raw = await ports.transport.lastScreen?.();
      if (typeof raw === 'string') {
        const text = String(redactDiagnostic(raw));
        preservedScreen = { path: join(request.tmpRoot, '.last-screens', request.runId, 'last-screen.txt'), text };
        await writePreservedScreen();
        return `; lastScreen ${preservedScreen.path}`;
      }
    } catch (capture) {
      return `; last screen unavailable: ${String(redactDiagnostic(capture instanceof Error ? capture.message : String(capture)))}`;
    }
    return '';
  };
  try {
    watcher = await createAgentReportWatcher(request, {
      ...ports.report,
      process: { onExit: () => () => {} },
      result: result => ports.lifecycle.acceptReport(result),
    });
    attempted = true;
    recordLaunchStage(request, 'tmux-spawn-start');
    await measureRafCost('preparation', () => ports.transport.startWithoutInput(request, watcher!.path));
    recordLaunchStage(request, 'tmux-spawn-end');
    activeRafCost()?.stage('runner-wait');
    recordLaunchStage(request, 'readiness-start');
    const readiness = await within(ports.transport.waitReady(request.readinessTimeoutMs), request.readinessTimeoutMs, 'Runner readiness');
    recordLaunchStage(request, 'readiness-end');
    let screenNote = '';
    if (readiness.state === 'unknown_screen' || readiness.state === 'auth_required' || readiness.state === 'permission_required') {
      screenNote = await preserveLastScreen();
    }
    if (readiness.state !== 'ready') throw new Error(`Runner readiness ${readiness.state}: ${'reason' in readiness ? readiness.reason : 'runner has not become ready'}${screenNote}`);
    sessionCreated = true;
    const ownership = await measureRafCost('runner-observation', () => ports.transport.ownership());
    if (ownership.state !== 'owned') throw new Error(`Runner ownership ${ownership.state}: ${ownership.reason}`);
    if (!['agent', 'runner-owned'].includes(ownership.processKind) || !validIdentity(ownership.identity, request) || !(ownership.identity.runnerSessionId === readiness.runnerSessionId || request.selection.runner === 'agy' && ownership.identity.nativeIdentity !== undefined && readiness.runnerSessionId === null && readiness.nativeIdentity?.state === 'pending' && readiness.nativeIdentity.id === null && !!readiness.nativeIdentity.reason?.trim())) throw new Error('Runner identity does not match the ready native session and launch');
    identity = structuredClone(ownership.identity);
    const handshake: LaunchHandshake = { runId: request.runId, address: request.address, reportPath: watcher.path, identity };
    recordLaunchStage(request, 'delivery-start');
    try { await measureRafCost('delivery', () => ports.transport.deliver(request.brief)); }
    catch (error) {
      const note = await preserveLastScreen();
      const message = `${error instanceof Error ? error.message : String(error)}${note}`;
      const context = failureContext(error);
      throw context ? commandFailure({ ...context, message, reason: message }) : new Error(message);
    }
    recordLaunchStage(request, 'delivery-end');
    const deliveredOwner = await ports.transport.ownership();
    if (deliveredOwner.state === 'owned') {
      if (!validIdentity(deliveredOwner.identity, request) || !sameIdentity(identity, deliveredOwner.identity)) throw new Error('Runner ownership changed during delivery');
      identity = structuredClone(deliveredOwner.identity);
      Object.assign(handshake, { identity });
    } else if (deliveredOwner.state !== 'exited') throw new Error('Runner ownership unavailable after delivery');
    recordLaunchStage(request, 'lifecycle-start');
    await ports.lifecycle.started(handshake);
    recordLaunchStage(request, 'lifecycle-end');
    recordLaunchStage(request, 'handshake-start');
    await ports.handshake(handshake);
    const exit = await ports.transport.waitExit();
    activeRafCost()?.stage('completion');
    ended = true;
    await watcher.finish(exit);
    await ports.lifecycle.finish(handshake, exit);
    await watcher.dispose();
  } catch (error) {
    let failure = error;
    let recoverable = attempted;
    try {
      if (recoverable && !ended) {
        try {
          const ownership = await ports.transport.ownership();
          if (ownership.state === 'exited') recoverable = false;
          else if (ownership.state === 'owned' && validIdentity(ownership.identity, request) && ['agent', 'runner-owned'].includes(ownership.processKind) && (!identity || sameIdentity(identity, ownership.identity))) {
            await ports.transport.stop(ownership.identity);
            await within(ports.transport.waitExit(), request.readinessTimeoutMs, 'Owned runner stop confirmation');
            recoverable = false;
          }
        } catch (cleanup) { failure = withAccompanyingFailure(failure, cleanup); }
      }
      try { await ports.lifecycle.failed(request.runId, failure instanceof Error ? failure.message : String(failure), recoverable, !sessionCreated); }
      catch (cleanup) { throw withAccompanyingFailure(failure, cleanup); }
      if (!recoverable) await watcher?.dispose();
      throw failure;
    } finally {
      if (preservedScreen) {
        try { await writePreservedScreen(); }
        catch (restore) { throw withAccompanyingFailure(failure, restore); }
      }
    }
  }
}

export async function launchPersistentWrapper(request: LaunchWrapperRequest, options: PersistentWrapperOptions): Promise<PersistentWrapperLaunch> {
  if (!isAbsolute(request.statePath) || !isAbsolute(request.cwd) || !isAbsolute(request.tmpRoot) || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(request.runId) || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(request.address)) throw new Error('Wrapper requires absolute state, cwd, tmp paths and valid run/address identities');
  if (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0) throw new Error('Wrapper handshake timeout must be positive');
  const root = rafSocketRoot();
  await fs.mkdir(root, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error; });
  const owner = await fs.lstat(root);
  if (!owner.isDirectory() || owner.uid !== process.getuid?.() || (owner.mode & 0o077) !== 0) throw new Error('Wrapper socket root must be private and owned');
  const directory = await fs.mkdtemp(join(root, 'rw-'));
  await fs.chmod(directory, 0o700);
  const socketPath = join(directory, 'h.sock');
  const directoryIdentity = await fs.lstat(directory);
  const requestPath = join(directory, 'request.json');
  const nonce = randomUUID();
  const sockets = new Set<Socket>();
  const server = createServer();
  let child: ReturnType<typeof spawn> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let settled = false;
  let detachAbort: (() => void) | undefined;
  const runDirectory = join(request.tmpRoot, request.runId);
  let log: Awaited<ReturnType<typeof fs.open>> | undefined;
  const workerOutput = async () => {
    if (!log) return '';
    const { size } = await log.stat();
    const length = Math.min(size, 16384);
    const { buffer, bytesRead } = await log.read(Buffer.alloc(length), 0, length, size - length);
    return buffer.subarray(0, bytesRead).toString('utf8');
  };
  try {
    await fs.mkdir(runDirectory, { recursive: true, mode: 0o700 });
    log = await fs.open(join(runDirectory, 'worker.log'), 'a+', 0o600);
    await fs.writeFile(requestPath, JSON.stringify(request), { mode: 0o600, flag: 'wx' });
    await fs.writeFile(requestPath + '.peer', JSON.stringify({ parentPid: process.pid, nonce }), { mode: 0o600, flag: 'wx' });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(socketPath, () => { server.off('error', reject); resolve(); });
    });
    await fs.chmod(socketPath, 0o600);
    return await new Promise<PersistentWrapperLaunch>((resolve, reject) => {
      const terminate = async () => {
        const owned = child;
        if (!owned?.pid || owned.exitCode !== null || owned.signalCode !== null) return;
        owned.ref();
        const exited = new Promise<void>(resolve => owned.once('exit', () => resolve()));
        try { process.kill(-owned.pid, 'SIGKILL'); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
        await exited;
      };
      const fail = (error: unknown) => {
        if (settled) return;
        settled = true;
        void workerOutput().catch(() => '').then(output => reject(Object.assign(new Error(`Wrapper launch ${request.runId} failed: ${String(error)}${output.trim() ? `; worker: ${output.slice(-4096).trim()}` : ''}; verify runner readiness and recover this run before retrying`), { wrapper: { terminate } })));
      };
      server.on('error', fail);
      server.on('connection', socket => {
        sockets.add(socket);
        socket.on('error', () => {});
        socket.on('close', () => sockets.delete(socket));
        let buffer = '';
        socket.on('data', data => {
          if (settled) return;
          buffer += data.toString();
          const end = buffer.indexOf('\n');
          if (end < 0) return;
          try {
            const handshake = JSON.parse(buffer.slice(0, end)) as LaunchHandshake & { wrapperPeer?: { pid: number; nonce: string } };
            if (handshake.wrapperPeer && (handshake.wrapperPeer.pid !== child?.pid || handshake.wrapperPeer.nonce !== nonce)) throw new Error('Wrapper handshake peer mismatch');
            if (handshake.runId !== request.runId || handshake.address !== request.address || handshake.reportPath !== join(request.tmpRoot, request.runId, `${request.address}.json`) || !validIdentity(handshake.identity, request)) throw new Error('Handshake does not match the requested run, report path or verified runner identity');
            process.kill(handshake.identity.pid, 0);
            if (!child?.pid || child.exitCode !== null || child.signalCode !== null) throw new Error('Wrapper exited before handshake');
            settled = true;
            recordLaunchStage(request, 'handshake-received');
            resolve({ ...handshake, wrapperPid: child.pid });
          } catch (error) { fail(error); }
        });
      });
      const onAbort = () => {
        if (settled) return;
        void terminate().then(() => { if (!settled) fail(new Error('Launch client interrupted')); }).catch(error => { if (!settled) fail(error); });
      };
      if (options.signal?.aborted) {
        fail(new Error('Launch client interrupted'));
        return;
      }
      const command = options.workerCommand;
      const environment = nodeHelperEnvironment(command.environment ?? process.env);
      flushCompileCache();
      child = spawn(command.executable, [...command.args], {
        cwd: command.cwd ?? request.cwd,
        detached: true,
        stdio: [command.stdin === undefined ? 'ignore' : 'pipe', log!.fd, log!.fd],
        env: { ...environment, RAF_WRAPPER_REQUEST_PATH: requestPath, RAF_WRAPPER_HANDSHAKE_SOCKET: socketPath },
      });
      child.once('error', fail);
      child.once('exit', (code, signal) => fail(`Worker exited before readiness: code=${code}, signal=${signal}`));
      if (command.stdin !== undefined) {
        child.stdin!.on('error', fail);
        child.stdin!.end(command.stdin);
      }
      child.unref();
      if (options.signal) {
        detachAbort = () => options.signal?.removeEventListener('abort', onAbort);
        if (options.signal.aborted) onAbort();
        else options.signal.addEventListener('abort', onAbort);
      }
      timer = setTimeout(() => process.stderr.write(`Warning: wrapper ${request.runId} readiness handshake still pending after ${options.timeoutMs} ms; waiting\n`), options.timeoutMs);
    });
  } finally {
    detachAbort?.();
    if (timer) clearTimeout(timer);
    for (const socket of sockets) socket.destroy();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await log?.close();
    const current = await fs.lstat(directory);
    if (!current.isDirectory() || current.dev !== directoryIdentity.dev || current.ino !== directoryIdentity.ino) throw new Error('Wrapper IPC cleanup identity mismatch');
    await fs.rm(directory, { recursive: true, force: true });
  }
}

export async function consumeWrapperRequest(): Promise<{ request: LaunchWrapperRequest; handshake(handshake: LaunchHandshake): Promise<void> }> {
  const requestPath = process.env.RAF_WRAPPER_REQUEST_PATH;
  const socketPath = process.env.RAF_WRAPPER_HANDSHAKE_SOCKET;
  if (!requestPath || !socketPath || !isAbsolute(requestPath) || !isAbsolute(socketPath) || join(requestPath, '..') !== join(socketPath, '..')) throw new Error('Private wrapper request and handshake socket required');
  const [requestStat, socketStat, directoryStat] = await Promise.all([fs.lstat(requestPath), fs.lstat(socketPath), fs.lstat(join(requestPath, '..'))]);
  if (!requestStat.isFile() || !socketStat.isSocket() || !directoryStat.isDirectory() || [requestStat, socketStat, directoryStat].some(stat => stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0)) throw new Error('Wrapper IPC must be private and owned by the current user');
  const value = JSON.parse(await fs.readFile(requestPath, 'utf8'));
  const peerPath = requestPath + '.peer';
  const peerStat = await fs.lstat(peerPath);
  if (!peerStat.isFile() || peerStat.uid !== process.getuid?.() || (peerStat.mode & 0o077) !== 0) throw new Error('Wrapper bootstrap peer must be private');
  const peer = JSON.parse(await fs.readFile(peerPath, 'utf8'));
  if (!peer || peer.parentPid !== process.ppid || typeof peer.nonce !== 'string' || !peer.nonce) throw new Error('Wrapper bootstrap does not belong to this parent invocation');
  const request = value as LaunchWrapperRequest;
  if (!isAbsolute(request.statePath) || !isAbsolute(request.cwd) || !isAbsolute(request.tmpRoot) || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(request.runId) || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(request.address) || !/^[A-Za-z0-9_-]+$/.test(request.tmuxSession) || !request.assignment || !request.selection || typeof request.brief !== 'string' || !request.brief.trim() || !Number.isFinite(request.readinessTimeoutMs) || request.readinessTimeoutMs <= 0) throw new Error('Invalid wrapper request');
  const socket = createConnection(socketPath);
  await new Promise<void>((resolve, reject) => { socket.once('connect', resolve); socket.once('error', reject); });
  let sent = false;
  return { request, handshake: async handshake => {
    if (sent || handshake.runId !== request.runId || handshake.address !== request.address || !validIdentity(handshake.identity, request)) throw new Error('Invalid or duplicate worker handshake');
    sent = true;
    await new Promise<void>((resolve, reject) => { socket.once('error', reject); socket.end(JSON.stringify({ ...handshake, wrapperPeer: { pid: process.pid, nonce: peer.nonce } }) + '\n', () => resolve()); });
  } };
}
