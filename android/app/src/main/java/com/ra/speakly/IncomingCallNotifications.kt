package com.ra.speakly

import android.app.ActivityOptions
import android.app.KeyguardManager
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Person
import android.content.Context
import android.content.Intent
import android.media.AudioAttributes
import android.media.RingtoneManager
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.util.Log
import com.google.android.gms.tasks.TaskCompletionSource
import com.google.firebase.FirebaseApp
import com.google.firebase.auth.internal.InternalAuthProvider
import com.google.firebase.database.DataSnapshot
import com.google.firebase.database.DatabaseError
import com.google.firebase.database.DatabaseReference
import com.google.firebase.database.FirebaseDatabase
import com.google.firebase.database.MutableData
import com.google.firebase.database.ServerValue
import com.google.firebase.database.Transaction
import com.google.firebase.database.ValueEventListener
import java.util.UUID

internal data class IncomingCall(
    val id: String,
    val hostUid: String,
    val callerName: String,
    val expiresAt: Long,
    val adminCall: Boolean,
) {
  fun putInto(intent: Intent): Intent = intent
      .putExtra("callId", id)
      .putExtra("femaleUid", hostUid)
      .putExtra("callerName", callerName)
      .putExtra("expiresAt", expiresAt)
      .putExtra("adminCall", adminCall)

  companion object {
    const val RING_MS = 50_000L
    private val key = Regex("[A-Za-z0-9_-]{1,128}")

    fun create(id: String?, uid: String?, name: String?, expiry: Long, adminCall: Boolean = false): IncomingCall? {
      if (id == null || uid == null || !key.matches(id) || !key.matches(uid)) return null
      if (expiry <= System.currentTimeMillis()) return null
      return IncomingCall(id, uid, name?.trim()?.take(100).orEmpty().ifBlank { "Unknown caller" }, expiry, adminCall)
    }

    fun from(intent: Intent): IncomingCall? = create(
        intent.getStringExtra("callId"),
        intent.getStringExtra("femaleUid"),
        intent.getStringExtra("callerName"),
        intent.getLongExtra("expiresAt", 0),
        intent.getBooleanExtra("adminCall", false),
    )
  }
}

internal object IncomingCallNotifications {
  const val SHOW = "com.ra.speakly.incoming.SHOW"
  const val ANSWER = "com.ra.speakly.incoming.ANSWER"
  const val DECLINE = "com.ra.speakly.incoming.DECLINE"
  const val ANSWERED = "com.ra.speakly.incoming.ANSWERED"
  private const val CHANNEL = "speakly_incoming_voice_calls"
  private const val MISSED_CHANNEL = "speakly_missed_voice_calls"
  private const val NOTIFICATION_ID = 1
  private const val ACTION_TTL_MS = 60_000L
  private const val ANSWER_TIMEOUT_MS = 12_000L
  private val handler = Handler(Looper.getMainLooper())
  private var ringing: RingingCall? = null
  private var resolvedId: String? = null
  private var accepting: Pair<String, TaskCompletionSource<DataSnapshot?>>? = null

  private class RingingCall(val call: IncomingCall) {
    var room: DatabaseReference? = null
    var listener: ValueEventListener? = null
    var timeout: Runnable? = null
    var confirmedRinging = false

    fun stop() {
      listener?.let { room?.removeEventListener(it) }
      timeout?.let(handler::removeCallbacks)
    }
  }

  private fun manager(context: Context) = context.getSystemService(NotificationManager::class.java)
  private fun signedInUid() = FirebaseApp.getInstance().get(InternalAuthProvider::class.java)?.uid
  private fun accountMatches(call: IncomingCall) = signedInUid() == call.hostUid
  private fun tag(callId: String) = "incoming-call-$callId"
  private fun room(call: IncomingCall) =
      FirebaseDatabase.getInstance().getReference("speakly/rooms").child(call.hostUid)

