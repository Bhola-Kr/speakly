import * as admin from 'firebase-admin';
import { logger } from 'firebase-functions';

function readToken(value: any): string {
  const token = typeof value === 'string' ? value : value?.token;
  return typeof token === 'string' ? token.trim() : '';
}

export async function sendIncomingCallToDevices(
  user: admin.database.Reference,
  message: Omit<admin.messaging.TokenMessage, 'token'>,
  expiresAt: number,
) {
  const attempted = new Set<string>();
  // Retry once with fresh registrations if a device refreshed its token
  // while Firebase was rejecting the previous one.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const [legacy, devices] = await Promise.all([
      user.child('fcmTokens').once('value'),
      user.child('callPushDevices').once('value'),
    ]);
    const registrations = new Map<string, admin.database.Reference[]>();
    const addRegistration = (snapshot: admin.database.DataSnapshot) => {
      const token = readToken(snapshot.val());
      if (!token || attempted.has(token)) return;
      const refs = registrations.get(token) ?? [];
      refs.push(snapshot.ref);
      registrations.set(token, refs);
    };
    addRegistration(legacy);
    devices.forEach(addRegistration);
    if (!registrations.size) return false;

    const ttl = expiresAt - Date.now();
    if (ttl <= 0) return false;
    const results = await Promise.all(
      Array.from(registrations, async ([token, refs]) => {
        attempted.add(token);
        try {
          await admin.messaging().send({
            ...message,
            token,
            android: { ...message.android, ttl },
          });
          return { sent: true, invalid: false };
        } catch (error) {
          const code = (error as { code?: string } | null)?.code;
          const invalid =
            code === 'messaging/registration-token-not-registered' ||
            code === 'messaging/invalid-registration-token';
          if (invalid) {
            const cleanup = await Promise.allSettled(
              refs.map(ref => ref.transaction(current => {
                const rejected = { invalidToken: token, invalidatedAt: Date.now() };
                // A cold transaction first sees null. Only replace the same
                // registration when the server supplies the current value.
                if (current === null) return null;
                if (readToken(current) === token) return rejected;
                return undefined;
              })),
            );
            if (cleanup.some(result => result.status === 'rejected')) {
              logger.warn('Unable to remove an invalid call push registration');
            }
          } else {
            logger.warn('Incoming call push rejected', { code });
          }
          return { sent: false, invalid };
        }
      }),
    );
    if (results.some(result => result.sent)) return true;
    if (!results.some(result => result.invalid)) return false;
  }
  return false;
}
