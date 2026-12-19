package ca.looknet.familykiosk.family

import android.Manifest
import android.animation.ValueAnimator
import android.app.AlertDialog
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.res.ColorStateList
import android.graphics.Color
import android.graphics.Outline
import android.graphics.drawable.GradientDrawable
import android.os.Build
import android.os.Bundle
import android.text.InputType
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.view.ViewOutlineProvider
import android.view.animation.DecelerateInterpolator
import android.view.inputmethod.EditorInfo
import android.widget.*
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.appcompat.widget.SwitchCompat
import androidx.core.content.ContextCompat
import ca.looknet.familykiosk.family.Ui.card
import ca.looknet.familykiosk.family.Ui.dp
import ca.looknet.familykiosk.family.Ui.icon
import ca.looknet.familykiosk.family.Ui.outlineButton
import ca.looknet.familykiosk.family.Ui.primaryButton
import ca.looknet.familykiosk.family.Ui.sectionLabel
import ca.looknet.familykiosk.family.Ui.text
import com.google.firebase.messaging.FirebaseMessaging
import com.journeyapps.barcodescanner.ScanContract
import com.journeyapps.barcodescanner.ScanIntentResult
import com.journeyapps.barcodescanner.ScanOptions
import kotlinx.coroutines.*
import java.text.SimpleDateFormat
import java.util.*

class MainActivity : AppCompatActivity() {

    companion object {
        /** The main screen, if it exists: a call shrunk with Back puts it away too. */
        var current: MainActivity? = null
            private set
    }

    private val scope = CoroutineScope(Dispatchers.Main + SupervisorJob())
    private val api   = NetworkClient.api

    // Persistent state
    private var pairedDeviceId: String? = null
    private var pairedPatientName: String = "Your person"
    private var pendingCallbackId: String? = null
    private var currentJoinUrl: String?   = null
    private var currentPatientPhotoUrl: String? = null
    private var statusPollJob: Job? = null
    private var lastStatus: Triple<Boolean, String?, Long?>? = null  // inCall, joinUrl, lastSeenAt
    private var callWith: String? = null
    private var callStartedAt: Long? = null

    // Settings (stored in plain SharedPreferences — purely UI, not sensitive)
    private val settingsPrefs by lazy { getSharedPreferences("app_settings", Context.MODE_PRIVATE) }
    private var accentColor: String
        get()      = settingsPrefs.getString("accent_color", "green") ?: "green"
        set(value) = settingsPrefs.edit().putString("accent_color", value).apply()
    private var controlsAutoHide: Boolean
        get()      = settingsPrefs.getBoolean("controls_auto_hide", true)
        set(value) = settingsPrefs.edit().putBoolean("controls_auto_hide", value).apply()
    private var cameraOnByDefault: Boolean
        get()      = settingsPrefs.getBoolean("camera_on_default", true)
        set(value) = settingsPrefs.edit().putBoolean("camera_on_default", value).apply()

    // View refs for dynamic updates
    private var callButton:       LinearLayout? = null
    private var callStatusView:   TextView? = null
    private var statusPill:       LinearLayout? = null
    private var statusPillDot:    View? = null
    private var statusPillText:   TextView? = null
    private var onlineDotView:    View? = null
    private var callbackSlot:     FrameLayout? = null
    private var avatarImageView:  ImageView? = null
    private var avatarLetterView: TextView? = null
    private var nameLabel:        TextView? = null
    private var readinessBanner:  View? = null
    private var callHistoryContainer: LinearLayout? = null
    private var callHistorySection:   View? = null
    private var refreshSpinner:   View? = null
    private var togetherButton:   LinearLayout? = null
    private var messagesLine:     TextView? = null
    private var messagesBadge:    TextView? = null

    // Pull-to-refresh
    private var touchStartY = 0f
    private var pullDelta   = 0f
    private val pullThresholdDp = 72f

    private val permLauncher = registerForActivityResult(
        ActivityResultContracts.RequestMultiplePermissions()
    ) { refreshReadinessBanner() }

    // Filled by showPairing() so the scanner result can call pairDevice()
    private var pendingPairCallback: ((token: String) -> Unit)? = null

    private val qrLauncher = registerForActivityResult(ScanContract()) { result: ScanIntentResult ->
        val raw = result.contents ?: return@registerForActivityResult
        val token = if (raw.startsWith("familykiosk://")) {
            android.net.Uri.parse(raw).getQueryParameter("token") ?: raw
        } else raw
        pendingPairCallback?.invoke(token)
    }

    private fun acc() = Ui.accent(accentColor)

    // ── Lifecycle ─────────────────────────────────────────────────────────────

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        current = this
        window.statusBarColor = Ui.BG
        window.navigationBarColor = Ui.BG
        // Runtime permissions use the system prompt. The settings-page permissions (lock screen,
        // battery, installs) are no longer pop-ups: they show in Settings > Call readiness and as a
        // banner on the home screen when one is missing.
        requestPermissionsIfNeeded()
        UpdateManager(this).checkAndUpdate()
        schedulePeriodicUpdateCheck()

        val deepLinkToken = intent?.data
            ?.takeIf { it.scheme == "familykiosk" && it.host == "pair" }
            ?.getQueryParameter("token")

        if (deepLinkToken != null) { showPairing(prefillToken = deepLinkToken); return }

