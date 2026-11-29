package com.ra.speakly

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.content.Context
import android.content.Intent
import android.media.AudioAttributes
import android.media.Ringtone
import android.media.RingtoneManager
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.LifecycleEventListener
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod

class CallNotificationModule(
    private val reactContext: ReactApplicationContext,
) : ReactContextBaseJavaModule(reactContext) {
  companion object {
    const val CHANNEL_ID = "speakly_incoming_calls_v4"
    private const val RINGTONE_TIMEOUT_MS = 50_000L
  }

  private var incomingRingtone: Ringtone? = null
  private val mainHandler = Handler(Looper.getMainLooper())
  private val ringtoneTimeout = Runnable { stopRingtone() }
  private var fullScreenSettingsPromise: Promise? = null
  private var leftForFullScreenSettings = false
  private val settingsListener = object : LifecycleEventListener {
    override fun onHostPause() {
      leftForFullScreenSettings = fullScreenSettingsPromise != null
    }

    override fun onHostResume() {
      if (leftForFullScreenSettings) settleFullScreenSettings(hasFullScreenCallAccess())
    }

    override fun onHostDestroy() {
      settleFullScreenSettings(false)
    }
  }

  private fun settleFullScreenSettings(granted: Boolean) {
    leftForFullScreenSettings = false
    val promise = fullScreenSettingsPromise
    fullScreenSettingsPromise = null
    promise?.resolve(granted)
  }

  init {
    reactContext.addLifecycleEventListener(settingsListener)
  }

  override fun getName() = "CallNotification"

  @ReactMethod
  fun showIncomingCall(callId: String, callerName: String, femaleUid: String, expiresAt: Double, promise: Promise) {
    val call = IncomingCall.create(callId, femaleUid, callerName, expiresAt.toLong())
    if (call != null) IncomingCallNotifications.show(reactContext, call)
    promise.resolve(null)
  }

  @ReactMethod
  fun showAdminIncomingCall(callId: String, callerName: String, femaleUid: String, expiresAt: Double, promise: Promise) {
    val call = IncomingCall.create(callId, femaleUid, callerName, expiresAt.toLong(), adminCall = true)
    if (call != null) IncomingCallNotifications.show(reactContext, call)
    promise.resolve(null)
  }

  @ReactMethod
  fun cancelIncomingCall(callId: String, resolved: Boolean, promise: Promise) {
    IncomingCallNotifications.dismiss(reactContext, callId, resolved)
    promise.resolve(null)
  }

  @ReactMethod
  fun getPendingCallAction(promise: Promise) {
    val answer = IncomingCallNotifications.pendingAnswer(reactContext)
    promise.resolve(answer?.let {
      Arguments.createMap().apply {
        putString("callId", it.callId)
        putString("femaleUid", it.hostUid)
        putString("action", "accept-call")
        putString("answerId", it.answerId)
        putDouble("expiresAt", it.expiresAt.toDouble())
      }
    })
  }

  @ReactMethod
  fun awaitNativeCallAnswer(callId: String, promise: Promise) {
    val waiting = IncomingCallNotifications.awaitAnswer(callId) { snapshot ->
      val result = Arguments.createMap()
      @Suppress("UNCHECKED_CAST")
      val room = snapshot?.value as? Map<String, Any?>
      if (room != null) result.putMap("room", Arguments.makeNativeMap(room))
      promise.resolve(result)
    }
    if (!waiting) promise.resolve(null)
  }

  @ReactMethod
  fun clearPendingCallAction(callId: String, promise: Promise) {
    IncomingCallNotifications.clearAnswer(reactContext, callId)
    promise.resolve(null)
  }

  @ReactMethod
  fun dismissCallWindow() {
    val activity = reactContext.currentActivity as? MainActivity ?: return
    activity.runOnUiThread { activity.showCallOverLockScreen(false) }
  }

  @ReactMethod
  fun retainCallWindow(callId: String) {
    val activity = reactContext.currentActivity as? MainActivity ?: return
    activity.runOnUiThread { activity.retainCallWindow(callId) }
  }

  @ReactMethod
  fun prepareIncomingCallChannel(promise: Promise) {
    try {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
        val manager =
            reactContext.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        if (manager.getNotificationChannel(CHANNEL_ID) == null) {
          val channel =
              NotificationChannel(
                      CHANNEL_ID,
                      "Incoming voice calls",
                      NotificationManager.IMPORTANCE_HIGH,
                  )
                  .apply {
                    description = "Rings when a learner starts a voice call with you"
                    enableVibration(true)
                    vibrationPattern = longArrayOf(300, 500, 300, 500)
                    lockscreenVisibility = Notification.VISIBILITY_PUBLIC
                    setSound(
                        null,
                        AudioAttributes.Builder()
                            .setUsage(AudioAttributes.USAGE_NOTIFICATION_RINGTONE)
                            .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                            .build(),
                    )
                  }
          manager.createNotificationChannel(channel)
        }
      }
      promise.resolve(true)
    } catch (error: Exception) {
      promise.reject("CALL_CHANNEL_ERROR", error)
    }
  }

  @ReactMethod
  fun startIncomingCallRingtone(promise: Promise) {
    try {
      if (incomingRingtone?.isPlaying == true) {
        promise.resolve(true)
        return
      }
      val ringtoneUri: Uri? = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE)
      if (ringtoneUri == null) {
        promise.resolve(false)
        return
      }
      incomingRingtone = RingtoneManager.getRingtone(reactContext, ringtoneUri)
      incomingRingtone?.apply {
        audioAttributes =
            AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_NOTIFICATION_RINGTONE)
                .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                .build()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) isLooping = true
        play()
      }
      mainHandler.removeCallbacks(ringtoneTimeout)
      mainHandler.postDelayed(ringtoneTimeout, RINGTONE_TIMEOUT_MS)
      promise.resolve(incomingRingtone != null)
    } catch (error: Exception) {
      promise.reject("CALL_RINGTONE_ERROR", error)
    }
  }

  @ReactMethod
  fun stopIncomingCallRingtone(promise: Promise) {
    try {
      stopRingtone()
      promise.resolve(true)
    } catch (error: Exception) {
      promise.reject("CALL_RINGTONE_STOP_ERROR", error)
    }
  }

  private fun stopRingtone() {
    mainHandler.removeCallbacks(ringtoneTimeout)
    incomingRingtone?.stop()
    incomingRingtone = null
  }

  @ReactMethod
  fun canUseFullScreenIntent(promise: Promise) = promise.resolve(hasFullScreenCallAccess())

  private fun hasFullScreenCallAccess() =
      Build.VERSION.SDK_INT < 34 ||
          reactContext.getSystemService(NotificationManager::class.java).canUseFullScreenIntent()

  @ReactMethod
  fun openFullScreenIntentSettings(promise: Promise) {
    if (hasFullScreenCallAccess()) {
      promise.resolve(true)
      return
    }
    val activity = reactContext.currentActivity
    if (activity == null) {
      promise.reject("CALL_PERMISSION_SETTINGS_ERROR", "Open the app to allow full-screen calls.")
      return
    }
    activity.runOnUiThread {
      if (fullScreenSettingsPromise != null) {
        promise.reject("CALL_PERMISSION_SETTINGS_ERROR", "Full-screen call settings are already open.")
        return@runOnUiThread
      }
      fullScreenSettingsPromise = promise
      try {
        val intent = Intent(
            Settings.ACTION_MANAGE_APP_USE_FULL_SCREEN_INTENT,
            Uri.parse("package:${reactContext.packageName}"),
        )
        activity.startActivity(intent)
      } catch (error: Exception) {
        fullScreenSettingsPromise = null
        promise.reject("CALL_PERMISSION_SETTINGS_ERROR", error)
      }
    }
  }

  override fun invalidate() {
    reactContext.removeLifecycleEventListener(settingsListener)
    settleFullScreenSettings(false)
    super.invalidate()
  }
}
