import { stopAgoraCall, waitForAgoraTeardown } from '../src/utils/agoraCallTeardown';

function createEngine(leaveResult = 0) {
  const listeners = new Set<() => void>();
  return {
    addListener: jest.fn((_event: string, listener: () => void) => {
      listeners.add(listener);
    }),
    removeListener: jest.fn((_event: string, listener?: () => void) => {
      if (listener) listeners.delete(listener);
    }),
    leaveChannel: jest.fn(() => leaveResult),
    release: jest.fn(),
    confirmLeave: () => listeners.forEach(listener => listener()),
  };
}

test('waits for Agora to confirm the leave before releasing the engine', async () => {
  const engine = createEngine();

  stopAgoraCall(engine);
  expect(engine.leaveChannel).toHaveBeenCalledTimes(1);
  expect(engine.release).not.toHaveBeenCalled();

  engine.confirmLeave();
  await waitForAgoraTeardown();

  expect(engine.removeListener).toHaveBeenCalledWith('onLeaveChannel', expect.any(Function));
  expect(engine.release).toHaveBeenCalledTimes(1);
});

test('releases the engine after the leave confirmation times out', async () => {
  jest.useFakeTimers();
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    const engine = createEngine();

    stopAgoraCall(engine);
    jest.runOnlyPendingTimers();
    await waitForAgoraTeardown();

    engine.confirmLeave();
    expect(engine.release).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalled();
  } finally {
    warn.mockRestore();
    jest.useRealTimers();
  }
});

test('releases the engine when the SDK rejects the leave request', async () => {
  const engine = createEngine(-7);

  stopAgoraCall(engine);
  await waitForAgoraTeardown();

  expect(engine.release).toHaveBeenCalledTimes(1);
});
