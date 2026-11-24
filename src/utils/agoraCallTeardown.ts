import type { IRtcEngine } from 'react-native-agora';

const LEAVE_TIMEOUT_MS = 3000;
type CallEngine = Pick<IRtcEngine, 'leaveChannel' | 'release'> & {
  addListener(event: 'onLeaveChannel', listener: () => void): void;
  removeListener(event: 'onLeaveChannel', listener: () => void): void;
};

let pendingTeardown: Promise<void> | undefined;

export const waitForAgoraTeardown = () => pendingTeardown;

export function stopAgoraCall(engine: CallEngine) {
  // The React Native SDK reuses a single engine across call screens.
  pendingTeardown = releaseAfterLeaving(engine).catch(error => {
    console.warn('Unable to shut down Agora call:', error);
  });
}

async function releaseAfterLeaving(engine: CallEngine) {
  let confirmed!: () => void;
  const leftChannel = new Promise<void>(resolve => {
    confirmed = resolve;
  });
  let timeout: ReturnType<typeof setTimeout> | undefined;

  try {
    engine.addListener('onLeaveChannel', confirmed);
    if (engine.leaveChannel() === 0) {
      const deadline = new Promise<void>(resolve => {
        timeout = setTimeout(() => {
          console.warn('Agora did not confirm leaving the channel in time');
          resolve();
        }, LEAVE_TIMEOUT_MS);
      });
      await Promise.race([leftChannel, deadline]);
    }
  } finally {
    if (timeout !== undefined) clearTimeout(timeout);
    try {
      engine.removeListener('onLeaveChannel', confirmed);
    } finally {
      engine.release();
    }
  }
}