  @Synchronized
  fun show(context: Context, call: IncomingCall) {
    val keyguard = context.getSystemService(KeyguardManager::class.java)
    if (MainActivity.isResumed && !keyguard.isKeyguardLocked) return
    if (ringing?.call?.id == call.id || !canRing(call)) return
    if (!manager(context).areNotificationsEnabled()) return
    startWatching(context.applicationContext, call)
    try {
      if (post(context, call)) {
        markAlerted(call)
      } else {
        dismiss(context, call.id, resolved = false)
      }
    } catch (error: RuntimeException) {
      Log.w("IncomingCall", "Unable to post incoming call", error)
      dismiss(context, call.id)
    }
  }

  @Synchronized
  fun open(context: Context, call: IncomingCall): Boolean {
    if (!canRing(call)) return false
    if (ringing == null) startWatching(context.applicationContext, call)
    return ringing?.call?.id == call.id
  }

  @Synchronized
  fun isRinging(callId: String) = ringing?.call?.id == callId

  private fun canRing(call: IncomingCall) =
      call.expiresAt > System.currentTimeMillis() && resolvedId != call.id && accountMatches(call)

  private fun markAlerted(call: IncomingCall) {
    room(call).runTransaction(object : Transaction.Handler {
      override fun doTransaction(current: MutableData): Transaction.Result {
        if (current.value == null) return Transaction.success(current)
        if (!accountMatches(call) ||
            current.child("currentCallId").getValue(String::class.java) != call.id ||
            current.child("status").getValue(String::class.java) != "ringing" ||
            current.child("alertedCallId").getValue(String::class.java) == call.id ||
            System.currentTimeMillis() >= call.expiresAt) return Transaction.abort()
        current.child("alertedCallId").value = call.id
        return Transaction.success(current)
      }

      override fun onComplete(error: DatabaseError?, committed: Boolean, snapshot: DataSnapshot?) {
        if (error != null) Log.w("IncomingCall", "Unable to confirm call notification", error.toException())
      }
    }, false)
  }

  private fun startWatching(context: Context, call: IncomingCall) {
    ringing?.let { dismiss(context, it.call.id) }
    val state = RingingCall(call)
    ringing = state
    val timeout = Runnable { finish(context, call.id, timedOut = true) }
    state.timeout = timeout
    handler.postDelayed(timeout, (call.expiresAt - System.currentTimeMillis()).coerceAtLeast(0))

    val listener = object : ValueEventListener {
      override fun onDataChange(snapshot: DataSnapshot) {
        synchronized(this@IncomingCallNotifications) {
          if (ringing !== state) return
          val currentId = snapshot.child("currentCallId").getValue(String::class.java)
          val status = snapshot.child("status").getValue(String::class.java)
          if (currentId == call.id && status in listOf("calling", "ringing")) {
            state.confirmedRinging = true
          } else if (
              state.confirmedRinging || currentId == call.id ||
              (snapshot.child("updatedAt").getValue(Long::class.java) ?: 0) >= call.expiresAt - IncomingCall.RING_MS
          ) {
            val timedOut = status == "men_rejected" &&
                System.currentTimeMillis() >= call.expiresAt - 2000
            finish(context, call.id, timedOut)
          }
        }
      }

      override fun onCancelled(error: DatabaseError) {
        Log.w("IncomingCall", "Unable to watch incoming call room", error.toException())
      }
    }
    state.room = room(call).also {
      state.listener = listener
      it.addValueEventListener(listener)
    }
  }

  @Synchronized
  fun dismiss(context: Context, callId: String, resolved: Boolean = true) {
    ringing?.takeIf { it.call.id == callId }?.let {
      it.stop()
      ringing = null
    }
    if (resolved) resolvedId = callId
    manager(context).cancel(tag(callId), NOTIFICATION_ID)
  }

  @Synchronized
  private fun finish(context: Context, callId: String, timedOut: Boolean) {
    val state = ringing?.takeIf { it.call.id == callId } ?: return
    dismiss(context, callId)
    if (timedOut && state.confirmedRinging) postMissed(context, state.call)
  }

