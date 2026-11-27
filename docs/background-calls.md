# Background voice calls

Android starts `OngoingCallService` after microphone permission is granted and
before joining Agora. The service declares microphone/media playback types,
shows an ongoing notification, and holds a partial wake lock for the call.
Tapping the notification returns to the existing app activity. Ending the call
or unmounting its screen stops the service and releases the wake lock.

Native one-second events drive the call timer and sequential minute billing
while the screen is off. Billing uses the host profile's admin-controlled
per-minute rate, snapshotted when the call starts; missing or invalid rates use
the ₹5/minute default. Locking the phone does not pause charges. Delayed billing
events are processed sequentially.

When a paid call is finalized, its charged amount is credited once to the
expert earnings ledger using the call ID as an idempotency marker. Experts can
request withdrawal of their full available balance; that amount is reserved
until an admin records a manual payment or rejects and restores the request.

The waiting-room background listener ignores call transitions and unfocused
screens. `goOffline` also refuses to clear an accepted or active call using a
Firebase transaction, covering races between lifecycle events and acceptance.
Temporary Agora peer/network interruptions show a reconnecting status rather
than immediately closing the call. A dropped peer gets two minutes to reconnect;
additional minute charges pause during that grace period. An explicit hang-up or terminal Agora failure
still ends it. Audio interruptions retain the Agora session and let the SDK
recover audio when the operating system releases it.

On iOS, the audio background mode is enabled. A cellular call can take priority
over the microphone/audio on either platform.

## Device verification

Rebuild/install the native app on two physical devices. Start a call, press the
power key, and verify both directions of audio for several minutes. Check that
Firebase room status stays active, billing remains at the configured rate, and
unlocking returns to the same call. Repeat with Home/app switching. Verify the
ongoing notification returns to the call and disappears after either side hangs
up. Exercise cellular-call interruptions, a temporary network loss, and denied
microphone permission. No automated test cases are added.

## Navigating during a call

The call session is mounted above the navigation stack. The Call route launches
it, while the header back arrow and Android Back button minimize it. A green
return-to-call bar remains visible across Home, Wallet, Payment, and other screens.
Minimizing only hides the call view; it does not recreate Agora or restart billing.
Payment completion can reset navigation without affecting the call. If the other
participant hangs up during checkout, checkout stays open.

For male callers, the active call shows a one-time vibrating low-balance prompt
when the live wallet balance reaches three minutes of call credit. Choosing Add
minimizes the call and opens Wallet so a recharge pack can be selected. If a
recharge lifts the balance above the threshold, the prompt is armed again for a
later low-balance point in the same call.

The screen stays awake only while the full call view is visible. A second call
is blocked while one is active, and logout requires ending the current call.
App-update and review prompts are deferred while the call exists. Verify a
recharge while talking, minimize/restore repeatedly, and have the peer hang up
during payment.

## Female availability

Female voice-call availability is an account preference rather than socket
presence. Pressing Go Online enables it. Navigating back from Online Room,
navigating elsewhere, locking the screen, closing the app, or losing the
Realtime Database connection does not write an offline status. The app restores
or creates the waiting room after connectivity returns. Only the explicit Go
Offline action disables the preference.

An app-level room listener shows incoming calls while the host is in the app.
The caller requests `/sendCallNotification` after claiming a room. The backend
validates the caller and room, sets a 50-second ringing deadline, and sends a
high-priority, data-only Android FCM message that expires with the call.

Call pushes go to the host’s registered installations. Firebase rejections retire
the rejected token, and app startup, foregrounding, token refresh, and Go Online
sync the current installation. Go Online checks that registration succeeds before
marking the host available. The caller hears ringback after the host app reports
an in-app alert or Android posts the incoming call notification. A foreground host
can still answer from the room listener when push dispatch fails.

On Android, the native messaging service posts an incoming call notification
before React starts. With notifications and full-screen intent access enabled,
the locked device can open an incoming-call screen over the keyguard. The
notification also exposes Answer and Decline when Android chooses heads-up
presentation. Answer starts a guarded Firebase transaction while the app opens,
then hands the committed room directly to the call screen. The lock-screen
window is released when the call ends or is minimized.

On Android, Go Online checks microphone and notification access. On Android 14
and newer, it also waits for the host to allow full-screen calls in Settings.
The ringing activity and a new app task created by answering while locked stay
out of Recents. Opening Speakly from the launcher restores the normal app task
entry.

Check delivery with the host app in the background, swiped out of Recents, and
with its process stopped by the OS. Repeat with the host device locked and the
screen off, then answer from the full-screen view and from the notification.
Also check that a late Answer leaves a canceled call closed, and that disabling
full-screen access leaves the notification actions available. Android Settings
Force stop blocks push delivery until the app is reopened. Swiping from Recents
is a separate case.

iOS uses regular APNs notifications with call actions. A system incoming-call
screen on iOS requires CallKit and VoIP pushes.
