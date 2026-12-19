package ca.looknet.familykiosk.family

import android.app.NotificationManager
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull

class DeclineReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val notifId = intent.getIntExtra("notification_id", FcmService.CALL_NOTIF_ID)
        val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        nm.cancel(notifId)

        // Tell the server, so the patient's tablet stops ringing.
        val room = intent.getStringExtra("room_name")?.takeIf { it.isNotEmpty() } ?: return
        IncomingCallActivity.cancelIfRinging(room)
        val prefs       = SecurityUtils.getSecurePrefs(context)
        val deviceId    = prefs.getString("device_id",    "") ?: ""
        val deviceToken = prefs.getString("device_token", "") ?: ""
        if (deviceId.isEmpty()) return
        val pending = goAsync()
        CoroutineScope(Dispatchers.IO).launch {
            try {
                withTimeoutOrNull(8_000) { runCatching { NetworkClient.api.declineCall(deviceId, deviceToken, DeclineRequest(room)) } }
            } finally { pending.finish() }
        }
    }
}
