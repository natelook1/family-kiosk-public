package ca.looknet.familykiosk.family

import android.app.NotificationManager
import android.content.Context
import android.content.Intent
import android.content.res.ColorStateList
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.net.Uri
import android.os.Build
import android.os.PowerManager
import android.provider.Settings
import android.view.Gravity
import android.view.View
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView

/** Shared look for the family app's native screens (2026-12 redesign). */
object Ui {
    val BG       = Color.parseColor("#0B0F14")
    val CARD     = Color.parseColor("#121821")
    val SURFACE  = Color.parseColor("#161C24")
    val DIVIDER  = Color.parseColor("#1F2733")
    val BORDER   = Color.parseColor("#2A3341")
    val TEXT     = Color.parseColor("#F5F7FA")
    val TEXT2    = Color.parseColor("#A3ACB9")
    val TEXT3    = Color.parseColor("#8B95A3")
    val OK       = Color.parseColor("#4ADE80")
    val OK_BG    = Color.parseColor("#12261A")
    val OK_TEXT  = Color.parseColor("#86EFAC")
    val WARN     = Color.parseColor("#FBBF24")
    val WARN_BG  = Color.parseColor("#2A1F0E")
    val WARN_TEXT = Color.parseColor("#FCD34D")
    val MISS_BG  = Color.parseColor("#2A1A12")
    val MISS     = Color.parseColor("#FDBA74")
    val DANGER   = Color.parseColor("#F87171")
    val DECLINE  = Color.parseColor("#DC2626")

    data class Accent(val bg: Int, val on: Int)
    fun accent(key: String): Accent = when (key) {
        "blue"   -> Accent(Color.parseColor("#3B82F6"), Color.parseColor("#0B1220"))
        "purple" -> Accent(Color.parseColor("#A855F7"), Color.parseColor("#14091F"))
        "orange" -> Accent(Color.parseColor("#F97316"), Color.parseColor("#1F0D02"))
        else     -> Accent(Color.parseColor("#22C55E"), Color.parseColor("#052E16"))
    }
    val ACCENTS = listOf("green" to "#22C55E", "blue" to "#3B82F6", "purple" to "#A855F7", "orange" to "#F97316")

    fun Context.dp(v: Number): Int = (v.toFloat() * resources.displayMetrics.density).toInt()

    fun Context.text(s: CharSequence, size: Float, color: Int = TEXT, weight: Int = 400): TextView =
        TextView(this).apply {
            text = s; textSize = size; setTextColor(color)
            typeface = when {
                weight >= 700 -> Typeface.create("sans-serif", Typeface.BOLD)
                weight >= 600 -> Typeface.create("sans-serif-medium", Typeface.BOLD)
                weight >= 500 -> Typeface.create("sans-serif-medium", Typeface.NORMAL)
                else -> Typeface.create("sans-serif", Typeface.NORMAL)
            }
            includeFontPadding = false
            setLineSpacing(0f, 1.2f)
        }

    fun rounded(color: Int, radiusPx: Int, strokeColor: Int? = null, strokePx: Int = 2) = GradientDrawable().apply {
        shape = GradientDrawable.RECTANGLE; cornerRadius = radiusPx.toFloat(); setColor(color)
        if (strokeColor != null) setStroke(strokePx, strokeColor)
    }

    fun oval(color: Int, strokeColor: Int? = null, strokePx: Int = 0) = GradientDrawable().apply {
        shape = GradientDrawable.OVAL; setColor(color)
        if (strokeColor != null) setStroke(strokePx, strokeColor)
    }

    fun Context.icon(res: Int, tint: Int, sizeDp: Int = 22): ImageView = ImageView(this).apply {
        setImageResource(res); imageTintList = ColorStateList.valueOf(tint)
        layoutParams = LinearLayout.LayoutParams(dp(sizeDp), dp(sizeDp))
        importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO
    }

    /** A rounded card that stacks rows with 1px dividers between them. */
    fun Context.card(rows: List<View>): LinearLayout = LinearLayout(this).apply {
        orientation = LinearLayout.VERTICAL
        background = rounded(CARD, dp(16))
        clipToOutline = true
        rows.forEachIndexed { i, r ->
            if (i > 0) addView(View(context).apply { setBackgroundColor(DIVIDER) }, LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, 1))
            addView(r, LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT))
        }
    }

    fun Context.sectionLabel(s: String): TextView = text(s.uppercase(), 13f, TEXT2, 600).apply {
        letterSpacing = 0.05f; setPadding(dp(4), 0, dp(4), dp(8))
    }

    /** Big filled pill button. */
    fun Context.primaryButton(label: String, iconRes: Int?, acc: Accent, heightDp: Int = 64): LinearLayout =
        LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER
            background = rounded(acc.bg, dp(18)); isClickable = true; isFocusable = true
            minimumHeight = dp(heightDp); contentDescription = label
            if (iconRes != null) addView(icon(iconRes, acc.on, 24), LinearLayout.LayoutParams(dp(24), dp(24)).apply { marginEnd = dp(10) })
            addView(text(label, 19f, acc.on, 700).apply { tag = "label" })
        }

    fun Context.outlineButton(label: String, heightDp: Int = 52): TextView =
        text(label, 16f, TEXT, 600).apply {
            gravity = Gravity.CENTER; minHeight = dp(heightDp)
            background = rounded(Color.TRANSPARENT, dp(16), BORDER, dp(1)); isClickable = true; isFocusable = true
        }

    // ── Call readiness (replaces the three start-up pop-ups) ──────────────────
    data class Check(val label: String, val ok: Boolean, val fixHint: String, val fix: Intent?)

    fun readiness(ctx: Context): List<Check> {
        val pkg = Uri.parse("package:${ctx.packageName}")
        val nm  = ctx.getSystemService(NotificationManager::class.java)
        val pm  = ctx.getSystemService(Context.POWER_SERVICE) as PowerManager
        val fullScreen = Build.VERSION.SDK_INT < Build.VERSION_CODES.UPSIDE_DOWN_CAKE || nm.canUseFullScreenIntent()
        return listOf(
            Check("Calls show on the lock screen", fullScreen, "Allow full-screen calls",
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) Intent(Settings.ACTION_MANAGE_APP_USE_FULL_SCREEN_INTENT, pkg) else null),
            Check("Calls ring when the app is closed", pm.isIgnoringBatteryOptimizations(ctx.packageName), "Turn off battery saver for this app",
                Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, pkg)),
            Check("Notifications are on", nm.areNotificationsEnabled(), "Turn on notifications",
                Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, ctx.packageName)),
            Check("App can install its updates", ctx.packageManager.canRequestPackageInstalls(), "Allow installing updates",
                Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, pkg)),
        )
    }
}