  @Synchronized
  fun respond(context: Context, call: IncomingCall, answer: Boolean): Boolean {
    if (!open(context, call)) return false
    val target = room(call)
    val incomingStatuses = setOf("ringing", "calling")
    if (answer) {
      val answerId = UUID.randomUUID().toString()
      val result = TaskCompletionSource<DataSnapshot?>()
      accepting = call.id to result
      context.getSharedPreferences("incoming_call_action", Context.MODE_PRIVATE)
          .edit()
          .putString("callId", call.id)
          .putString("femaleUid", call.hostUid)
          .putString("answerId", answerId)
          .putLong("createdAt", System.currentTimeMillis())
          .putLong("expiresAt", call.expiresAt)
          .apply()
      val timeout = Runnable { result.trySetResult(null) }
      handler.postDelayed(timeout, ANSWER_TIMEOUT_MS)
      changeRoomStatus(target, call.id, incomingStatuses, "accepted", call.expiresAt, answerId) {
        handler.removeCallbacks(timeout)
        if (!result.trySetResult(it) && it != null) {
          rejectCall(target, call.id, setOf("accepted"))
        }
      }
    } else {
      rejectCall(target, call.id, incomingStatuses)
    }
    dismiss(context, call.id)
    return true
  }

  private fun rejectCall(room: DatabaseReference, callId: String, statuses: Set<String>) {
    changeRoomStatus(room, callId, statuses, "rejected") { snapshot ->
      if (snapshot != null) {
        handler.postDelayed({
          changeRoomStatus(room, callId, setOf("rejected"), "waiting")
        }, 1000)
      }
    }
  }

  private fun changeRoomStatus(
      room: DatabaseReference,
      callId: String,
      statuses: Set<String>,
      status: String,
      expiresAt: Long = Long.MAX_VALUE,
      answerId: String? = null,
      onComplete: (DataSnapshot?) -> Unit = {},
  ) {
    room.runTransaction(object : Transaction.Handler {
      override fun doTransaction(current: MutableData): Transaction.Result {
        // A cold transaction starts with an empty cache before the server responds.
        if (current.value == null) return Transaction.success(current)
        if (signedInUid() != room.key ||
            current.child("currentCallId").getValue(String::class.java) != callId ||
            current.child("status").getValue(String::class.java) !in statuses ||
            System.currentTimeMillis() >= expiresAt) return Transaction.abort()
        current.child("status").value = status
        current.child("answerId").value = answerId
        current.child("updatedAt").value = ServerValue.TIMESTAMP
        if (status == "waiting") {
          current.child("currentCallId").value = ""
          current.child("male").value = null
        }
        return Transaction.success(current)
      }

      override fun onComplete(error: DatabaseError?, committed: Boolean, snapshot: DataSnapshot?) {
        if (error != null) Log.w("IncomingCall", "Unable to update incoming call", error.toException())
        onComplete(snapshot?.takeIf {
          error == null && committed &&
              it.child("currentCallId").getValue(String::class.java) == callId &&
              it.child("status").getValue(String::class.java) == status
        })
      }
    }, false)
  }

  data class PendingAnswer(
      val callId: String,
      val hostUid: String,
      val expiresAt: Long,
      val answerId: String?,
  )

  @Synchronized
  fun pendingAnswer(context: Context): PendingAnswer? {
    val prefs = context.getSharedPreferences("incoming_call_action", Context.MODE_PRIVATE)
    val callId = prefs.getString("callId", null) ?: return null
    if (System.currentTimeMillis() - prefs.getLong("createdAt", 0) > ACTION_TTL_MS) {
      clearAnswer(context, callId)
      return null
    }
    val uid = prefs.getString("femaleUid", null) ?: return null
    if (signedInUid() != uid) return null
    return PendingAnswer(callId, uid, prefs.getLong("expiresAt", 0), prefs.getString("answerId", null))
  }

  @Synchronized
  fun awaitAnswer(callId: String, complete: (DataSnapshot?) -> Unit): Boolean {
    val result = accepting?.takeIf { it.first == callId }?.second ?: return false
    result.task.addOnSuccessListener { complete(it) }
    return true
  }

  @Synchronized
  fun clearAnswer(context: Context, callId: String) {
    val prefs = context.getSharedPreferences("incoming_call_action", Context.MODE_PRIVATE)
    if (prefs.getString("callId", null) == callId) prefs.edit().clear().apply()
    if (accepting?.first == callId) accepting = null
  }

