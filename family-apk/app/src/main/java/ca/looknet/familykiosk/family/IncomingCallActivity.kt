package ca.looknet.familykiosk.family

import android.app.NotificationManager
import android.content.Context
import android.content.Intent
import android.graphics.Color
import android.graphics.Outline
import android.graphics.drawable.GradientDrawable
import android.media.AudioAttributes
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.media.Ringtone
import android.media.RingtoneManager
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.view.Gravity
import android.view.View
import android.view.ViewOutlineProvider
import android.view.WindowInsets
import android.view.WindowInsetsController
import android.view.WindowManager
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView
import androidx.appcompat.app.AppCompatActivity
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import ca.looknet.familykiosk.family.Ui.dp
import ca.looknet.familykiosk.family.Ui.icon
import ca.looknet.familykiosk.family.Ui.text
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch

class IncomingCallActivity : AppCompatActivity() {

    private val handler          = Handler(Looper.getMainLooper())
    // Rang out unanswered: clear the ring notification and leave a missed call.
    private val autoTimeout      = Runnable {
        dismissNotification()
        FcmService.showMissedCall(this, intent.getStringExtra("patient_name") ?: "Someone", intent.getStringExtra("room_name") ?: "")
        finish()
    }
    private var ringtone: Ringtone? = null
    private var audioFocusRequest: AudioFocusRequest? = null
    private val scope            = CoroutineScope(Dispatchers.IO + SupervisorJob())

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        // Keep screen on and show over lock screen
        window.addFlags(
            WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON or
            WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON  or
            WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED
        )

        val patientName = intent.getStringExtra("patient_name") ?: "Someone"
        val roomName    = intent.getStringExtra("room_name")    ?: ""
        val contactName = intent.getStringExtra("contact_name") ?: ""
        val autoAccept  = intent.getBooleanExtra("auto_accept", false)

        buildUI(patientName, roomName, contactName)
        hideSystemUI()

        handler.postDelayed(autoTimeout, 60_000)

        // The call notification rings. Ring here only when notifications are turned off.
        if (!(getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager).areNotificationsEnabled()) playRingtone()

