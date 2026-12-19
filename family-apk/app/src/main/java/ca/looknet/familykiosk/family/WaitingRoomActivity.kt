package ca.looknet.familykiosk.family

import android.app.NotificationManager
import android.content.Intent
import android.graphics.Color
import android.os.Bundle
import android.view.Gravity
import android.view.View
import android.view.WindowManager
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.appcompat.app.AppCompatActivity
import ca.looknet.familykiosk.family.Ui.card
import ca.looknet.familykiosk.family.Ui.dp
import ca.looknet.familykiosk.family.Ui.icon
import ca.looknet.familykiosk.family.Ui.primaryButton
import ca.looknet.familykiosk.family.Ui.text
import kotlinx.coroutines.*

/** The family gathers here. The tablet stays quiet until someone presses the call button. */
class WaitingRoomActivity : AppCompatActivity() {
    private val scope = CoroutineScope(Dispatchers.Main + SupervisorJob())
    private val invited = mutableMapOf<String, Long>()   // contact id -> when
    private var calling = false
    private var shown: Any? = null

    private lateinit var title: TextView
    private lateinit var people: LinearLayout
    private lateinit var callBtn: LinearLayout
    private lateinit var hint: TextView
    private var patientName = ""

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val prefs = SecurityUtils.getSecurePrefs(this)
        if (prefs.getString("device_id", null) == null) { goHome(); return }
        if (CallWebViewActivity.active) { startActivity(Intent(this, CallWebViewActivity::class.java)); finish(); return }
        patientName = prefs.getString("patient_name", null) ?: "your person"
        window.statusBarColor = Ui.BG; window.navigationBarColor = Ui.BG
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)

        val full = LinearLayout.LayoutParams.MATCH_PARENT
        val wrap = LinearLayout.LayoutParams.WRAP_CONTENT
        val accent = GroupUi.accent(this)

        title = text("", 26f, Ui.TEXT, 700)
        val sub = text("$patientName's tablet stays quiet until someone presses the call button. Then everyone here joins the call.", 16f, Ui.TEXT2)
        people = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
        val scroll = ScrollView(this).apply {
            isVerticalScrollBarEnabled = false
            addView(LinearLayout(context).apply {
                orientation = LinearLayout.VERTICAL; setPadding(dp(20), dp(12), dp(20), dp(12))
                addView(title, LinearLayout.LayoutParams(full, wrap))
                addView(sub, LinearLayout.LayoutParams(full, wrap).apply { topMargin = dp(8) })
                addView(people, LinearLayout.LayoutParams(full, wrap).apply { topMargin = dp(22) })
                addView(LinearLayout(context).apply {
                    gravity = Gravity.CENTER; isClickable = true; isFocusable = true; minimumHeight = dp(48)
                    addView(icon(R.drawable.ic_fk_chat, accent.bg), LinearLayout.LayoutParams(dp(20), dp(20)).apply { marginEnd = dp(10) })
                    addView(text("Message the family", 16f, accent.bg, 500))
                    setOnClickListener { startActivity(Intent(context, MessagesActivity::class.java)) }
                }, LinearLayout.LayoutParams(full, wrap).apply { topMargin = dp(14) })
            })
        }
        callBtn = primaryButton("Call $patientName", R.drawable.ic_fk_video, accent).apply { setOnClickListener { call() } }
        hint = text("", 15f, Ui.TEXT2).apply {
            gravity = Gravity.CENTER; accessibilityLiveRegion = View.ACCESSIBILITY_LIVE_REGION_POLITE
        }

        setContentView(LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL; setBackgroundColor(Ui.BG)
            addView(GroupUi.header(context, "Waiting room", null, "Leave the waiting room") { leave() })
            addView(scroll, LinearLayout.LayoutParams(full, 0, 1f))
            addView(LinearLayout(context).apply {
                orientation = LinearLayout.VERTICAL; setPadding(dp(20), dp(8), dp(20), dp(24))
                addView(callBtn, LinearLayout.LayoutParams(full, dp(64)))
                addView(hint, LinearLayout.LayoutParams(full, wrap).apply { topMargin = dp(12) })
            })
        })
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() = leave()
        })
    }

    override fun onStart() {
        super.onStart()
        if (isFinishing) return
        getSystemService(NotificationManager::class.java).cancel(FcmService.INVITE_NOTIF_ID)
        WaitingRoom.onChange = { render() }
        WaitingRoom.onCall = { finish() }
        WaitingRoom.join()
        render()
    }

    override fun onDestroy() {
        super.onDestroy()
        scope.cancel()
        if (isFinishing) WaitingRoom.leave()   // closed by something else than its own Back button
    }

    private fun leave() { WaitingRoom.leave(); goHome() }

    /** Opened from a notification there is no home screen behind this one. */
    private fun goHome() {
        if (isTaskRoot) startActivity(Intent(this, MainActivity::class.java))
        finish()
    }

    private fun call() {
        if (calling) return
        calling = true; render()
        scope.launch {
            val problem = WaitingRoom.call(patientName)
            calling = false
            if (problem != null) { Toast.makeText(this@WaitingRoomActivity, problem, Toast.LENGTH_LONG).show(); render() }
        }
    }

    private fun invite(p: WaitingPerson) {
        val me = Pairing.of(this) ?: return
        invited[p.contactId] = System.currentTimeMillis(); render()
        scope.launch {
            val r = runCatching { NetworkClient.api.inviteToWaitingRoom(me.deviceId, me.token, InviteRequest(p.contactId)) }.getOrNull()
            val sent = r?.isSuccessful == true && (r.body()?.already == true || (r.body()?.notified ?: 0) > 0)
            if (!sent) {
                invited.remove(p.contactId); render()
                Toast.makeText(this@WaitingRoomActivity, "Couldn't reach ${p.name}'s phone.", Toast.LENGTH_LONG).show()
            }
        }
    }

    private fun render() {
        if (!::title.isInitialized) return
        val s = WaitingRoom.state
        val now = System.currentTimeMillis()
        invited.entries.removeAll { now - it.value > 60_000 }
        s?.patientName?.let { patientName = it }
        val here = s?.people?.count { it.here } ?: 0

        val ready = s != null && !s.busy && !WaitingRoom.offline && !calling
        callBtn.isEnabled = ready; callBtn.alpha = if (ready) 1f else 0.4f
        val label = when {
            calling  -> "Calling…"
            here > 1 -> "Call $patientName together"
            else     -> "Call $patientName"
        }
        callBtn.findViewWithTag<TextView>("label").text = label; callBtn.contentDescription = label
        val h = when {
            WaitingRoom.offline -> "No connection. Trying again…"
            s == null -> ""
            s.busy    -> "$patientName is on a call right now."
            here > 1  -> "$patientName gets one ring, with everyone's names."
            else      -> "Invite someone, or call on your own."
        }
        if (hint.text.toString() != h) hint.text = h
        title.text = when {
            s == null -> "Opening the waiting room…"
            here > 1  -> "$here of you are ready to call $patientName"
            else      -> "You're the first one here"
        }

        // Rebuild the list only when it changed, so a tap isn't lost to a refresh
        val key = listOf(s?.people, invited.keys.toSet())
        if (key == shown) return
        shown = key
        people.removeAllViews()
        if (s != null) people.addView(card(s.people.sortedWith(compareBy({ !it.me }, { !it.here })).map(::row)))
    }

    private fun row(p: WaitingPerson): View = LinearLayout(this).apply {
        gravity = Gravity.CENTER_VERTICAL; setPadding(dp(16), dp(12), dp(16), dp(12)); minimumHeight = dp(68)
        addView(GroupUi.avatar(context, p.contactId, p.name, p.photoUrl, 44), LinearLayout.LayoutParams(dp(44), dp(44)).apply { marginEnd = dp(14) })
        addView(LinearLayout(context).apply {
            orientation = LinearLayout.VERTICAL
            addView(text(if (p.me) "You" else p.name, 17f, Ui.TEXT, 500))
            val line = when { p.here -> "Here"; p.canInvite -> "Not here yet"; else -> "Needs the latest app to join" }
            addView(text(line, 14f, if (p.here) Ui.OK_TEXT else Ui.TEXT2).apply { setPadding(0, dp(2), 0, 0) })
        }, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
        when {
            p.here -> addView(icon(R.drawable.ic_fk_check, Ui.OK))
            p.contactId in invited -> addView(text("Invited", 15f, Ui.TEXT2, 500).apply { setPadding(dp(8), 0, 0, 0) })
            p.canInvite -> addView(text("Invite", 15f, Ui.TEXT, 700).apply {
                gravity = Gravity.CENTER; minHeight = dp(44); setPadding(dp(16), 0, dp(16), 0)
                background = Ui.rounded(Color.TRANSPARENT, dp(14), Ui.BORDER, dp(1))
                isClickable = true; isFocusable = true; contentDescription = "Invite ${p.name}"
                setOnClickListener { invite(p) }
            })
        }
    }
}
