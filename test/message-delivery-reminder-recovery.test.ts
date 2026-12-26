import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { deliverCheckedMessage, matchesRecordedDraft, messageComposerReady, type MessageDeliveryPorts } from '../src/message-delivery.ts';
import type { ProtocolSettings } from '../src/runner-protocols.ts';

const protocols: ProtocolSettings[] = JSON.parse(readFileSync(new URL('../../conf/raf.json', import.meta.url), 'utf8')).runnerProtocols;
const settings = protocols.find(protocol => protocol.runner === 'claude')!;
const marker = '[Pasted text #14877 +5 lines]';
const other = '[Pasted text #14878 +5 lines]';
const message = 'one\ntwo\nthree\nfour\nfive\nsix';
const pane = (input: string, header = 'Working…') =>
  `${header}\n❯ ${input}\n${input ? 'paste again to expand' : '⏵⏵ bypass permissions on'}`;

function recipient(input: string, recorded: string | null) {
  let screen = pane(input);
  let now = 0;
  const actions: string[] = [];
  const ports: MessageDeliveryPorts = {
    settings,
    now: () => now,
    delay: async ms => { now += ms; },
    verify: async () => true,
    capture: async () => screen,
    recordedDraft: async () => recorded,
    clearUnacceptedDraft: async () => {
      actions.push('clear');
      screen = pane('');
    },
    paste: async (text, beforeEnter) => {
      actions.push(text);
      screen = recorded = pane(marker);
      await beforeEnter?.();
      actions.push('Enter');
    },
    enter: async () => {
      actions.push('retry');
      screen = pane('', 'Queued');
    },
  };
  return { ports, actions, show: (input: string) => { screen = pane(input); } };
}

test('an interrupted raf paste on working main can be removed before the next reminder', async () => {
  const recorded = pane(marker, 'Earlier…');
  const current = pane(marker);
  assert.equal(messageComposerReady(settings, current), false);
  assert.equal(matchesRecordedDraft(settings, recorded, current), true);
  const { ports, actions } = recipient(marker, recorded);
  const result = await deliverCheckedMessage(ports, message);
  assert.equal(result.accepted, true, result.reason);
  assert.deepEqual(actions, ['clear', message, 'Enter', 'retry']);
});

test('if both Enter attempts fail, raf removes its marker without claiming acceptance', async () => {
  const { ports, actions } = recipient('', null);
  ports.enter = async () => { actions.push('retry'); };
  const result = await deliverCheckedMessage(ports, message);
  assert.equal(result.accepted, false);
  assert.deepEqual(actions, [message, 'Enter', 'retry', 'clear']);
});

test('a different paste of the same size or an added line must not get the Enter retry', async () => {
  for (const replacement of [other, marker + '\nmy note']) {
    const { ports, actions, show } = recipient('', null);
    const paste = ports.paste;
    ports.paste = async (...args) => {
      await paste(...args);
      show(replacement);
    };
    assert.equal((await deliverCheckedMessage(ports, message)).accepted, false);
    assert.deepEqual(actions, [message, 'Enter']);
  }
});

test('a changed or unrecorded composer is left alone on the next delivery', async () => {
  for (const input of ['my note', other, marker + '\nmy note', marker]) {
    const { ports, actions } = recipient(input, input === marker ? null : pane(marker));
    assert.equal((await deliverCheckedMessage(ports, message)).accepted, false);
    assert.deepEqual(actions, []);
  }
});

test('readiness follows the exact recorded marker when the paste hint disappears', async () => {
  const recorded = pane(marker);
  const current = `Working…\n❯ ${marker}`;
  assert.equal(messageComposerReady(settings, current), false);
  assert.equal(matchesRecordedDraft(settings, recorded, current), true);
  assert.equal(matchesRecordedDraft(settings, current, recorded), true);
  assert.equal(matchesRecordedDraft(settings, recorded, current + '\nmy note'), false);
  assert.equal(matchesRecordedDraft(settings, recorded, `Working…\n❯ ${other}`), false);
});

test('a replacement after the tmux snapshot stops the initial Enter', async () => {
  const { ports, actions, show } = recipient('', null);
  const read = ports.recordedDraft!;
  ports.recordedDraft = async () => {
    const snapshot = await read();
    show(other);
    return snapshot;
  };
  assert.equal((await deliverCheckedMessage(ports, message)).accepted, false);
  assert.deepEqual(actions, [message]);
});

test('cleanup rechecks the composer even when the working transcript changes', async () => {
  for (const input of [marker, other, marker + '\nmy note']) {
    const { ports, actions } = recipient(marker, pane(marker));
    const capture = ports.capture;
    let captures = 0;
    ports.capture = async () => {
      captures++;
      if (captures === 2) return pane(input, 'New output\nWorking…');
      return capture();
    };
    const result = await deliverCheckedMessage(ports, message);
    assert.equal(result.accepted, input === marker);
    assert.deepEqual(actions, input === marker ? ['clear', message, 'Enter', 'retry'] : []);
  }
});

test('a paste is submitted when the mode line moves below the prompt', async () => {
  const mode = settings.markers.ready![0];
  const { ports, actions } = recipient('', null);
  let screen = `Message receipts: 0\n${mode}\n❯ `;
  ports.capture = async () => screen;
  ports.recordedDraft = async () => screen;
  ports.paste = async (text, beforeEnter) => {
    actions.push(text);
    screen = `❯ ${marker}\n${mode}`;
    await beforeEnter?.();
    actions.push('Enter');
    screen = `Message receipts: 1\n${mode}\n❯ `;
  };
  const result = await deliverCheckedMessage(ports, message);
  assert.equal(result.accepted, true, result.reason);
  assert.deepEqual(actions, [message, 'Enter']);
});
