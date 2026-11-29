package com.ra.speakly

import android.animation.ValueAnimator
import android.content.Context
import android.content.res.ColorStateList
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.graphics.drawable.RippleDrawable
import android.os.Build
import android.text.TextUtils
import android.view.Gravity
import android.view.View
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.view.ViewGroup.LayoutParams.WRAP_CONTENT
import android.view.accessibility.AccessibilityNodeInfo
import android.view.animation.DecelerateInterpolator
import android.widget.Button
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import java.text.BreakIterator
import kotlin.math.roundToInt

internal class IncomingCallView(
    context: Context,
    callerName: String,
    adminCall: Boolean,
    onResponse: (Boolean) -> Unit,
) : ScrollView(context) {
  private val primary = Color.rgb(201, 31, 70)
  private val pressed = Color.rgb(168, 23, 56)
  private val accent = Color.rgb(233, 75, 112)
  private val palePink = Color.rgb(252, 229, 235)
  private val backgroundPink = Color.rgb(255, 245, 246)
  private val textColor = Color.rgb(37, 27, 32)
  private val border = Color.rgb(234, 221, 225)
  private val danger = Color.rgb(185, 28, 28)
  private val compact = resources.configuration.screenHeightDp < 560
  private val pulse = View(context)
  private var animator: ValueAnimator? = null

  init {
    isFillViewport = true
    isVerticalScrollBarEnabled = false
    background = gradient(GradientDrawable.Orientation.TOP_BOTTOM, intArrayOf(palePink, backgroundPink))

    val content = FrameLayout(context).apply { clipChildren = false }
    val card = LinearLayout(context).apply {
      orientation = LinearLayout.VERTICAL
      gravity = Gravity.CENTER_HORIZONTAL
      background = gradient(
          GradientDrawable.Orientation.TOP_BOTTOM,
          intArrayOf(backgroundPink, Color.WHITE),
          radius = 32,
          stroke = border,
      )
      elevation = dp(10).toFloat()
      setPadding(dp(20), dp(if (compact) 20 else 30), dp(20), dp(if (compact) 20 else 28))
      addView(statusPill())
      addView(portrait(callerName), LinearLayout.LayoutParams(
          dp(if (compact) 100 else 128), dp(if (compact) 100 else 128),
      ).apply { topMargin = dp(if (compact) 12 else 20) })
      addView(label(callerName, if (compact) 26f else 30f, textColor).apply {
        maxLines = 2
        ellipsize = TextUtils.TruncateAt.END
        ViewCompat.setAccessibilityHeading(this, true)
      }, fullWidth(top = if (compact) 6 else 10))
      if (adminCall) {
        addView(label(context.getString(R.string.verified_speakly_member), 14f, Color.rgb(19, 101, 91)).apply {
          background = solid(Color.rgb(231, 247, 241), radius = 18, stroke = Color.rgb(178, 218, 207))
          setPadding(dp(12), dp(7), dp(12), dp(7))
        }, LinearLayout.LayoutParams(WRAP_CONTENT, WRAP_CONTENT).apply { topMargin = dp(10) })
        addView(label(context.getString(R.string.support_call_no_earnings), 12f, textColor), fullWidth(top = 5))
      }
      addView(actions(onResponse), fullWidth(top = if (compact) 18 else 26))
    }
    val cardWidth = (resources.configuration.screenWidthDp - 40).coerceIn(160, 420)
    content.addView(card, FrameLayout.LayoutParams(dp(cardWidth), WRAP_CONTENT, Gravity.CENTER))
    addView(content, LayoutParams(MATCH_PARENT, WRAP_CONTENT))
    ViewCompat.setOnApplyWindowInsetsListener(this) { view, insets ->
      val safeArea = insets.getInsets(
          WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout(),
      )
      view.setPadding(
          safeArea.left, safeArea.top + dp(20), safeArea.right, safeArea.bottom + dp(20),
      )
      insets
    }
  }

  private fun statusPill() = LinearLayout(context).apply {
    orientation = LinearLayout.HORIZONTAL
    gravity = Gravity.CENTER
    background = solid(Color.WHITE, radius = 24, stroke = border)
    setPadding(dp(13), dp(8), dp(13), dp(8))
    addView(icon(R.drawable.ic_call_accept, pressed), LinearLayout.LayoutParams(dp(14), dp(14)))
    addView(label(context.getString(R.string.incoming_voice_call), 13f, pressed),
        LinearLayout.LayoutParams(WRAP_CONTENT, WRAP_CONTENT).apply { marginStart = dp(7) })
  }

  private fun portrait(callerName: String) = FrameLayout(context).apply {
    clipChildren = false
    importantForAccessibility = IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS
    val size = if (compact) 80 else 102
    pulse.background = solid(Color.TRANSPARENT, radius = size, stroke = accent)
    pulse.alpha = 0f
    addView(pulse, FrameLayout.LayoutParams(dp(size + 8), dp(size + 8), Gravity.CENTER))
    addView(FrameLayout(context).apply {
      background = gradient(
          GradientDrawable.Orientation.TL_BR, intArrayOf(accent, pressed), radius = size,
      )
      elevation = dp(4).toFloat()
      addView(label(initials(callerName), if (compact) 30f else 38f, pressed).apply {
        background = solid(palePink, radius = size, stroke = Color.WHITE)
        maxLines = 1
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
          setAutoSizeTextTypeUniformWithConfiguration(
              18, 38, 1, android.util.TypedValue.COMPLEX_UNIT_SP,
          )
        }
      }, FrameLayout.LayoutParams(dp(size - 10), dp(size - 10), Gravity.CENTER))
    }, FrameLayout.LayoutParams(dp(size), dp(size), Gravity.CENTER))
  }

  private fun actions(onResponse: (Boolean) -> Unit) = LinearLayout(context).apply {
    val stack = resources.configuration.screenWidthDp < 330 ||
        resources.configuration.fontScale >= 1.4f
    orientation = if (stack) LinearLayout.VERTICAL else LinearLayout.HORIZONTAL
    addView(actionButton(R.string.incoming_call_decline, false, onResponse),
        if (stack) fullWidth() else LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f))
    addView(actionButton(R.string.incoming_call_accept, true, onResponse),
        if (stack) fullWidth(top = 10) else LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f).apply {
          marginStart = dp(10)
        })
  }

  private fun actionButton(labelId: Int, answer: Boolean, onResponse: (Boolean) -> Unit) =
      LinearLayout(context).apply {
        val foreground = if (answer) Color.WHITE else danger
        val title = context.getString(labelId)
        val fill = if (answer) {
          gradient(GradientDrawable.Orientation.LEFT_RIGHT, intArrayOf(primary, pressed), radius = 18)
        } else {
          solid(Color.rgb(253, 236, 236), radius = 18, stroke = border)
        }
        val rippleColor = if (answer) 0x30FFFFFF else 0x20B91C1C
        background = RippleDrawable(ColorStateList.valueOf(rippleColor), fill, null)
        minimumHeight = dp(56)
        gravity = Gravity.CENTER
        setPadding(dp(10), dp(10), dp(10), dp(10))
        isFocusable = true
        contentDescription = title
        accessibilityDelegate = object : View.AccessibilityDelegate() {
          override fun onInitializeAccessibilityNodeInfo(host: View, info: AccessibilityNodeInfo) {
            super.onInitializeAccessibilityNodeInfo(host, info)
            info.className = Button::class.java.name
          }
        }
        val iconId = if (answer) R.drawable.ic_call_accept else R.drawable.ic_call_reject
        addView(icon(iconId, foreground), LinearLayout.LayoutParams(dp(20), dp(20)))
        addView(label(title, 16f, foreground).apply {
          importantForAccessibility = IMPORTANT_FOR_ACCESSIBILITY_NO
        }, LinearLayout.LayoutParams(WRAP_CONTENT, WRAP_CONTENT).apply { marginStart = dp(7) })
        setOnClickListener { onResponse(answer) }
      }

  private fun icon(resource: Int, tint: Int) = ImageView(context).apply {
    setImageResource(resource)
    setColorFilter(tint)
    importantForAccessibility = IMPORTANT_FOR_ACCESSIBILITY_NO
  }

  private fun label(value: String, size: Float, color: Int) = TextView(context).apply {
    text = value
    textSize = size
    setTextColor(color)
    typeface = Typeface.create("sans-serif", Typeface.BOLD)
    gravity = Gravity.CENTER
  }

  private fun initials(name: String): String =
      name.trim().split(Regex("\\s+")).filter(String::isNotEmpty).take(2).joinToString("") { word ->
        val characters = BreakIterator.getCharacterInstance().apply { setText(word) }
        word.substring(0, characters.next()).uppercase()
      }.ifEmpty { "?" }

  private fun solid(color: Int, radius: Int, stroke: Int? = null) =
      gradient(GradientDrawable.Orientation.TOP_BOTTOM, intArrayOf(color, color), radius, stroke)

  private fun gradient(
      direction: GradientDrawable.Orientation,
      colors: IntArray,
      radius: Int = 0,
      stroke: Int? = null,
  ) = GradientDrawable(direction, colors).apply {
    cornerRadius = dp(radius).toFloat()
    stroke?.let { setStroke(dp(1), it) }
  }

  private fun fullWidth(top: Int = 0) =
      LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply { topMargin = dp(top) }

  private fun dp(value: Int) = (value * resources.displayMetrics.density).roundToInt()

  override fun onAttachedToWindow() {
    super.onAttachedToWindow()
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && !ValueAnimator.areAnimatorsEnabled()) return
    animator = ValueAnimator.ofFloat(0f, 1f).apply {
      duration = 1650
      repeatCount = ValueAnimator.INFINITE
      interpolator = DecelerateInterpolator()
      addUpdateListener {
        val progress = it.animatedValue as Float
        pulse.alpha = 0.65f * (1f - progress)
        pulse.scaleX = 1f + 0.2f * progress
        pulse.scaleY = pulse.scaleX
      }
      start()
    }
  }

  override fun onDetachedFromWindow() {
    animator?.cancel()
    animator = null
    super.onDetachedFromWindow()
  }
}