  private fun activityIntent(context: Context, call: IncomingCall, action: String): PendingIntent {
    val intent = call.putInto(Intent(context, IncomingCallActivity::class.java))
        .setAction(action)
        .setData(Uri.parse("speakly://incoming/${call.id}"))
        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or
            Intent.FLAG_ACTIVITY_EXCLUDE_FROM_RECENTS)
    val options = if (Build.VERSION.SDK_INT >= 35) {
      ActivityOptions.makeBasic().setPendingIntentCreatorBackgroundActivityStartMode(
          ActivityOptions.MODE_BACKGROUND_ACTIVITY_START_ALLOWED,
      ).toBundle()
    } else null
    return PendingIntent.getActivity(
        context, 0, intent, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT, options,
    )
  }

  @Suppress("DEPRECATION")
  private fun post(context: Context, call: IncomingCall): Boolean {
    val manager = manager(context)
    val ringtone = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE)
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      val channel = NotificationChannel(CHANNEL, "Incoming voice calls", NotificationManager.IMPORTANCE_HIGH)
      channel.description = "Live incoming calls from learners"
      channel.lockscreenVisibility = Notification.VISIBILITY_PUBLIC
      channel.enableVibration(true)
      channel.setSound(ringtone, AudioAttributes.Builder()
          .setUsage(AudioAttributes.USAGE_NOTIFICATION_RINGTONE)
          .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
          .build())
      manager.createNotificationChannel(channel)
      if (manager.getNotificationChannel(CHANNEL)?.importance == NotificationManager.IMPORTANCE_NONE) {
        return false
      }
    }
    val show = activityIntent(context, call, SHOW)
    val answer = activityIntent(context, call, ANSWER)
    val decline = activityIntent(context, call, DECLINE)
    val builder =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) Notification.Builder(context, CHANNEL)
        else Notification.Builder(context)
    builder.setSmallIcon(R.drawable.ic_notification)
        .setContentTitle(call.callerName)
        .setContentText(if (call.adminCall) context.getString(R.string.verified_speakly_member) else "Incoming voice call")
        .setCategory(Notification.CATEGORY_CALL)
        .setVisibility(Notification.VISIBILITY_PUBLIC)
        .setOngoing(true)
        .setContentIntent(show)
        .setFullScreenIntent(show, true)
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      builder.setTimeoutAfter((call.expiresAt - System.currentTimeMillis()).coerceAtLeast(1))
    } else {
      builder.setPriority(Notification.PRIORITY_MAX).setSound(ringtone)
    }
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
      val caller = Person.Builder().setName(call.callerName).setImportant(true).build()
      builder.setStyle(Notification.CallStyle.forIncomingCall(caller, decline, answer))
    } else {
      builder.addAction(R.drawable.ic_call_reject, "Decline", decline)
          .addAction(R.drawable.ic_call_accept, "Answer", answer)
    }
    val notification = builder.build()
    notification.flags = notification.flags or Notification.FLAG_INSISTENT
    manager.notify(tag(call.id), NOTIFICATION_ID, notification)
    return true
  }

  @Suppress("DEPRECATION")
  private fun postMissed(context: Context, call: IncomingCall) {
    val manager = manager(context)
    val builder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      manager.createNotificationChannel(
          NotificationChannel(MISSED_CHANNEL, "Missed voice calls", NotificationManager.IMPORTANCE_DEFAULT),
      )
      Notification.Builder(context, MISSED_CHANNEL)
    } else Notification.Builder(context)
    val openApp = PendingIntent.getActivity(
        context, 0, Intent(context, MainActivity::class.java),
        PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
    )
    manager.notify("missed-call-${call.id}", NOTIFICATION_ID, builder
        .setSmallIcon(R.drawable.ic_notification)
        .setContentTitle("Missed voice call")
        .setContentText("You missed a call from ${call.callerName}")
        .setAutoCancel(true)
        .setContentIntent(openApp)
        .build())
  }
}
