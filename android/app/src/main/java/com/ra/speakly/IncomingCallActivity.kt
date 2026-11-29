package com.ra.speakly

import android.app.Activity
import android.app.KeyguardManager
import android.content.Intent
import android.graphics.Color
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.view.WindowManager
import androidx.core.view.WindowCompat

class IncomingCallActivity : Activity() {
  private val handler = Handler(Looper.getMainLooper())
  private var call: IncomingCall? = null
  private val closeWhenResolved = object : Runnable {
    override fun run() {
      val active = call
      if (active == null || !IncomingCallNotifications.isRinging(active.id)) {
        finishAndRemoveTask()
      } else {
        handler.postDelayed(this, 300)
      }
    }
  }

  @Suppress("DEPRECATION")
  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1) {
      setShowWhenLocked(true)
      setTurnScreenOn(true)
    } else {
      window.addFlags(
          WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED or
              WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON,
      )
    }
    window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
    WindowCompat.setDecorFitsSystemWindows(window, false)
    window.statusBarColor = Color.TRANSPARENT
    window.navigationBarColor = Color.TRANSPARENT
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
      window.isNavigationBarContrastEnforced = false
    }
    WindowCompat.getInsetsController(window, window.decorView).apply {
      isAppearanceLightStatusBars = true
      isAppearanceLightNavigationBars = true
    }
    handleIntent(intent)
  }

  override fun onNewIntent(intent: Intent) {
    super.onNewIntent(intent)
    setIntent(intent)
    handleIntent(intent)
  }

  private fun handleIntent(intent: Intent) {
    val incoming = IncomingCall.from(intent)
    if (incoming == null || !IncomingCallNotifications.open(this, incoming)) {
      finishAndRemoveTask()
      return
    }
    call = incoming
    when (intent.action) {
      IncomingCallNotifications.ANSWER -> respond(incoming, answer = true)
      IncomingCallNotifications.DECLINE -> respond(incoming, answer = false)
      else -> {
        setContentView(IncomingCallView(this, incoming.callerName, incoming.adminCall) { answer ->
          respond(incoming, answer)
        })
        handler.removeCallbacks(closeWhenResolved)
        handler.post(closeWhenResolved)
      }
    }
  }

  private fun respond(incoming: IncomingCall, answer: Boolean) {
    if (IncomingCallNotifications.respond(this, incoming, answer) && answer) {
      val launch = Intent(this, MainActivity::class.java)
          .setAction(IncomingCallNotifications.ANSWERED)
          .putExtra("callId", incoming.id)
          .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP)
      if (getSystemService(KeyguardManager::class.java).isKeyguardLocked) {
        launch.addFlags(Intent.FLAG_ACTIVITY_EXCLUDE_FROM_RECENTS)
      }
      startActivity(launch)
    }
    finishAndRemoveTask()
  }

  override fun onDestroy() {
    handler.removeCallbacks(closeWhenResolved)
    super.onDestroy()
  }
}
