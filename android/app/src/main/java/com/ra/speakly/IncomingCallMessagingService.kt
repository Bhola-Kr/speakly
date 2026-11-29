package com.ra.speakly

import android.content.Context
import android.content.Intent
import com.google.firebase.messaging.RemoteMessage
import io.invertase.firebase.messaging.ReactNativeFirebaseMessagingReceiver
import io.invertase.firebase.messaging.ReactNativeFirebaseMessagingService

class IncomingCallMessagingReceiver : ReactNativeFirebaseMessagingReceiver() {
  override fun onReceive(context: Context, intent: Intent) {
    // Firebase's native service handles calls without starting a headless React task.
    if (intent.getStringExtra("type") != "incoming_call") super.onReceive(context, intent)
  }
}

class IncomingCallMessagingService : ReactNativeFirebaseMessagingService() {
  override fun onMessageReceived(message: RemoteMessage) {
    val data = message.data
    if (data["type"] != "incoming_call") return
    val call = IncomingCall.create(
        data["callId"],
        data["femaleUid"],
        data["callerName"],
        data["expiresAt"]?.toLongOrNull() ?: (message.sentTime + IncomingCall.RING_MS),
        data["adminCall"] == "true",
    ) ?: return
    IncomingCallNotifications.show(this, call)
  }
}
