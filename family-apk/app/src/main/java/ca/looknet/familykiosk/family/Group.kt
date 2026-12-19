package ca.looknet.familykiosk.family

import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Color
import android.graphics.Outline
import android.view.Gravity
import android.view.View
import android.view.ViewOutlineProvider
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView
import ca.looknet.familykiosk.family.Ui.dp
import ca.looknet.familykiosk.family.Ui.icon
import ca.looknet.familykiosk.family.Ui.text
import kotlinx.coroutines.*
import java.net.HttpURLConnection
import java.net.URL
import java.net.URLEncoder

/** This phone's pairing, for API calls. */
class Pairing(val deviceId: String, val token: String) {
    companion object {
        fun of(ctx: Context): Pairing? {
            val p = SecurityUtils.getSecurePrefs(ctx)
            return Pairing(p.getString("device_id", null) ?: return null, p.getString("device_token", "") ?: "")
        }
    }
}

/** Open the call screen for a join link from the server. */
fun openCall(ctx: Context, joinUrl: String) {
    val p = Pairing.of(ctx) ?: return
    val url = buildString {
        append(joinUrl)
        if (!joinUrl.contains("deviceId="))    { append("&deviceId=");    append(URLEncoder.encode(p.deviceId, "UTF-8")) }
        if (!joinUrl.contains("deviceToken=")) { append("&deviceToken="); append(URLEncoder.encode(p.token,    "UTF-8")) }
    }
    ctx.startActivity(Intent(ctx, CallWebViewActivity::class.java).putExtra("url", url).apply {
        if (ctx !is android.app.Activity) addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
    })
}

/**
 * Whether this phone is in the waiting room. It belongs to the app, not to one screen, so you stay
 * in while you read the family messages, and the call still opens when someone presses the button.
 * You are only "here" while the app is on screen: hiding it leaves, coming back enters again.
 */
object WaitingRoom {
    private val scope = CoroutineScope(Dispatchers.Main + SupervisorJob())
    private var loop: Job? = null
    private var lastCallId: String? = null   // a call is opened once; leaving it must not reopen it

    var joined = false; private set
    var state: WaitingRoomState? = null; private set
    var offline = false; private set
    /** The waiting room screen, if open. */
    var onChange: (() -> Unit)? = null
    /** The call opened: the waiting room screen is done. */
    var onCall: (() -> Unit)? = null

    fun join() {
        if (!joined) { joined = true; state = null }
        if (loop?.isActive != true) startLoop()
    }

    fun leave() { if (joined) { joined = false; state = null; tellLeft() } }

    /** From FamilyApp: the app came on screen, or went away. */
    fun onAppVisible(visible: Boolean) { if (joined) { if (visible) startLoop() else tellLeft() } }

    private fun startLoop() {
        loop?.cancel()
        loop = scope.launch { while (joined) { refresh(); delay(3_000) } }
    }

    private fun tellLeft() {
        val running = loop; loop = null
        val p = Pairing.of(FamilyApp.app) ?: return
        scope.launch {
            running?.cancelAndJoin()         // a late check-in would put us back in
            if (loop == null) runCatching { NetworkClient.api.leaveWaitingRoom(p.deviceId, p.token) }
        }
    }

    private suspend fun refresh() {
        val p = Pairing.of(FamilyApp.app) ?: return
        val body = try { NetworkClient.api.waitingRoom(p.deviceId, p.token).body() }
                   catch (e: CancellationException) { throw e } catch (e: Exception) { null }
        offline = body == null
        if (body != null) {
            state = body
            val call = body.call
            if (call?.joinUrl != null && call.callId != lastCallId) { open(call.callId, call.joinUrl); return }
        }
        onChange?.invoke()
    }

    /** Ring the tablet for everyone here. Returns null when it worked, else what to tell the person. */
    suspend fun call(patientName: String): String? {
        val p = Pairing.of(FamilyApp.app) ?: return "This phone isn't paired."
        val r = runCatching { NetworkClient.api.callTogether(p.deviceId, p.token) }.getOrNull()
        val started = r?.body()
        return when {
            // The check-in running alongside may have opened this very call already
            started?.joinUrl != null -> { if (started.callId != lastCallId) open(started.callId, started.joinUrl); null }
            r?.code() == 409         -> "$patientName is on a call right now."
            else                     -> "Couldn't start the call. Check your connection."
        }
    }

