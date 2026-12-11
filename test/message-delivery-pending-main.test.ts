import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deliverCheckedMessage } from '../src/message-delivery.ts';
import type { ProtocolSettings } from '../src/runner-protocols.ts';

const settings = {
  runner: 'claude',
  version: 'fixture',
  navigation: [],
  markers: { ready: ['agent ready'] },
  native: {
    composer: '^❯(?:\\s|$)',
    pendingPaste: { pattern: '^\\[Pasted text #\\d+ \\+(\\d+) lines\\]$', unit: 'newlines' },
    working: '^Working',
    identity: { source: 'session_start' },
  },
  timeouts: { transitionMs: 20, pollMs: 5 },
} as unknown as ProtocolSettings;

test('a submitted main result that stays pending releases the composer after the configured verification budget', async () => {
  const message = '[raf] agent.succeeded worker';
  const idle = 'agent ready\n❯ \nfooter';
  const pending = `agent ready\n❯ ${message}\nfooter`;
  let time = 0;
  let pasted = false;
  let retries = 0;
  let leased = false;

  const result = await deliverCheckedMessage({
    settings,
    finishUnconfirmedAtDeadline: true,
    acquire: async () => {
      assert.equal(leased, false);
      leased = true;
      return { release: async () => { leased = false; } };
    },
    verify: async () => true,
    capture: async () => pasted ? pending : idle,
    paste: async text => {
      assert.equal(text, message);
      pasted = true;
    },
    enter: async () => { retries++; },
    now: () => time,
    delay: async ms => {
      assert.ok(time < settings.timeouts.transitionMs, 'Unaccepted text still occupies the lease after the verification budget');
      time += ms;
    },
  }, message);

  assert.deepEqual(result, { accepted: false, reason: 'Agent acceptance is unconfirmed after bounded delivery verification' });
  assert.equal(retries, 1);
  assert.equal(leased, false);
});

for (const changed of [false, true]) {
  test(changed ? 'main keeps a draft changed just before cancellation' : 'main clears its own unaccepted draft before releasing the composer', async () => {
    const message = '[raf] agent.succeeded worker';
    const nextMessage = '[worker] next message';
    const idle = 'agent ready\n❯ \nfooter';
    const pending = `agent ready\n❯ ${message}\nfooter`;
    const edited = `agent ready\n❯ ${message} edited by owner\nfooter`;
    let screen = idle;
    let time = 0;
    let deadlineReads = 0;
    let cleared = 0;
    let leased = false;
    const ports: Parameters<typeof deliverCheckedMessage>[0] = {
      settings,
      finishUnconfirmedAtDeadline: true,
      acquire: async () => {
        assert.equal(leased, false);
        leased = true;
        return { release: async () => { leased = false; } };
      },
      verify: async () => true,
      capture: async () => {
        if (changed && screen === pending && time >= settings.timeouts.transitionMs && ++deadlineReads === 2) screen = edited;
        return screen;
      },
      paste: async text => { screen = text === message ? pending : `agent ready\nAccepted ${text}\n❯ \nfooter`; },
      enter: async () => {},
      clearUnacceptedDraft: async () => {
        assert.ok(leased);
        assert.equal(screen, pending);
        cleared++;
        screen = idle;
      },
      now: () => time,
      delay: async ms => { time += ms; },
    };

    const result = await deliverCheckedMessage(ports, message);

    assert.equal(result.accepted, false);
    assert.equal(leased, false);
    if (changed) {
      assert.equal(cleared, 0);
      assert.equal(screen, edited);
    } else {
      assert.equal(cleared, 1);
      assert.deepEqual(result, { accepted: false, reason: 'Unaccepted agent message cleared from composer' });
      assert.deepEqual(await deliverCheckedMessage(ports, nextMessage), { accepted: true });
    }
  });
}

for (const replaced of [false, true]) {
  test(replaced ? 'main preserves a replacement paste marker with the same line count' : 'main clears its own collapsed Claude paste marker', async () => {
    const message = '[raf] agent.succeeded worker\nDetails';
    const idle = 'agent ready\n❯ \nfooter';
    const ownPaste = 'agent ready\n❯ [Pasted text #11 +1 lines]\nfooter';
    const otherPaste = 'agent ready\n❯ [Pasted text #12 +1 lines]\nfooter';
    let screen = idle;
    let time = 0;
    let cancellations = 0;

    const result = await deliverCheckedMessage({
      settings,
      finishUnconfirmedAtDeadline: true,
      verify: async () => true,
      capture: async () => screen,
      paste: async (text, beforeEnter) => {
        assert.equal(text, message);
        screen = ownPaste;
        await beforeEnter?.();
        if (replaced) screen = otherPaste;
      },
      enter: async () => {},
      clearUnacceptedDraft: async () => {
        assert.equal(screen, ownPaste);
        cancellations++;
        screen = idle;
      },
      now: () => time,
      delay: async ms => { time += ms; },
    }, message);

    assert.equal(result.accepted, false);
    assert.equal(cancellations, replaced ? 0 : 1);
    assert.equal(screen, replaced ? otherPaste : idle);
  });
}
