import { randomInt } from 'node:crypto';
import { RtcRole, RtcTokenBuilder } from 'agora-token';
import type { Request, Response } from 'express';
import { authenticatedUid } from './expertCompensation.js';
import {
  LEGACY_AGORA_APP_CERTIFICATE,
  LEGACY_AGORA_APP_ID,
} from './secrets.js';

const LEGACY_TOKEN_TTL_SECONDS = 24 * 60 * 60;

export const generateLegacyAgoraTokens = async (
  req: Request,
  res: Response,
) => {
  const uid = await authenticatedUid(req).catch(() => null);
  if (!uid) {
    return res
      .status(401)
      .json({ success: false, message: 'Sign in required' });
  }

  const requestedChannel = String(req.body?.channelName || '').trim();
  const channelName = requestedChannel || 'voice_tamil';
  if (
    !/^[a-z0-9_-]{1,64}$/i.test(channelName) ||
    channelName.toLowerCase().startsWith('verified_')
  ) {
    return res
      .status(403)
      .json({ success: false, message: 'Call access denied' });
  }

  const maleUid = randomInt(1, 2_147_483_647);
  let femaleUid = randomInt(1, 2_147_483_647);
  while (femaleUid === maleUid) femaleUid = randomInt(1, 2_147_483_647);
  const makeToken = (rtcUid: number) => ({
    uid: rtcUid,
    token: RtcTokenBuilder.buildTokenWithUid(
      LEGACY_AGORA_APP_ID,
      LEGACY_AGORA_APP_CERTIFICATE,
      channelName,
      rtcUid,
      RtcRole.PUBLISHER,
      LEGACY_TOKEN_TTL_SECONDS,
      LEGACY_TOKEN_TTL_SECONDS,
    ),
  });

  return res.set('Cache-Control', 'no-store').json({
    success: true,
    appId: LEGACY_AGORA_APP_ID,
    channelName,
    expiresAt: Math.floor(Date.now() / 1000) + LEGACY_TOKEN_TTL_SECONDS,
    male: makeToken(maleUid),
    female: makeToken(femaleUid),
  });
};