    private fun open(callId: String?, joinUrl: String) {
        lastCallId = callId
        joined = false; state = null         // the server took us out of the room when the call started
        openCall(FamilyApp.front ?: FamilyApp.app, joinUrl)
        onCall?.invoke()
        loop?.cancel(); loop = null
    }
}

/** Contact photos, kept in memory while the app runs. */
object Photos {
    private val cache = object : android.util.LruCache<String, Bitmap>(8 * 1024 * 1024) {
        override fun sizeOf(key: String, value: Bitmap) = value.byteCount
    }
    private val scope = CoroutineScope(Dispatchers.Main + SupervisorJob())

    fun into(view: ImageView, url: String) {
        cache.get(url)?.let { view.setImageBitmap(it); view.visibility = View.VISIBLE; return }
        scope.launch {
            val bmp = withContext(Dispatchers.IO) { runCatching { load(url) }.getOrNull() } ?: return@launch
            cache.put(url, bmp); view.setImageBitmap(bmp); view.visibility = View.VISIBLE
        }
    }

    private fun load(url: String): Bitmap? {
        val conn = URL(url).openConnection() as HttpURLConnection
        try {
            conn.connectTimeout = 8000; conn.readTimeout = 8000
            val full = BitmapFactory.decodeStream(conn.inputStream) ?: return null
            val scale = 160f / minOf(full.width, full.height)
            return if (scale >= 1f) full
                   else Bitmap.createScaledBitmap(full, (full.width * scale).toInt(), (full.height * scale).toInt(), true)
        } finally { conn.disconnect() }
    }
}

object GroupUi {
    private val COLORS = listOf("#1D4ED8", "#0F766E", "#6D28D9", "#9F1239", "#B45309", "#15803D", "#BE185D").map(Color::parseColor)

    fun accent(ctx: Context) =
        Ui.accent(ctx.getSharedPreferences("app_settings", Context.MODE_PRIVATE).getString("accent_color", "green") ?: "green")

    /** Photo, or the first letter on a colour that stays the same for that person. */
    fun avatar(ctx: Context, id: String, name: String, photoUrl: String?, sizeDp: Int): FrameLayout = FrameLayout(ctx).apply {
        importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS
        background = Ui.oval(COLORS[Math.floorMod(id.hashCode(), COLORS.size)])
        fun fill() = FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT)
        addView(ctx.text(name.take(1).uppercase(), sizeDp * 0.4f, Color.WHITE, 700).apply { gravity = Gravity.CENTER }, fill())
        if (!photoUrl.isNullOrEmpty()) addView(ImageView(ctx).apply {
            scaleType = ImageView.ScaleType.CENTER_CROP; visibility = View.GONE
            outlineProvider = object : ViewOutlineProvider() {
                override fun getOutline(v: View, o: Outline) = o.setOval(0, 0, v.width, v.height)
            }
            clipToOutline = true
            Photos.into(this, photoUrl)
        }, fill())
    }

    /** Round back button and a title, with an optional line below it. */
    fun header(ctx: Context, title: String, sub: TextView?, backLabel: String, onBack: () -> Unit): LinearLayout = LinearLayout(ctx).apply {
        gravity = Gravity.CENTER_VERTICAL
        setPadding(ctx.dp(20), ctx.dp(12), ctx.dp(20), ctx.dp(12))
        addView(FrameLayout(ctx).apply {
            background = Ui.oval(Ui.SURFACE); isClickable = true; isFocusable = true; contentDescription = backLabel
            setOnClickListener { onBack() }
            addView(ctx.icon(R.drawable.ic_fk_back, Ui.TEXT), FrameLayout.LayoutParams(ctx.dp(22), ctx.dp(22), Gravity.CENTER))
        }, LinearLayout.LayoutParams(ctx.dp(44), ctx.dp(44)).apply { marginEnd = ctx.dp(12) })
        addView(LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            addView(ctx.text(title, 20f, Ui.TEXT, 700))
            if (sub != null) addView(sub.apply { setPadding(0, ctx.dp(3), 0, 0) })
        }, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
    }

    fun names(list: List<String>): String =
        if (list.size < 2) list.firstOrNull() ?: "" else list.dropLast(1).joinToString(", ") + " and " + list.last()
}