        val prefs    = SecurityUtils.getSecurePrefs(this)
        val deviceId = prefs.getString("device_id", null)
        if (deviceId != null) {
            refreshFcmTokenAndVersion(deviceId, prefs.getString("device_token", "") ?: "")
            showPairedScreen(
                deviceId       = deviceId,
                patientName    = prefs.getString("patient_name",      null) ?: "Your person",
                patientPhotoUrl = prefs.getString("patient_photo_url", null)
            )
        } else {
            showPairing()
        }
    }

    override fun onResume() {
        super.onResume()
        // On the home screen you are not waiting any more, however you got here (a notification, say)
        WaitingRoom.leave()
        pairedDeviceId?.let { startStatusPoll(it) }
        refreshReadinessBanner()
    }

    override fun onPause() {
        super.onPause()
        statusPollJob?.cancel()
    }

    override fun onDestroy() {
        super.onDestroy()
        if (current === this) current = null
        scope.cancel()
    }

    // ── Permissions ───────────────────────────────────────────────────────────

    private fun requestPermissionsIfNeeded() {
        val needed = mutableListOf<String>()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED)
            needed.add(Manifest.permission.POST_NOTIFICATIONS)
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED)
            needed.add(Manifest.permission.CAMERA)
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED)
            needed.add(Manifest.permission.RECORD_AUDIO)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S &&
            ContextCompat.checkSelfPermission(this, Manifest.permission.BLUETOOTH_CONNECT) != PackageManager.PERMISSION_GRANTED)
            needed.add(Manifest.permission.BLUETOOTH_CONNECT)
        if (needed.isNotEmpty()) permLauncher.launch(needed.toTypedArray())
    }

    private fun refreshReadinessBanner() {
        val banner = readinessBanner ?: return
        banner.visibility = if (Ui.readiness(this).all { it.ok }) View.GONE else View.VISIBLE
    }

    // ── Home screen ───────────────────────────────────────────────────────────

    private fun showPairedScreen(deviceId: String, patientName: String, patientPhotoUrl: String?) {
        pairedDeviceId = deviceId
        pairedPatientName = patientName
        currentPatientPhotoUrl = patientPhotoUrl
        val acc = acc()

        val col = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(20), dp(12), dp(20), dp(32))
        }
        val scroll = ScrollView(this).apply {
            isVerticalScrollBarEnabled = false
            setBackgroundColor(Ui.BG)
            addView(col, FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.WRAP_CONTENT))
        }
        val full = LinearLayout.LayoutParams.MATCH_PARENT
        val wrap = LinearLayout.LayoutParams.WRAP_CONTENT

        // Header
        val header = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL
            minimumHeight = dp(44)
        }
        header.addView(text("Family Kiosk", 15f, Ui.TEXT2, 600), LinearLayout.LayoutParams(0, wrap, 1f))
        header.addView(FrameLayout(this).apply {
            background = Ui.oval(Ui.SURFACE); isClickable = true; isFocusable = true
            contentDescription = "Settings"
            setOnClickListener { showSettings(deviceId) }
            addView(icon(R.drawable.ic_fk_settings, Ui.TEXT, 22), FrameLayout.LayoutParams(dp(22), dp(22), Gravity.CENTER))
        }, LinearLayout.LayoutParams(dp(44), dp(44)))
        col.addView(header, LinearLayout.LayoutParams(full, wrap))

        val spinner = progressSpinner()
        spinner.visibility = View.INVISIBLE
        refreshSpinner = spinner
        col.addView(spinner, LinearLayout.LayoutParams(dp(24), dp(24)).apply { gravity = Gravity.CENTER_HORIZONTAL })

        // Avatar + online dot
        val avatarSize = dp(132)
        val avatarFrame = FrameLayout(this)
        val avatarLetter = text(patientName.firstOrNull()?.uppercaseChar()?.toString() ?: "?", 52f, Ui.TEXT, 700).apply {
            gravity = Gravity.CENTER; background = Ui.oval(Color.parseColor("#1F2733"))
        }
        val avatarImage = ImageView(this).apply {
            scaleType = ImageView.ScaleType.CENTER_CROP; visibility = View.GONE
            outlineProvider = object : ViewOutlineProvider() {
                override fun getOutline(view: View, outline: Outline) { outline.setOval(0, 0, view.width, view.height) }
            }
            clipToOutline = true
            contentDescription = "Photo of $patientName"
        }
        avatarLetterView = avatarLetter; avatarImageView = avatarImage
        avatarFrame.addView(avatarLetter, FrameLayout.LayoutParams(avatarSize, avatarSize))
        avatarFrame.addView(avatarImage,  FrameLayout.LayoutParams(avatarSize, avatarSize))
        val onlineDot = View(this).apply { background = Ui.oval(acc.bg, Ui.BG, dp(4)); visibility = View.GONE }
        onlineDotView = onlineDot
        avatarFrame.addView(onlineDot, FrameLayout.LayoutParams(dp(26), dp(26), Gravity.END or Gravity.BOTTOM).apply {
            marginEnd = dp(4); bottomMargin = dp(4)
        })
        col.addView(avatarFrame, LinearLayout.LayoutParams(avatarSize, avatarSize).apply {
            gravity = Gravity.CENTER_HORIZONTAL; topMargin = dp(8)
        })

        val nameTv = text(patientName, 32f, Ui.TEXT, 700).apply { gravity = Gravity.CENTER }
        nameLabel = nameTv
        col.addView(nameTv, LinearLayout.LayoutParams(full, wrap).apply { topMargin = dp(12) })

        // Status pill
        val pillDot = View(this).apply { background = Ui.oval(Ui.TEXT3) }
        val pillText = text("Checking the tablet…", 15f, Ui.TEXT2, 500)
        val pill = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL
            background = Ui.rounded(Ui.SURFACE, dp(999)); setPadding(dp(14), dp(8), dp(14), dp(8))
            addView(pillDot, LinearLayout.LayoutParams(dp(8), dp(8)).apply { marginEnd = dp(8) })
            addView(pillText)
        }
        statusPill = pill; statusPillDot = pillDot; statusPillText = pillText
        col.addView(pill, LinearLayout.LayoutParams(wrap, wrap).apply { gravity = Gravity.CENTER_HORIZONTAL; topMargin = dp(12) })

        // Readiness banner (only when something would stop calls ringing)
        val banner = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL
            background = Ui.rounded(Ui.WARN_BG, dp(14)); setPadding(dp(14), dp(12), dp(14), dp(12))
            isClickable = true; isFocusable = true; visibility = View.GONE
            setOnClickListener { showSettings(deviceId) }
            addView(icon(R.drawable.ic_fk_alert, Ui.WARN, 22), LinearLayout.LayoutParams(dp(22), dp(22)).apply { marginEnd = dp(10) })
            addView(text("Calls might not ring on this phone", 15f, Ui.WARN_TEXT, 500), LinearLayout.LayoutParams(0, wrap, 1f))
            addView(text("Fix", 15f, Ui.WARN_TEXT, 700))
        }
        readinessBanner = banner
        col.addView(banner, LinearLayout.LayoutParams(full, wrap).apply { topMargin = dp(20) })

        // Call button
        val callBtn = primaryButton("Video call ${patientName}", R.drawable.ic_fk_video, acc)
        callButton = callBtn
        val callStatus = text("", 14f, Ui.TEXT2).apply { gravity = Gravity.CENTER; visibility = View.GONE }
        callStatusView = callStatus
        callBtn.setOnClickListener {
            val joinUrl = currentJoinUrl
            if (CallWebViewActivity.active) {
                // Already in a call, shrunk to the small window: go back to it instead of starting another
                startActivity(Intent(this, CallWebViewActivity::class.java))
            } else if (joinUrl != null) {
                setCallStatus("Joining…", Ui.TEXT2)
                launchCallWebView(joinUrl)
            } else {
                callBtn.isClickable = false
                setCallStatus("Checking…", Ui.TEXT2)
                checkThenCall(deviceId)
            }
        }
        col.addView(callBtn, LinearLayout.LayoutParams(full, dp(64)).apply { topMargin = dp(20) })
        col.addView(callStatus, LinearLayout.LayoutParams(full, wrap).apply { topMargin = dp(8) })

        // Waiting room
        val together = LinearLayout(this).apply {
            gravity = Gravity.CENTER; isClickable = true; isFocusable = true; setPadding(dp(16), 0, dp(16), 0)
            addView(icon(R.drawable.ic_fk_people, Ui.TEXT), LinearLayout.LayoutParams(dp(22), dp(22)).apply { marginEnd = dp(10) })
            addView(text("", 16f, Ui.TEXT, 600).apply { tag = "label"; maxLines = 1; ellipsize = android.text.TextUtils.TruncateAt.END })
            setOnClickListener {
                startActivity(Intent(context, if (CallWebViewActivity.active) CallWebViewActivity::class.java else WaitingRoomActivity::class.java))
            }
        }
        togetherButton = together
        col.addView(together, LinearLayout.LayoutParams(full, dp(52)).apply { topMargin = dp(10) })

        // Callback slot (button, or "requested · Cancel" row)
        val slot = FrameLayout(this)
        callbackSlot = slot
        col.addView(slot, LinearLayout.LayoutParams(full, dp(52)).apply { topMargin = dp(10) })
        renderCallbackSlot(deviceId)

        // Family messages
        val line = text("Chat with the rest of the family", 14f, Ui.TEXT2).apply {
            maxLines = 1; ellipsize = android.text.TextUtils.TruncateAt.END; setPadding(0, dp(3), 0, 0)
        }
        val badge = text("", 14f, acc.on, 700).apply {
            gravity = Gravity.CENTER; minWidth = dp(24); minHeight = dp(24); setPadding(dp(7), 0, dp(7), 0)
            background = Ui.rounded(acc.bg, dp(12)); visibility = View.GONE
        }
        messagesLine = line; messagesBadge = badge
        col.addView(LinearLayout(this).apply {
            gravity = Gravity.CENTER_VERTICAL; background = Ui.rounded(Ui.CARD, dp(16)); setPadding(dp(16), dp(14), dp(16), dp(14))
            isClickable = true; isFocusable = true
            setOnClickListener { startActivity(Intent(context, MessagesActivity::class.java)) }
            addView(FrameLayout(context).apply {
                background = Ui.oval(Ui.DIVIDER)
                addView(icon(R.drawable.ic_fk_chat, acc.bg), FrameLayout.LayoutParams(dp(22), dp(22), Gravity.CENTER))
            }, LinearLayout.LayoutParams(dp(40), dp(40)).apply { marginEnd = dp(12) })
            addView(LinearLayout(context).apply {
                orientation = LinearLayout.VERTICAL
                addView(text("Family messages", 16f, Ui.TEXT, 700)); addView(line)
            }, LinearLayout.LayoutParams(0, wrap, 1f))
            addView(badge, LinearLayout.LayoutParams(wrap, wrap).apply { marginStart = dp(10) })
        }, LinearLayout.LayoutParams(full, wrap).apply { topMargin = dp(20) })
        renderGroup(null)

        // Recent calls
        val callsCard = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
        callHistoryContainer = callsCard
        val callsSection = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL; visibility = View.GONE
            addView(text("Recent calls", 17f, Ui.TEXT, 600).apply { setPadding(dp(2), 0, 0, dp(10)) })
            addView(callsCard, LinearLayout.LayoutParams(full, wrap))
        }
        callHistorySection = callsSection
        col.addView(callsSection, LinearLayout.LayoutParams(full, wrap).apply { topMargin = dp(28) })

        setContentView(scroll)
        refreshReadinessBanner()

        if (!patientPhotoUrl.isNullOrEmpty()) {
            scope.launch {
                val bmp = loadBitmapFromUrl(patientPhotoUrl)
                if (bmp != null) {
                    avatarImage.setImageBitmap(bmp)
                    avatarImage.visibility = View.VISIBLE
                    avatarLetter.visibility = View.GONE
                }
            }
        }

        // Pull-to-refresh
        scroll.setOnTouchListener { _, event ->
            when (event.action) {
                MotionEvent.ACTION_DOWN  -> { touchStartY = event.y; false }
                MotionEvent.ACTION_MOVE  -> {
                    val delta = event.y - touchStartY
                    if (!scroll.canScrollVertically(-1) && delta > 0) {
                        pullDelta = delta
                        val progress = (delta / dp(pullThresholdDp)).coerceIn(0f, 1f)
                        spinner.alpha = progress
                        spinner.visibility = if (progress > 0) View.VISIBLE else View.INVISIBLE
                    }
                    false
                }
                MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
                    if (pullDelta >= dp(pullThresholdDp)) {
                        spinner.visibility = View.VISIBLE
                        scope.launch { refreshData(deviceId); spinner.visibility = View.INVISIBLE }
                    } else spinner.visibility = View.INVISIBLE
                    pullDelta = 0f
                    false
                }
                else -> false
            }
        }

        startStatusPoll(deviceId)
    }

    private fun setCallStatus(msg: String, color: Int) {
        callStatusView?.apply {
            text = msg; setTextColor(color)
            visibility = if (msg.isEmpty()) View.GONE else View.VISIBLE
        }
    }

    private fun setCallButtonLabel(label: String) {
        callButton?.findViewWithTag<TextView>("label")?.text = label
        callButton?.contentDescription = label
    }

    private fun renderCallbackSlot(deviceId: String) {
        val slot = callbackSlot ?: return
        slot.removeAllViews()
        if (pendingCallbackId == null) {
            val btn = outlineButton("Ask $pairedPatientName to call back")
            btn.setOnClickListener { sendCallbackRequest(deviceId) }
            slot.addView(btn, FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT))
        } else {
            val row = LinearLayout(this).apply {
                orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL
                background = Ui.rounded(Ui.SURFACE, dp(16)); setPadding(dp(16), 0, dp(4), 0)
            }
            row.addView(text("Callback requested", 15f, Ui.WARN_TEXT, 500), LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
            row.addView(text("Cancel", 15f, Ui.TEXT, 600).apply {
                gravity = Gravity.CENTER; setPadding(dp(14), 0, dp(14), 0); minHeight = dp(44)
                isClickable = true; isFocusable = true
                setOnClickListener { cancelCallback(deviceId) }
            })
            slot.addView(row, FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT))
        }
    }

    // ── Settings ──────────────────────────────────────────────────────────────

    private fun showSettings(deviceId: String) {
        val dialog = android.app.Dialog(this, android.R.style.Theme_Black_NoTitleBar)
        dialog.window?.apply {
            setLayout(android.view.WindowManager.LayoutParams.MATCH_PARENT, android.view.WindowManager.LayoutParams.MATCH_PARENT)
            statusBarColor = Ui.BG; navigationBarColor = Ui.BG
        }
        val acc = acc()
        val full = LinearLayout.LayoutParams.MATCH_PARENT
        val wrap = LinearLayout.LayoutParams.WRAP_CONTENT

        val col = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(20), dp(12), dp(20), dp(32))
        }
        val root = ScrollView(this).apply { setBackgroundColor(Ui.BG); addView(col) }

        val title = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL; minimumHeight = dp(44)
            addView(text("Settings", 26f, Ui.TEXT, 700), LinearLayout.LayoutParams(0, wrap, 1f))
            addView(text("Done", 17f, acc.bg, 600).apply {
                gravity = Gravity.CENTER; minHeight = dp(44); setPadding(dp(8), 0, dp(4), 0)
                isClickable = true; isFocusable = true
                setOnClickListener { dialog.dismiss() }
            })
        }
        col.addView(title, LinearLayout.LayoutParams(full, wrap))

        fun section(label: String, body: View) {
            col.addView(sectionLabel(label), LinearLayout.LayoutParams(full, wrap).apply { topMargin = dp(20) })
            col.addView(body, LinearLayout.LayoutParams(full, wrap))
        }

        // Call readiness
        val readinessCard = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
        fun renderReadiness() {
            readinessCard.removeAllViews()
            val rows = Ui.readiness(this).map { chk ->
                LinearLayout(this).apply {
                    orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL
                    setPadding(dp(16), dp(14), dp(12), dp(14))
                    addView(icon(if (chk.ok) R.drawable.ic_fk_ok else R.drawable.ic_fk_alert, if (chk.ok) Ui.OK else Ui.WARN),
                        LinearLayout.LayoutParams(dp(22), dp(22)).apply { marginEnd = dp(12) })
                    val texts = LinearLayout(context).apply {
                        orientation = LinearLayout.VERTICAL
                        addView(text(chk.label, 16f))
                        if (!chk.ok) addView(text(chk.fixHint, 14f, Ui.TEXT2).apply { setPadding(0, dp(2), 0, 0) })
                    }
                    addView(texts, LinearLayout.LayoutParams(0, wrap, 1f))
                    if (!chk.ok && chk.fix != null) addView(text("Fix", 14f, Ui.WARN_TEXT, 600).apply {
                        gravity = Gravity.CENTER; minHeight = dp(40); setPadding(dp(14), 0, dp(14), 0)
                        background = Ui.rounded(Ui.WARN_BG, dp(10)); isClickable = true; isFocusable = true
                        setOnClickListener { runCatching { startActivity(chk.fix) } }
                    })
                }
            }
            readinessCard.addView(card(rows))
        }
        renderReadiness()
        section("Call readiness", readinessCard)

        // Calls
        fun toggleRow(label: String, sub: String, value: Boolean, onChange: (Boolean) -> Unit) =
            LinearLayout(this).apply {
                orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL
                setPadding(dp(16), dp(14), dp(12), dp(14))
                val sw = SwitchCompat(context).apply {
                    isChecked = value
                    thumbTintList = ColorStateList(arrayOf(intArrayOf(android.R.attr.state_checked), intArrayOf()), intArrayOf(Color.WHITE, Color.parseColor("#CBD2DC")))
                    trackTintList = ColorStateList(arrayOf(intArrayOf(android.R.attr.state_checked), intArrayOf()), intArrayOf(acc.bg, Ui.BORDER))
                    contentDescription = label
                    setOnCheckedChangeListener { _, v -> onChange(v) }
                }
                addView(LinearLayout(context).apply {
                    orientation = LinearLayout.VERTICAL
                    addView(text(label, 16f))
                    addView(text(sub, 14f, Ui.TEXT2).apply { setPadding(0, dp(2), 0, 0) })
                }, LinearLayout.LayoutParams(0, wrap, 1f))
                addView(sw)
                isClickable = true
                setOnClickListener { sw.toggle() }
            }
        section("Calls", card(listOf(
            toggleRow("Camera on when answering", "Start each call with video", cameraOnByDefault) { cameraOnByDefault = it },
            toggleRow("Auto-hide call controls", "Tap the screen to bring them back", controlsAutoHide) { controlsAutoHide = it },
        )))

        // Colour
        val swatches = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL; setPadding(dp(16), dp(14), dp(16), dp(14))
            background = Ui.rounded(Ui.CARD, dp(16))
        }
        Ui.ACCENTS.forEach { (key, hex) ->
            val selected = key == accentColor
            swatches.addView(View(this).apply {
                background = Ui.oval(Color.parseColor(hex), if (selected) Ui.TEXT else null, if (selected) dp(3) else 0)
                contentDescription = "${key.replaceFirstChar { it.uppercase() }} colour" + if (selected) ", selected" else ""
                isClickable = true; isFocusable = true
                setOnClickListener {
                    accentColor = key
                    dialog.dismiss()
                    showPairedScreen(deviceId, pairedPatientName, currentPatientPhotoUrl)
                    showSettings(deviceId)
                }
            }, LinearLayout.LayoutParams(dp(44), dp(44)).apply { marginEnd = dp(14) })
        }
        section("Colour", swatches)

        // App
        val updateStatus = text("Version ${BuildConfig.VERSION_NAME}", 16f)
        val updateSub = text("Updates install automatically", 14f, Ui.TEXT2).apply { setPadding(0, dp(2), 0, 0) }
        val versionRow = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL
            setPadding(dp(16), dp(10), dp(6), dp(10))
            addView(LinearLayout(context).apply {
                orientation = LinearLayout.VERTICAL; addView(updateStatus); addView(updateSub)
            }, LinearLayout.LayoutParams(0, wrap, 1f))
            addView(text("Check for updates", 15f, acc.bg, 600).apply {
                gravity = Gravity.CENTER; minHeight = dp(44); setPadding(dp(10), 0, dp(10), 0)
                isClickable = true; isFocusable = true
                setOnClickListener {
                    updateSub.text = "Checking… a notification shows if there is one"
                    UpdateManager(this@MainActivity).checkAndUpdate()
                }
            })
        }
        val unpair = text("Unpair this phone", 16f, Ui.DANGER, 600).apply {
            gravity = Gravity.CENTER_VERTICAL; minHeight = dp(52); setPadding(dp(16), 0, dp(16), 0)
            isClickable = true; isFocusable = true
            setOnClickListener {
                AlertDialog.Builder(this@MainActivity)
                    .setTitle("Unpair this phone?")
                    .setMessage("You'll need a new pairing code to connect again.")
                    .setPositiveButton("Unpair") { _, _ ->
                        dialog.dismiss()
                        statusPollJob?.cancel()
                        SecurityUtils.getSecurePrefs(this@MainActivity).edit().clear().apply()
                        recreate()
                    }
                    .setNegativeButton("Cancel", null).show()
            }
        }
        section("App", card(listOf(versionRow, unpair)))

        dialog.setContentView(root)
        // Re-check readiness when the person comes back from a system settings page.
        dialog.window?.decorView?.viewTreeObserver?.addOnWindowFocusChangeListener { focused ->
            if (focused) { renderReadiness(); refreshReadinessBanner() }
        }
        dialog.show()
    }

    // ── Status update from poll ───────────────────────────────────────────────

    private fun updateUI(inCall: Boolean, joinUrl: String?, lastSeenAt: Long?, patientName: String?, patientPhotoUrl: String?) {
        val isOnline = lastSeenAt != null && (System.currentTimeMillis() - lastSeenAt) < 5 * 60_000L
        val acc = acc()
        val name = patientName ?: pairedPatientName
        if (patientName != null && patientName != pairedPatientName) {
            pairedPatientName = patientName
            nameLabel?.text = patientName
        }

        currentJoinUrl = joinUrl
        val btn = callButton ?: return
        if (!btn.isClickable && callStatusView?.text?.toString() == "Calling…") return

        when {
            joinUrl != null -> { btn.isClickable = true; btn.alpha = 1f; setCallButtonLabel("Join the call") }
            inCall -> { btn.isClickable = false; btn.alpha = 0.4f; setCallButtonLabel("$name is on a call") }
            else -> { btn.isClickable = true; btn.alpha = 1f; setCallButtonLabel("Video call $name") }
        }
        if (callStatusView?.text?.toString() == "Checking…" || callStatusView?.text?.toString() == "Joining…") setCallStatus("", Ui.TEXT2)

        // Status pill
        val (bg, dot, fg, label) = when {
            joinUrl != null -> Quad(Ui.WARN_BG, Ui.WARN, Ui.WARN_TEXT, liveCallLabel() + " · you're invited")
            inCall          -> Quad(Ui.WARN_BG, Ui.WARN, Ui.WARN_TEXT, liveCallLabel())
            isOnline        -> Quad(Ui.OK_BG, Ui.OK, Ui.OK_TEXT, "Tablet online, ready for a call")
            lastSeenAt != null -> Quad(Ui.SURFACE, Ui.TEXT3, Ui.TEXT2, "Tablet offline · seen ${ago(lastSeenAt)}")
            else            -> Quad(Ui.SURFACE, Ui.TEXT3, Ui.TEXT2, "Tablet status unknown")
        }
        statusPill?.background = Ui.rounded(bg, dp(999))
        statusPillDot?.background = Ui.oval(dot)
        statusPillText?.apply { text = label; setTextColor(fg) }

        onlineDotView?.visibility = if (isOnline || inCall) View.VISIBLE else View.GONE
        onlineDotView?.background = Ui.oval(if (inCall) Ui.WARN else acc.bg, Ui.BG, dp(4))

        if (!patientPhotoUrl.isNullOrEmpty() && patientPhotoUrl != currentPatientPhotoUrl) {
            currentPatientPhotoUrl = patientPhotoUrl
            SecurityUtils.getSecurePrefs(this).edit().putString("patient_photo_url", patientPhotoUrl).apply()
            scope.launch {
                val bmp = loadBitmapFromUrl(patientPhotoUrl)
                if (bmp != null) {
                    avatarImageView?.setImageBitmap(bmp)
                    avatarImageView?.visibility = View.VISIBLE
                    avatarLetterView?.visibility = View.GONE
                }
            }
        }
    }

    private fun liveCallLabel(): String {
        val who = callWith?.let { "On a call with $it" } ?: "On a call"
        val mins = callStartedAt?.let { ((System.currentTimeMillis() - it) / 60_000).coerceAtLeast(0) }
        return if (mins != null) "$who · $mins min" else who
    }

    private fun duration(sec: Long?): String? = when {
        sec == null || sec <= 0 -> null
        sec < 60 -> "${sec} s"
        sec < 3600 -> "${sec / 60} min"
        else -> "${sec / 3600} h ${(sec % 3600) / 60} min"
    }

    private data class Quad(val bg: Int, val dot: Int, val fg: Int, val label: String)

    private fun ago(ts: Long): String {
        val diff = System.currentTimeMillis() - ts
        return when {
            diff < 3_600_000L  -> "${maxOf(1, diff / 60_000)} min ago"
            diff < 86_400_000L -> "${diff / 3_600_000} h ago"
            else               -> "${diff / 86_400_000} d ago"
        }
    }

    private fun updateCallHistory(calls: List<CallRecord>) {
        val recent = calls.take(3)
        if (recent.isEmpty()) { callHistorySection?.visibility = View.GONE; return }
        callHistorySection?.visibility = View.VISIBLE
        val container = callHistoryContainer ?: return
        container.removeAllViews()
        val rows = recent.map { call ->
            val answered = call.answered == 1
            // Hanging up before an answer is stored as declined too; that is not the other side saying no
            val declined = call.declined == 1 && call.cancelled != 1
            val toMe = call.direction == "to_family" && call.isMe == 1
            val outcome = (if (answered) "Answered" else if (declined) "Declined" else if (toMe) "Missed" else "No answer") +
                (if (answered) duration(call.durationSec)?.let { " · $it" } ?: "" else "")
            val me = call.isMe == 1
            val group = call.group.orEmpty()
            // A call without a direction never connected; those records are always calls to the tablet
            val who = when (call.direction ?: "to_patient") {
                "to_patient" -> if (group.size > 1) (if (me) "${group.size} of you called $pairedPatientName" else "${GroupUi.names(group)} called $pairedPatientName")
                                else if (me) "You called $pairedPatientName" else "${call.contactName} called $pairedPatientName"
                "to_family"  -> if (me) "$pairedPatientName called you" else "$pairedPatientName called ${call.contactName}"
                else         -> if (me) "Call with you" else "Call with ${call.contactName}"
            }
            LinearLayout(this).apply {
                orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL
                setPadding(dp(16), dp(14), dp(16), dp(14))
                contentDescription = "$who, $outcome, ${formatCallTime(call.startedAt)}"
                addView(FrameLayout(context).apply {
                    background = Ui.oval(if (answered) Ui.OK_BG else Ui.MISS_BG)
                    addView(icon(if (answered) R.drawable.ic_fk_check else R.drawable.ic_fk_close, if (answered) Ui.OK else Ui.MISS, 18),
                        FrameLayout.LayoutParams(dp(18), dp(18), Gravity.CENTER))
                }, LinearLayout.LayoutParams(dp(36), dp(36)).apply { marginEnd = dp(12) })
                addView(LinearLayout(context).apply {
                    orientation = LinearLayout.VERTICAL
                    addView(text(who, 16f, Ui.TEXT, 500).apply { maxLines = 1; ellipsize = android.text.TextUtils.TruncateAt.END })
                    addView(text(outcome, 14f, if (answered) Ui.TEXT2 else Ui.MISS).apply { setPadding(0, dp(2), 0, 0) })
                }, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
                addView(text(formatCallTime(call.startedAt), 14f, Ui.TEXT2).apply { setPadding(dp(8), 0, 0, 0) })
            }
        }
        container.addView(card(rows))
    }

    // ── Polling ───────────────────────────────────────────────────────────────

    private fun startStatusPoll(deviceId: String) {
        statusPollJob?.cancel()
        statusPollJob = scope.launch {
            while (true) {
                refreshData(deviceId)
                delay(30_000)
            }
        }
    }

    private suspend fun refreshData(deviceId: String) {
        val deviceToken = SecurityUtils.getSecurePrefs(this).getString("device_token", "") ?: ""
        val statusResult  = runCatching { api.getPatientStatus(deviceId, deviceToken) }.getOrNull()
        val historyResult = runCatching { api.getCallHistory(deviceId, deviceToken) }.getOrNull()

        if (statusResult?.isSuccessful == true) {
            val body = statusResult.body()!!
            lastStatus = Triple(body.inCall, body.joinUrl, body.lastSeenAt)
            callWith = body.callWith; callStartedAt = body.callStartedAt
            updateUI(body.inCall, body.joinUrl, body.lastSeenAt, body.patientName, body.patientPhotoUrl)
        }
        if (historyResult?.isSuccessful == true) {
            updateCallHistory(historyResult.body()?.calls ?: emptyList())
        }
        refreshGroup(deviceId, deviceToken)
    }

    /** A family message or an invitation arrived (called from the push service). */
    fun groupChanged() {
        val id = pairedDeviceId ?: return
        scope.launch { refreshGroup(id, SecurityUtils.getSecurePrefs(this@MainActivity).getString("device_token", "") ?: "") }
    }

    private suspend fun refreshGroup(deviceId: String, deviceToken: String) {
        runCatching { api.group(deviceId, deviceToken) }.getOrNull()?.body()?.let { renderGroup(it) }
    }

    private fun renderGroup(g: GroupSummary?) {
        val waiting = g?.waiting.orEmpty()
        togetherButton?.apply {
            val label = when {
                waiting.isEmpty()  -> "Call together with family"
                waiting.size <= 2  -> "Join ${GroupUi.names(waiting)}"
                else               -> "Join ${waiting[0]} and ${waiting.size - 1} others"
            }
            findViewWithTag<TextView>("label").text = label
            contentDescription = if (waiting.isEmpty()) label else "$label in the waiting room"
            background = Ui.rounded(Color.TRANSPARENT, dp(16), if (waiting.isEmpty()) Ui.BORDER else acc().bg, dp(if (waiting.isEmpty()) 1 else 2))
        }
        g?.lastMessage?.let { messagesLine?.text = "${if (it.me) "You" else it.senderName}: ${it.text.replace('\n', ' ')}" }
        val unread = g?.unread ?: 0
        messagesBadge?.apply {
            visibility = if (unread > 0) View.VISIBLE else View.GONE
            text = if (unread > 99) "99+" else "$unread"; contentDescription = "$unread unread"
        }
    }

    // ── Call initiation ───────────────────────────────────────────────────────

    private fun checkThenCall(deviceId: String) {
        scope.launch {
            val deviceToken = SecurityUtils.getSecurePrefs(this@MainActivity).getString("device_token", "") ?: ""
            val response    = runCatching { api.getPatientStatus(deviceId, deviceToken) }.getOrNull()
            val body        = response?.body()
            when {
                body?.joinUrl != null -> {
                    callButton?.isClickable = true; setCallStatus("", Ui.TEXT2)
                    updateUI(body.inCall, body.joinUrl, body.lastSeenAt, body.patientName, body.patientPhotoUrl)
                }
                body?.inCall == true -> {
                    callButton?.isClickable = true; setCallStatus("", Ui.TEXT2)
                    showAlreadyInCallDialog(deviceId)
                }
                else -> initiateCall(deviceId)
            }
        }
    }

    private fun initiateCall(deviceId: String) {
        scope.launch {
            val deviceToken = SecurityUtils.getSecurePrefs(this@MainActivity).getString("device_token", "") ?: ""
            val response    = runCatching { api.initiateCall(deviceId, deviceToken) }.getOrNull()
            when {
                response?.code() == 409 -> {
                    callButton?.isClickable = true; setCallStatus("", Ui.TEXT2)
                    showAlreadyInCallDialog(deviceId)
                }
                response?.isSuccessful == true -> {
                    val joinUrl = response.body()?.joinUrl ?: ""
                    setCallStatus("", Ui.TEXT2)
                    launchCallWebView(joinUrl)
                    callButton?.isClickable = true
                }
                else -> {
                    setCallStatus("Call failed. Check your connection.", Ui.DANGER)
                    callButton?.isClickable = true
                }
            }
        }
    }

    private fun launchCallWebView(joinUrl: String) = openCall(this, joinUrl)

    private fun showAlreadyInCallDialog(deviceId: String) {
        AlertDialog.Builder(this)
            .setTitle("$pairedPatientName is on a call")
            .setMessage("Ask $pairedPatientName to call you back when it ends?")
            .setPositiveButton("Ask for a callback") { _, _ -> sendCallbackRequest(deviceId) }
            .setNegativeButton("Cancel", null).show()
    }

    // ── Callback ──────────────────────────────────────────────────────────────

    private fun sendCallbackRequest(deviceId: String) {
        callbackSlot?.isEnabled = false
        scope.launch {
            val deviceToken = SecurityUtils.getSecurePrefs(this@MainActivity).getString("device_token", "") ?: ""
            val response    = runCatching { api.requestCallback(deviceId, deviceToken) }.getOrNull()
            if (response?.isSuccessful == true) {
                pendingCallbackId = response.body()?.requestId
                renderCallbackSlot(deviceId)
            } else {
                Toast.makeText(this@MainActivity, "Couldn't send. Try again.", Toast.LENGTH_SHORT).show()
            }
            callbackSlot?.isEnabled = true
        }
    }

    private fun cancelCallback(deviceId: String) {
        val requestId = pendingCallbackId ?: return
        scope.launch {
            val deviceToken = SecurityUtils.getSecurePrefs(this@MainActivity).getString("device_token", "") ?: ""
            runCatching { api.cancelCallback(deviceId, requestId, deviceToken) }
            pendingCallbackId = null
            renderCallbackSlot(deviceId)
        }
    }

    // ── Pairing screen ────────────────────────────────────────────────────────

    private fun showPairing(prefillToken: String? = null) {
        val acc  = acc()
        val full = LinearLayout.LayoutParams.MATCH_PARENT
        val wrap = LinearLayout.LayoutParams.WRAP_CONTENT

        val col = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(24), dp(56), dp(24), dp(32))
        }
        val root = ScrollView(this).apply { setBackgroundColor(Ui.BG); addView(col) }

        col.addView(FrameLayout(this).apply {
            background = Ui.rounded(Ui.OK_BG, dp(16))
            addView(icon(R.drawable.ic_fk_video, acc.bg, 28), FrameLayout.LayoutParams(dp(28), dp(28), Gravity.CENTER))
        }, LinearLayout.LayoutParams(dp(56), dp(56)))
        col.addView(text("Connect to the family tablet", 30f, Ui.TEXT, 700), LinearLayout.LayoutParams(full, wrap).apply { topMargin = dp(16) })
        col.addView(text("Ask the person who set up the tablet for a pairing code. It takes a few seconds.", 17f, Ui.TEXT2).apply {
            setLineSpacing(0f, 1.35f)
        }, LinearLayout.LayoutParams(full, wrap).apply { topMargin = dp(12) })

        fun step(n: Int, s: String) = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL
            addView(text("$n", 14f, Ui.TEXT, 700).apply { gravity = Gravity.CENTER; background = Ui.oval(Ui.DIVIDER) },
                LinearLayout.LayoutParams(dp(28), dp(28)).apply { marginEnd = dp(12) })
            addView(text(s, 16f), LinearLayout.LayoutParams(0, wrap, 1f))
        }
        col.addView(step(1, "Open the admin page and create a pairing code"), LinearLayout.LayoutParams(full, wrap).apply { topMargin = dp(28) })
        col.addView(step(2, "Scan the QR code it shows"), LinearLayout.LayoutParams(full, wrap).apply { topMargin = dp(12) })

        val statusTv = text("", 15f, Ui.TEXT2).apply { gravity = Gravity.CENTER; visibility = View.GONE }

        val codeField = EditText(this).apply {
            hint = "Pairing code"; textSize = 20f; letterSpacing = 0.08f
            setTextColor(Ui.TEXT); setHintTextColor(Ui.TEXT3)
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS
            imeOptions = EditorInfo.IME_ACTION_DONE
            background = Ui.rounded(Ui.CARD, dp(14), Ui.BORDER, dp(1))
            setPadding(dp(16), 0, dp(16), 0)
            if (prefillToken != null) setText(prefillToken)
        }
        val connectBtn = outlineButton("Connect")
        lateinit var scanBtn: LinearLayout
        val setBusy: (Boolean) -> Unit = { busy -> connectBtn.isEnabled = !busy; scanBtn.isEnabled = !busy; connectBtn.alpha = if (busy) 0.5f else 1f }
        fun pair(token: String) = pairDevice(token, statusTv, setBusy)

        scanBtn = primaryButton("Scan QR code", R.drawable.ic_fk_qr, acc, 60)
        scanBtn.setOnClickListener {
            pendingPairCallback = { token -> codeField.setText(token); pair(token) }
            qrLauncher.launch(ScanOptions().setPrompt("Scan the pairing QR code").setBeepEnabled(true).setOrientationLocked(false))
        }
        connectBtn.setOnClickListener {
            val token = codeField.text.toString().trim()
            if (token.isEmpty()) { statusTv.visibility = View.VISIBLE; statusTv.setTextColor(Ui.DANGER); statusTv.text = "Enter a pairing code"; return@setOnClickListener }
            pair(token)
        }
        codeField.setOnEditorActionListener { _, id, _ -> if (id == EditorInfo.IME_ACTION_DONE) { connectBtn.performClick(); true } else false }

        col.addView(scanBtn, LinearLayout.LayoutParams(full, dp(60)).apply { topMargin = dp(28) })

        col.addView(LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL
            addView(View(context).apply { setBackgroundColor(Ui.DIVIDER) }, LinearLayout.LayoutParams(0, 1, 1f))
            addView(text("or type the code", 14f, Ui.TEXT3).apply { setPadding(dp(12), 0, dp(12), 0) })
            addView(View(context).apply { setBackgroundColor(Ui.DIVIDER) }, LinearLayout.LayoutParams(0, 1, 1f))
        }, LinearLayout.LayoutParams(full, wrap).apply { topMargin = dp(28) })

        col.addView(text("Pairing code", 14f, Ui.TEXT2, 600).apply { labelFor = View.generateViewId().also { codeField.id = it } },
            LinearLayout.LayoutParams(full, wrap).apply { topMargin = dp(28) })
        col.addView(codeField, LinearLayout.LayoutParams(full, dp(56)).apply { topMargin = dp(10) })
        col.addView(connectBtn, LinearLayout.LayoutParams(full, dp(52)).apply { topMargin = dp(10) })
        col.addView(statusTv, LinearLayout.LayoutParams(full, wrap).apply { topMargin = dp(14) })

        setContentView(root)
        if (prefillToken != null) pair(prefillToken)
    }

    private fun refreshFcmTokenAndVersion(deviceId: String, deviceToken: String) {
        if (deviceId.isEmpty() || deviceToken.isEmpty()) return
        FirebaseMessaging.getInstance().token.addOnSuccessListener { fcmToken ->
            scope.launch {
                runCatching {
                    NetworkClient.api.updateFcmToken(deviceId, deviceToken, FcmTokenPayload(fcmToken))
                }
            }
        }
    }

    private fun pairDevice(token: String, statusText: TextView, setBusy: (Boolean) -> Unit) {
        setBusy(true)
        statusText.visibility = View.VISIBLE
        statusText.setTextColor(Ui.TEXT2); statusText.text = "Connecting…"
        FirebaseMessaging.getInstance().token.addOnSuccessListener { fcmToken ->
            scope.launch {
                val deviceId = UUID.randomUUID().toString()
                val response = runCatching { api.pairDevice(PairRequest(token, fcmToken, deviceId)) }.getOrNull()
                if (response?.isSuccessful == true) {
                    val result = response.body()!!
                    SecurityUtils.getSecurePrefs(this@MainActivity).edit()
                        .putString("device_id",         deviceId)
                        .putString("fcm_token",          fcmToken)
                        .putString("patient_name",       result.patientName)
                        .putString("device_token",       result.deviceToken)
                        .putString("patient_photo_url",  result.patientPhotoUrl ?: "")
                        .apply()
                    statusText.setTextColor(Ui.OK); statusText.text = "Connected to ${result.patientName}"
                    delay(1200)
                    showPairedScreen(deviceId, result.patientName, result.patientPhotoUrl)
                } else {
                    statusText.setTextColor(Ui.DANGER); statusText.text = "That code didn't work. It may have expired; ask for a new one."
                    setBusy(false)
                }
            }
        }.addOnFailureListener {
            statusText.setTextColor(Ui.DANGER); statusText.text = "Couldn't connect. Check your internet and try again."
            setBusy(false)
        }
    }

    // ── Utilities ─────────────────────────────────────────────────────────────

    private suspend fun loadBitmapFromUrl(url: String): android.graphics.Bitmap? = withContext(Dispatchers.IO) {
        var conn: java.net.HttpURLConnection? = null
        runCatching {
            conn = java.net.URL(url).openConnection() as java.net.HttpURLConnection
            conn?.apply { connectTimeout = 8000; readTimeout = 8000; doInput = true; instanceFollowRedirects = false }
            conn?.inputStream?.use { android.graphics.BitmapFactory.decodeStream(it) }
        }.also { conn?.disconnect() }.getOrNull()
    }

    private fun formatCallTime(ts: Long): String {
        val d   = Date(ts)
        val now = Date()
        val fmt = SimpleDateFormat("h:mm a", Locale.getDefault())
        val daySdf = SimpleDateFormat("yyyyMMdd", Locale.getDefault())
        return when (daySdf.format(d)) {
            daySdf.format(now) -> "Today ${fmt.format(d)}"
            daySdf.format(Date(now.time - 86_400_000)) -> "Yesterday"
            else -> SimpleDateFormat("MMM d", Locale.getDefault()).format(d)
        }
    }

    private fun progressSpinner(): View {
        val ring = View(this).apply {
            background = GradientDrawable().apply {
                shape = GradientDrawable.OVAL
                setColor(Color.TRANSPARENT)
                setStroke(dp(2), Ui.TEXT3)
            }
        }
        val animator = ValueAnimator.ofFloat(0f, 360f).apply {
            duration = 800; repeatCount = ValueAnimator.INFINITE
            interpolator = DecelerateInterpolator()
            addUpdateListener { ring.rotation = it.animatedValue as Float }
        }
        ring.addOnAttachStateChangeListener(object : View.OnAttachStateChangeListener {
            override fun onViewAttachedToWindow(v: View) { animator.start() }
            override fun onViewDetachedFromWindow(v: View) { animator.cancel() }
        })
        return ring
    }

    private fun schedulePeriodicUpdateCheck() {
        scope.launch {
            while (true) {
                delay(6 * 60 * 60 * 1000L)
                UpdateManager(this@MainActivity).checkAndUpdate()
            }
        }
    }
}
