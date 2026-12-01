# Call earnings

Verified calls charge the caller's per-minute rate prorated to elapsed call time. At hangup, the backend settles the final partial interval and credits the host at their configured rate for the same duration. The default host rate is ₹1 per minute. Wallet amounts are rounded to the nearest paise. Promotional wallet credit can pay for calls.

The call close API applies earnings immediately. Signed Agora leave and channel destroy callbacks can also close the call. Earnings use the wallet debit records and do not require RTC attendance records or a settlement job.

## Firebase deployment

`apiV2`, `agoraRtcEvents`, and `recordMissedCallHistory` run in the `speakly-next` codebase in `recent-chat-7fd34`. Older builds still call the original `api` function in the default codebase. Run the following from `firebase-backend/functions` to deploy the call functions for the next release.

```sh
npm run deploy:verified-calls -- --project recent-chat-7fd34
```

The updated mobile app uses `apiV2`. While verified calls are disabled, it requests legacy Agora tokens and joins a `call_<callId>` channel. The RTC receiver skips those channels. The new API uses the Firebase runtime service account and expects clients to sign in through OTP verification.

## Agora RTC webhook

Verified calls use the Live Broadcasting profile with both participants publishing audio as broadcasters. In the Agora Console, subscribe to broadcaster leave (`104`) and channel destroy (`102`). The receiver also accepts audience leave (`106`) and communication leave (`108`). Both test devices need a build that uses the same channel profile.

```text
https://us-central1-recent-chat-7fd34.cloudfunctions.net/agoraRtcEvents
```

The current signing secret is set as `AGORA_RTC_WEBHOOK_SECRET` in `functions/src/secrets.ts`. Run the Agora Console health check against the deployed receiver. The receiver validates `Agora-Signature-V2` against the raw JSON and returns a JSON acknowledgement. With server-billed calls disabled, it acknowledges signed callbacks.

After updating the signing secret, deploy the standalone receiver from `firebase-backend` with `firebase deploy --only functions:speakly-next:agoraRtcEvents --project <project-id>`. The alternate `apiV2` route uses the configuration from its own most recent deployment.

### Agora health check returns 590

In the Agora Console, select the notification region nearest Firebase `us-central1`, then run the check again. Compare the exact attempt time with the `agoraRtcEvents` execution logs. A `401` in Firebase points to signature verification. If the function starts, check how long it takes to return HTTP 200. If there is no invocation at that time, try the existing `https://us-central1-recent-chat-7fd34.cloudfunctions.net/apiV2/agora/rtc-events` route with the same signing secret. If neither endpoint shows an invocation, send Agora Support the attempt timestamp with timezone, selected region, receiving URL, and error code. [Agora webhook health check](https://docs.agora.io/en/realtime-media/rtc/build/optimize-and-operate/receive-notifications#enable-notifications)

## Check a call manually

1. Use updated builds on both devices and place a call. At ₹5 per minute for the caller and ₹1 per minute for the host, a 30-second call should charge ₹2.50 and credit ₹0.50.
2. Hang up on either device and confirm the peer exits the call. Agora callbacks can be found with the Firebase log filter `jsonPayload.message="Agora RTC callback" AND jsonPayload.callId="<callId>"`.
3. Check for `Call earnings credited from recorded charges` and confirm the host earnings entry at `speakly/users/<hostUid>/expertEarnings/verifiedCreditedCalls/<callId>`. Both users can see the charged call in their call history.
