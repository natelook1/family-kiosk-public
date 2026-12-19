package ca.looknet.familykiosk.family

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Intent
import android.graphics.Color
import android.graphics.drawable.ColorDrawable
import android.os.Bundle
import android.text.InputFilter
import android.text.InputType
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import android.widget.*
import androidx.activity.OnBackPressedCallback
import androidx.appcompat.app.AppCompatActivity
import ca.looknet.familykiosk.family.Ui.dp
import ca.looknet.familykiosk.family.Ui.icon
import ca.looknet.familykiosk.family.Ui.text
import kotlinx.coroutines.*
import java.text.SimpleDateFormat
import java.util.*

/** One shared chat for the family. It is never shown on the patient's tablet. */
class MessagesActivity : AppCompatActivity() {
    companion object {
        /** The chat, while it is on screen: a push refreshes it instead of making a notification. */
        @Volatile var onScreen: MessagesActivity? = null
            private set
        private const val MAX_TEXT = 2000
    }

    private class Outgoing(val clientId: String, val text: String, var failed: Boolean = false)

    private val scope = CoroutineScope(Dispatchers.Main + SupervisorJob())
    private var pair: Pairing? = null
    private var poll: Job? = null
    private var messages = listOf<FamilyMessage>()
    private val outgoing = mutableListOf<Outgoing>()
    private var synced = 0L      // everything up to this id has been fetched
    private var more = false     // there are older messages to show
    private var loaded = false
    private var loading = false
    private var lastRead = 0L

    private lateinit var list: ListView
    private lateinit var sub: TextView
    private lateinit var empty: TextView
    private lateinit var card: LinearLayout
    private lateinit var input: EditText
    private lateinit var accent: Ui.Accent
    private var patientName = ""

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        pair = Pairing.of(this) ?: run { goHome(); return }
        patientName = SecurityUtils.getSecurePrefs(this).getString("patient_name", null) ?: "your person"
        accent = GroupUi.accent(this)
        window.statusBarColor = Ui.BG; window.navigationBarColor = Ui.BG
        val full = LinearLayout.LayoutParams.MATCH_PARENT
        val wrap = LinearLayout.LayoutParams.WRAP_CONTENT

        sub = text("Not shown on $patientName's tablet", 14f, Ui.TEXT2)
        list = ListView(this).apply {
            divider = null; selector = ColorDrawable(Color.TRANSPARENT)
            isStackFromBottom = true; transcriptMode = ListView.TRANSCRIPT_MODE_NORMAL
            isVerticalScrollBarEnabled = false; clipToPadding = false; setPadding(dp(16), dp(8), dp(16), dp(8))
            adapter = rows
        }
        empty = text("Loading…", 16f, Ui.TEXT2).apply { gravity = Gravity.CENTER; setPadding(dp(32), 0, dp(32), 0) }
        card = LinearLayout(this).apply { visibility = View.GONE }
        input = EditText(this).apply {
            hint = "Message the family"; textSize = 16f; setTextColor(Ui.TEXT); setHintTextColor(Ui.TEXT3)
            background = Ui.rounded(Ui.SURFACE, dp(24), Ui.BORDER, dp(1)); setPadding(dp(18), dp(12), dp(18), dp(12))
            minHeight = dp(48)
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_MULTI_LINE or
                InputType.TYPE_TEXT_FLAG_CAP_SENTENCES or InputType.TYPE_TEXT_FLAG_AUTO_CORRECT
            maxLines = 5
            filters = arrayOf(InputFilter.LengthFilter(MAX_TEXT))
        }
        val sendBtn = FrameLayout(this).apply {
            background = Ui.oval(accent.bg); isClickable = true; isFocusable = true; contentDescription = "Send"
            addView(icon(R.drawable.ic_fk_send, accent.on), FrameLayout.LayoutParams(dp(22), dp(22), Gravity.CENTER))
            setOnClickListener {
                val t = input.text.toString().trim()
                if (t.isNotEmpty()) {
                    input.setText("")
                    val o = Outgoing(UUID.randomUUID().toString(), t)
                    outgoing.add(o); send(o)
                }
            }
        }