        if (autoAccept) answerCall(roomName, patientName, contactName)
    }

    // The call screen is already open: Answer tapped on the notification, or a newer call.
    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        val sameCall = intent.getStringExtra("room_name") == this.intent.getStringExtra("room_name")
        setIntent(intent)
        if (sameCall && intent.getBooleanExtra("auto_accept", false))
            answerCall(intent.getStringExtra("room_name") ?: "", intent.getStringExtra("patient_name") ?: "Someone", intent.getStringExtra("contact_name") ?: "")
        else if (!sameCall) recreate()
    }

    // Back silences the call, like swiping the banner away: the caller keeps ringing and the call
    // can still be answered from the notification shade. Only Decline declines.
    @Deprecated("Deprecated in Java")
    override fun onBackPressed() {
        FcmService.showIncomingCall(this, intent.getStringExtra("room_name") ?: "", intent.getStringExtra("patient_name") ?: "Someone",
            intent.getStringExtra("contact_name") ?: "", FcmService.Ring.SILENCED)
        finish()
    }

    private fun playRingtone() {
        try {
            val am = getSystemService(Context.AUDIO_SERVICE) as AudioManager
            // Requesting audio focus stops the one-shot ringtone the notification channel
            // already started, so only our looping version plays (no double-ring).
            val req = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT)
                .setAudioAttributes(
                    AudioAttributes.Builder()
                        .setUsage(AudioAttributes.USAGE_NOTIFICATION_RINGTONE)
                        .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                        .build()
                )
                .build()
            audioFocusRequest = req
            am.requestAudioFocus(req)

            val uri = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE)
            ringtone = RingtoneManager.getRingtone(this, uri)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                ringtone?.isLooping = true
            }
            ringtone?.play()
        } catch (e: Exception) {
            e.printStackTrace()
        }
    }

    private fun buildUI(patientName: String, roomName: String, contactName: String) {
        val full = LinearLayout.LayoutParams.MATCH_PARENT
        val wrap = LinearLayout.LayoutParams.WRAP_CONTENT
        val acc  = Ui.accent(getSharedPreferences("app_settings", Context.MODE_PRIVATE).getString("accent_color", "green") ?: "green")
        window.statusBarColor = Ui.BG; window.navigationBarColor = Ui.BG

        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL; gravity = Gravity.CENTER_HORIZONTAL
            setBackgroundColor(Ui.BG); setPadding(dp(28), dp(72), dp(28), dp(48))
        }

        root.addView(LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL
            addView(icon(R.drawable.ic_fk_video, Ui.TEXT2, 18), LinearLayout.LayoutParams(dp(18), dp(18)).apply { marginEnd = dp(8) })
            addView(text("Incoming video call", 16f, Ui.TEXT2, 500))
        })

        // Avatar: patient photo if we have it cached from the home screen, else the initial
        val ring = FrameLayout(this).apply {
            background = Ui.oval(Ui.BG, acc.bg, dp(3)); setPadding(dp(8), dp(8), dp(8), dp(8))
        }
        val initial = text(patientName.firstOrNull()?.uppercaseChar()?.toString() ?: "?", 64f, Ui.TEXT, 700).apply {
            gravity = Gravity.CENTER; background = createAvatarDrawable(patientName)
        }
        val photo = ImageView(this).apply {
            scaleType = ImageView.ScaleType.CENTER_CROP; visibility = View.GONE
            outlineProvider = object : ViewOutlineProvider() {
                override fun getOutline(view: View, outline: Outline) { outline.setOval(0, 0, view.width, view.height) }
            }
            clipToOutline = true
            importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO
        }
        ring.addView(initial, FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT))
        ring.addView(photo,   FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT))
        root.addView(ring, LinearLayout.LayoutParams(dp(184), dp(184)).apply { topMargin = dp(48) })
        loadPhoto(photo, initial)

        root.addView(text(patientName, 40f, Ui.TEXT, 700).apply { gravity = Gravity.CENTER },
            LinearLayout.LayoutParams(full, wrap).apply { topMargin = dp(28) })
        root.addView(text("is calling you from the tablet", 18f, Ui.TEXT2).apply { gravity = Gravity.CENTER },
            LinearLayout.LayoutParams(full, wrap).apply { topMargin = dp(8) })

        root.addView(View(this), LinearLayout.LayoutParams(1, 0, 1f))

        fun callButton(label: String, iconRes: Int, bg: Int, fg: Int, onTap: () -> Unit) = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL; gravity = Gravity.CENTER_HORIZONTAL
            addView(FrameLayout(context).apply {
                background = Ui.oval(bg); isClickable = true; isFocusable = true
                contentDescription = label
                setOnClickListener { isClickable = false; onTap() }
                addView(icon(iconRes, fg, 34), FrameLayout.LayoutParams(dp(34), dp(34), Gravity.CENTER))
            }, LinearLayout.LayoutParams(dp(84), dp(84)))
            addView(text(label, 16f, Ui.TEXT, 600), LinearLayout.LayoutParams(wrap, wrap).apply { topMargin = dp(12) })
        }
        root.addView(LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL; setPadding(dp(12), 0, dp(12), 0)
            addView(callButton("Decline", R.drawable.ic_fk_close, Ui.DECLINE, Color.WHITE) { declineCall() })
            addView(View(context), LinearLayout.LayoutParams(0, 1, 1f))
            addView(callButton("Answer", R.drawable.ic_fk_video, acc.bg, acc.on) { answerCall(roomName, patientName, contactName) })
        }, LinearLayout.LayoutParams(full, wrap))

        val cameraOn = getSharedPreferences("app_settings", Context.MODE_PRIVATE).getBoolean("camera_on_default", true)
        root.addView(text(if (cameraOn) "Camera starts on. You can turn it off in the call." else "Camera starts off. You can turn it on in the call.", 14f, Ui.TEXT3).apply {
            gravity = Gravity.CENTER
        }, LinearLayout.LayoutParams(full, wrap).apply { topMargin = dp(28) })

        setContentView(root)

        // Pad the root so buttons always sit above the navigation bar / gesture handle,
        // even when hideSystemUI() doesn't fully work over a lock screen.
        ViewCompat.setOnApplyWindowInsetsListener(root) { view, insets ->
            val navBottom = insets.getInsets(WindowInsetsCompat.Type.navigationBars()).bottom
            val statusTop = insets.getInsets(WindowInsetsCompat.Type.statusBars()).top
            view.setPadding(dp(28), dp(72) + statusTop, dp(28), dp(48) + navBottom)
            WindowInsetsCompat.CONSUMED
        }
    }

    private fun loadPhoto(photo: ImageView, initial: View) {
        val url = SecurityUtils.getSecurePrefs(this).getString("patient_photo_url", null)
        if (url.isNullOrEmpty()) return
        scope.launch {
            val bmp = runCatching {
                val conn = java.net.URL(url).openConnection() as java.net.HttpURLConnection
                conn.connectTimeout = 5000; conn.readTimeout = 5000; conn.instanceFollowRedirects = false
                try { conn.inputStream.use { android.graphics.BitmapFactory.decodeStream(it) } } finally { conn.disconnect() }
            }.getOrNull() ?: return@launch
            runOnUiThread { photo.setImageBitmap(bmp); photo.visibility = View.VISIBLE; initial.visibility = View.GONE }
        }
    }

    private fun createAvatarDrawable(name: String): android.graphics.drawable.GradientDrawable {
        val colors = listOf(0xFF3B82F6, 0xFF8B5CF6, 0xFF10B981, 0xFFF59E0B, 0xFFEF4444)
        val color  = colors[name.hashCode().and(0x7FFFFFFF) % colors.size]
        return android.graphics.drawable.GradientDrawable().apply {
            shape  = android.graphics.drawable.GradientDrawable.OVAL
            setColor(color.toInt())
        }
    }

    private fun answerCall(roomName: String, patientName: String, contactName: String) {
        handler.removeCallbacks(autoTimeout)
        dismissNotification()
        ringtone?.stop()
        startActivity(
            Intent(this, CallWebViewActivity::class.java).apply {
                putExtra("room_name",    roomName)
                putExtra("patient_name", patientName)
                putExtra("contact_name", contactName)
            }
        )
        finish()
    }

    private fun declineCall() {
        handler.removeCallbacks(autoTimeout)
        dismissNotification()
        ringtone?.stop()
        val roomName = intent.getStringExtra("room_name") ?: ""
        if (roomName.isNotEmpty()) {
            val prefs       = SecurityUtils.getSecurePrefs(this)
            val deviceId    = prefs.getString("device_id",    "") ?: ""
            val deviceToken = prefs.getString("device_token", "") ?: ""
            if (deviceId.isNotEmpty()) {
                scope.launch {
                    runCatching { NetworkClient.api.declineCall(deviceId, deviceToken, DeclineRequest(roomName)) }
                }
            }
        }
        finish()
    }

    companion object {
        private var current: java.lang.ref.WeakReference<IncomingCallActivity>? = null

        /** Called from the call_cancelled push: close the ringing screen if it is for this call. */
        fun cancelIfRinging(roomName: String) {
            val a = current?.get() ?: return
            a.runOnUiThread {
                if (a.intent.getStringExtra("room_name") == roomName && !a.isFinishing) {
                    a.handler.removeCallbacks(a.autoTimeout)
                    a.ringtone?.stop()
                    a.finish()
                }
            }
        }
    }

    private fun dismissNotification() {
        (getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager)
            .cancel(FcmService.CALL_NOTIF_ID)
    }

    private fun hideSystemUI() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            window.insetsController?.let {
                it.hide(WindowInsets.Type.systemBars())
                it.systemBarsBehavior = WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
            }
        } else {
            @Suppress("DEPRECATION")
            window.decorView.systemUiVisibility = (
                View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY
                or View.SYSTEM_UI_FLAG_FULLSCREEN
                or View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
            )
        }
    }

    override fun onResume() {
        super.onResume()
        current = java.lang.ref.WeakReference(this)
    }

    override fun onDestroy() {
        if (current?.get() === this) current = null
        super.onDestroy()
        handler.removeCallbacks(autoTimeout)
        ringtone?.stop()
        audioFocusRequest?.let {
            (getSystemService(Context.AUDIO_SERVICE) as AudioManager).abandonAudioFocusRequest(it)
        }
        scope.cancel()
    }
}
