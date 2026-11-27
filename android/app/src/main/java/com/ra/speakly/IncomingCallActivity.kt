package com.ra.speakly

import android.app.Activity
import android.app.KeyguardManager
import android.content.Intent
import android.content.res.ColorStateList
import android.graphics.Color
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.view.Gravity
import android.view.WindowManager
import android.widget.Button
import android.widget.LinearLayout
import android.widget.TextView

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
        setContentView(callView(incoming))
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

  private fun callView(incoming: IncomingCall): LinearLayout {
    return LinearLayout(this).apply {
      orientation = LinearLayout.VERTICAL
      gravity = Gravity.CENTER
      setBackgroundColor(Color.rgb(39, 19, 35))
      setPadding(dp(24), dp(32), dp(24), dp(32))
      addView(label("Incoming voice call", 18f))
      addView(label(incoming.callerName, 32f), LinearLayout.LayoutParams(
          LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT,
      ).apply { topMargin = dp(12) })
      addView(LinearLayout(context).apply {
        gravity = Gravity.CENTER
        addView(actionButton("Decline", Color.rgb(175, 45, 80)) {
          respond(incoming, answer = false)
        })
        addView(actionButton("Answer", Color.rgb(20, 112, 79)) {
          respond(incoming, answer = true)
        }, LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT,
        ).apply { marginStart = dp(16) })
      }, LinearLayout.LayoutParams(
          LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT,
      ).apply { topMargin = dp(40) })
    }
  }

  private fun label(value: String, size: Float) = TextView(this).apply {
    text = value
    textSize = size
    gravity = Gravity.CENTER
    setTextColor(Color.WHITE)
  }

  private fun actionButton(value: String, color: Int, action: () -> Unit) = Button(this).apply {
    text = value
    isAllCaps = false
    minimumHeight = dp(52)
    backgroundTintList = ColorStateList.valueOf(color)
    setTextColor(Color.WHITE)
    setOnClickListener { action() }
  }

  private fun dp(value: Int) = (value * resources.displayMetrics.density).toInt()

  override fun onDestroy() {
    handler.removeCallbacks(closeWhenResolved)
    super.onDestroy()
  }
}