        setContentView(LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL; setBackgroundColor(Ui.BG)
            addView(GroupUi.header(context, "Family messages", sub, "Back") { goHome() })
            addView(View(context).apply { setBackgroundColor(Ui.DIVIDER) }, LinearLayout.LayoutParams(full, 1))
            addView(FrameLayout(context).apply { addView(list); addView(empty) }, LinearLayout.LayoutParams(full, 0, 1f))
            addView(card, LinearLayout.LayoutParams(full, wrap).apply { setMargins(dp(16), dp(4), dp(16), dp(10)) })
            addView(View(context).apply { setBackgroundColor(Ui.DIVIDER) }, LinearLayout.LayoutParams(full, 1))
            addView(LinearLayout(context).apply {
                gravity = Gravity.BOTTOM; setPadding(dp(16), dp(10), dp(16), dp(12))
                addView(input, LinearLayout.LayoutParams(0, wrap, 1f).apply { marginEnd = dp(10) })
                addView(sendBtn, LinearLayout.LayoutParams(dp(48), dp(48)))
            })
        })
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() = goHome()
        })
    }

    override fun onResume() {
        super.onResume()
        if (pair == null) return
        onScreen = this
        FcmService.clearMessages(this)
        // In the waiting room the screen stays on, also while reading here
        if (WaitingRoom.joined) window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        else window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        poll?.cancel()
        poll = scope.launch { while (true) { refresh(); delay(5_000) } }
    }

    override fun onPause() {
        super.onPause()
        if (onScreen === this) onScreen = null
        poll?.cancel()
    }

    override fun onDestroy() { super.onDestroy(); scope.cancel() }

    private fun goHome() {
        if (isTaskRoot) startActivity(Intent(this, MainActivity::class.java))
        finish()
    }

    /** A message push arrived while the chat is open. */
    fun pushArrived() { scope.launch { refresh() } }

    private suspend fun refresh() {
        val p = pair ?: return
        if (loading) return
        loading = true
        try {
            while (true) {
                val first = !loaded
                val b = NetworkClient.api.messages(p.deviceId, p.token, after = synced.takeIf { it > 0 }).body()
                if (b == null) { if (first) empty.text = "Couldn't load the messages."; return }
                if (first) more = b.more
                loaded = true
                patientName = b.patientName
                sub.text = "${b.members} ${if (b.members == 1) "person" else "people"} · not shown on $patientName's tablet"
                b.messages.lastOrNull()?.let { synced = maxOf(synced, it.id) }
                add(b.messages)
                renderCard(b.waiting)
                // The first page is the newest one; later pages go on until nothing new is left
                if (first || !b.more) break
            }
            if (synced > lastRead && onScreen === this &&
                NetworkClient.api.markRead(p.deviceId, p.token, ReadRequest(synced)).isSuccessful) lastRead = synced
        } catch (e: CancellationException) { throw e
        } catch (e: Exception) { if (!loaded) empty.text = "No connection. Trying again…"
        } finally { loading = false }
    }

    private fun add(new: List<FamilyMessage>) {
        val mine = new.filter { it.me }.map { it.clientId }.toSet()
        outgoing.removeAll { it.clientId in mine }
        if (new.isNotEmpty()) {
            messages = (messages + new).distinctBy { it.id }.sortedBy { it.id }
            rows.notifyDataSetChanged()
        }
        empty.text = "No messages yet. Say hello to the family."
        empty.visibility = if (messages.isEmpty() && outgoing.isEmpty()) View.VISIBLE else View.GONE
    }

    private fun send(o: Outgoing) {
        val p = pair ?: return
        o.failed = false
        empty.visibility = View.GONE
        rows.notifyDataSetChanged(); list.setSelection(rows.count - 1)
        scope.launch {
            val r = runCatching { NetworkClient.api.sendMessage(p.deviceId, p.token, SendRequest(o.text, o.clientId)) }.getOrNull()
            val m = r?.body()?.message
            // "synced" stays: someone else's message sent just before this one is still to be fetched
            if (m != null) add(listOf(m)) else o.failed = true
            if (r?.code() == 429) Toast.makeText(this@MessagesActivity, "Too many messages at once. Wait a moment.", Toast.LENGTH_LONG).show()
            rows.notifyDataSetChanged()
        }
    }

    private fun loadEarlier() {
        val p = pair ?: return
        val first = messages.firstOrNull()?.id ?: return
        scope.launch {
            val b = runCatching { NetworkClient.api.messages(p.deviceId, p.token, before = first) }.getOrNull()?.body()
            if (b == null) {
                Toast.makeText(this@MessagesActivity, "Couldn't load earlier messages.", Toast.LENGTH_SHORT).show()
                rows.notifyDataSetChanged(); return@launch
            }
            more = b.more
            add(b.messages); rows.notifyDataSetChanged()
            list.setSelection(b.messages.size)
        }
    }

    private var cardFor: Any? = null
    private fun renderCard(waiting: List<String>) {
        val joined = WaitingRoom.joined
        val key = waiting to joined
        if (key == cardFor) return
        cardFor = key
        card.removeAllViews()
        card.visibility = if (waiting.isEmpty() && !joined) View.GONE else View.VISIBLE
        card.gravity = Gravity.CENTER_VERTICAL
        card.background = Ui.rounded(Ui.CARD, dp(18), Ui.BORDER, dp(1)); card.setPadding(dp(14), dp(12), dp(14), dp(12))
        card.addView(icon(R.drawable.ic_fk_people, accent.bg), LinearLayout.LayoutParams(dp(24), dp(24)).apply { marginEnd = dp(12) })
        card.addView(LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            addView(text(if (joined) "You're in the waiting room" else "Waiting room is open", 16f, Ui.TEXT, 700))
            val who = if (waiting.isEmpty()) "Nobody else is here yet" else GroupUi.names(waiting) + (if (waiting.size == 1) " is here" else " are here")
            addView(text(who, 14f, Ui.TEXT2).apply { setPadding(0, dp(2), 0, 0) })
        }, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
        card.addView(text(if (joined) "Open" else "Join", 16f, accent.on, 700).apply {
            gravity = Gravity.CENTER; minHeight = dp(44); setPadding(dp(18), 0, dp(18), 0)
            background = Ui.rounded(accent.bg, dp(14)); isClickable = true; isFocusable = true
            setOnClickListener {
                startActivity(Intent(context, WaitingRoomActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP))
            }
        })
    }

    // ── Bubbles ───────────────────────────────────────────────────────────────

    private val rows = object : BaseAdapter() {
        private val head get() = if (more) 1 else 0
        override fun getCount() = head + messages.size + outgoing.size
        override fun getItem(i: Int): Any = i
        override fun getItemId(i: Int) = i.toLong()
        override fun areAllItemsEnabled() = false
        override fun isEnabled(i: Int) = false
        override fun getView(i: Int, old: View?, parent: ViewGroup?): View {
            if (i < head) return text("Show earlier messages", 15f, accent.bg, 600).apply {
                gravity = Gravity.CENTER; minHeight = dp(48); isClickable = true; isFocusable = true
                setOnClickListener { isEnabled = false; alpha = 0.5f; loadEarlier() }
            }
            val n = i - head
            if (n >= messages.size) {
                val o = outgoing[n - messages.size]
                return bubble("", "", null, o.text, if (o.failed) "Not sent. Tap to try again." else "Sending…", me = true, follows = false, o = o)
            }
            val m = messages[n]; val prev = messages.getOrNull(n - 1)
            val newDay = prev == null || day(prev.at) != day(m.at)
            val follows = !newDay && prev!!.contactId == m.contactId && m.at - prev.at < 5 * 60_000
            val b = bubble(m.contactId, m.senderName, m.photoUrl, m.text, time(m.at), m.me, follows, null)
            if (!newDay) return b
            return LinearLayout(this@MessagesActivity).apply {
                orientation = LinearLayout.VERTICAL
                addView(text(dayLabel(m.at), 13f, Ui.TEXT3, 500).apply { gravity = Gravity.CENTER; setPadding(0, dp(16), 0, dp(4)) })
                addView(b)
            }
        }
    }

    private fun bubble(id: String, name: String, photo: String?, body: String, meta: String, me: Boolean, follows: Boolean, o: Outgoing?): View {
        val ctx = this
        val failed = o?.failed == true
        return LinearLayout(ctx).apply {
            gravity = if (me) Gravity.END else Gravity.BOTTOM
            setPadding(0, dp(if (follows) 4 else 14), 0, 0)
            if (!me) addView(if (follows) View(ctx) else GroupUi.avatar(ctx, id, name, photo, 32),
                LinearLayout.LayoutParams(dp(32), if (follows) 1 else dp(32)).apply { marginEnd = dp(10) })
            addView(LinearLayout(ctx).apply {
                orientation = LinearLayout.VERTICAL; gravity = if (me) Gravity.END else Gravity.START
                if (!follows) addView(text(if (me) meta else "$name · $meta", 13f, if (failed) Ui.DANGER else Ui.TEXT2).apply {
                    setPadding(dp(12), 0, dp(12), dp(4))
                }, LinearLayout.LayoutParams(LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT))
                addView(text(body, 16f, if (me) accent.on else Ui.TEXT).apply {
                    maxWidth = minOf(resources.displayMetrics.widthPixels - dp(96), dp(420))
                    setPadding(dp(14), dp(10), dp(14), dp(10))
                    val r = dp(18).toFloat(); val s = dp(6).toFloat()
                    val right = if (me) s else r; val left = if (me) r else s
                    background = Ui.rounded(if (me) accent.bg else Color.parseColor("#1B2430"), 0).apply {
                        cornerRadii = floatArrayOf(r, r, r, r, right, right, left, left)
                    }
                    if (o != null && !failed) alpha = 0.6f
                    if (failed) setOnClickListener { send(o!!) }
                    setOnLongClickListener {
                        getSystemService(ClipboardManager::class.java).setPrimaryClip(ClipData.newPlainText("message", body))
                        Toast.makeText(ctx, "Copied", Toast.LENGTH_SHORT).show(); true
                    }
                }, LinearLayout.LayoutParams(LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT))
            }, LinearLayout.LayoutParams(LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT))
        }
    }

    private val dayFmt = SimpleDateFormat("yyyyMMdd", Locale.US)
    private fun day(t: Long) = dayFmt.format(Date(t))
    private fun time(t: Long) = android.text.format.DateFormat.getTimeFormat(this).format(Date(t))
    private fun dayLabel(t: Long): String {
        val yesterday = Calendar.getInstance().apply { add(Calendar.DATE, -1) }.timeInMillis
        return when (day(t)) {
            day(System.currentTimeMillis()) -> "Today"
            day(yesterday) -> "Yesterday"
            else -> SimpleDateFormat("EEEE, MMM d", Locale.getDefault()).format(Date(t))
        }
    }
}
