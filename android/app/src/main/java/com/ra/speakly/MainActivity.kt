package com.ra.speakly

import android.app.ActivityManager
import android.content.Intent
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.view.WindowManager
import com.swmansion.rnscreens.fragment.restoration.RNScreensFragmentFactory


import com.facebook.react.ReactActivity
import com.facebook.react.ReactActivityDelegate
import com.facebook.react.defaults.DefaultNewArchitectureEntryPoint.fabricEnabled
import com.facebook.react.defaults.DefaultReactActivityDelegate

class MainActivity : ReactActivity() {
  private val handler = Handler(Looper.getMainLooper())
  private val callWindowTimeout = Runnable { showCallOverLockScreen(false) }
  private var lockScreenCallId: String? = null
  companion object {
    @Volatile
    var isResumed = false
      private set
  }

  /**
   * Returns the name of the main component registered from JavaScript. This is used to schedule
   * rendering of the component.
   */
  override fun getMainComponentName(): String = "Speakly"

  override fun onCreate(savedInstanceState: Bundle?) {
    supportFragmentManager.fragmentFactory = RNScreensFragmentFactory()
    handleCallIntent(intent)
    super.onCreate(savedInstanceState)
  }

  override fun onNewIntent(intent: Intent) {
    super.onNewIntent(intent)
    setIntent(intent)
    if (intent.action == Intent.ACTION_MAIN && intent.hasCategory(Intent.CATEGORY_LAUNCHER)) {
      restoreLauncherTaskInRecents()
    }
    if (handleCallIntent(intent)) {
      (application as MainApplication).reactHost.currentReactContext
          ?.emitDeviceEvent("SpeaklyAcceptedNotificationCall")
    }
  }

  override fun onResume() {
    super.onResume()
    isResumed = true
  }

  override fun onPause() {
    isResumed = false
    super.onPause()
  }

  private fun handleCallIntent(intent: Intent?): Boolean {
    if (intent?.action != IncomingCallNotifications.ANSWERED) return false
    val pending = IncomingCallNotifications.pendingAnswer(this) ?: return false
    if (pending.callId != intent.getStringExtra("callId")) return false
    lockScreenCallId = pending.callId
    showCallOverLockScreen(true)
    handler.removeCallbacks(callWindowTimeout)
    handler.postDelayed(callWindowTimeout, 60_000)
    return true
  }

  fun retainCallWindow(callId: String) {
    if (lockScreenCallId == callId) handler.removeCallbacks(callWindowTimeout)
  }

  @Suppress("DEPRECATION")
  private fun restoreLauncherTaskInRecents() {
    val manager = getSystemService(ActivityManager::class.java)
    for (task in manager.appTasks) {
      val info = task.taskInfo
      val id = if (Build.VERSION.SDK_INT >= 29) info.taskId else info.id
      if (id == taskId && (info.baseIntent.flags and Intent.FLAG_ACTIVITY_EXCLUDE_FROM_RECENTS) != 0) {
        task.setExcludeFromRecents(false)
        return
      }
    }
  }

  @Suppress("DEPRECATION")
  fun showCallOverLockScreen(show: Boolean) {
    if (!show) {
      lockScreenCallId = null
      handler.removeCallbacks(callWindowTimeout)
    }
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1) {
      setShowWhenLocked(show)
      setTurnScreenOn(show)
    } else {
      val flags = WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED or
          WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON
      if (show) window.addFlags(flags) else window.clearFlags(flags)
    }
  }

  override fun onDestroy() {
    handler.removeCallbacks(callWindowTimeout)
    super.onDestroy()
  }

  /**
   * Returns the instance of the [ReactActivityDelegate]. We use [DefaultReactActivityDelegate]
   * which allows you to enable New Architecture with a single boolean flags [fabricEnabled]
   */
  override fun createReactActivityDelegate(): ReactActivityDelegate =
      DefaultReactActivityDelegate(this, mainComponentName, fabricEnabled)
}
