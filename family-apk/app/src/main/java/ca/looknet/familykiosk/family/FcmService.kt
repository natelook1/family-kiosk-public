package ca.looknet.familykiosk.family

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.SharedPreferences
import android.content.Intent
import android.media.AudioAttributes
import android.media.RingtoneManager
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.Person
import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.cancel
import androidx.security.crypto.EncryptedSharedPreferences
import androidx.security.crypto.MasterKey
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch

class FcmService : FirebaseMessagingService() {

    private val serviceScope = CoroutineScope(Dispatchers.IO + SupervisorJob())

    override fun onNewToken(token: String) {
        // 1. Use your secure encrypted preferences container instead of legacy file
        val prefs = SecurityUtils.getSecurePrefs(this)
        prefs.edit().putString("fcm_token", token).apply()

        val deviceId = prefs.getString("device_id", null) ?: return
        val deviceToken = prefs.getString("device_token", "") ?: ""

        // 2. Delegate the network task cleanly via Retrofit
        serviceScope.launch {
            runCatching {
                NetworkClient.api.updateFcmToken(deviceId, deviceToken, FcmTokenPayload(token))
            }
        }
    }

    override fun onDestroy() {
        serviceScope.cancel()
        super.onDestroy()
    }

    override fun onMessageReceived(message: RemoteMessage) {
        val data = message.data

        if (data["type"] == "update_check") {
            UpdateManager(this).checkAndUpdate()
            return
        }

        // The patient's call ended before anyone here answered: stop ringing, leave a missed call.
        if (data["type"] == "call_cancelled") {
            val room = data["roomName"] ?: return
            (getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager).cancel(CALL_NOTIF_ID)
            IncomingCallActivity.cancelIfRinging(room)
            if (data["missed"] == "1") showMissedCall(this, data["patientName"] ?: "Someone", room)
            return
        }

        if (data["type"] == "family_message") {
            MainActivity.current?.groupChanged()
            val chat = MessagesActivity.onScreen
            if (chat != null) chat.pushArrived() else showMessage(this, data)
            return
        }
        if (data["type"] == "waiting_room_invite") {
            MainActivity.current?.groupChanged()
            if (!WaitingRoom.joined) showInvite(this, data)
            return
        }

        val room    = data["roomName"]    ?: return
        val patient = data["patientName"] ?: "Someone"
        val contact = data["contactName"] ?: ""

        // The call notification is always posted: it carries the ringtone. Android blocks startActivity()
        // from the background even for a high-priority push, so relying on it lost calls silently
        // whenever the phone was in use in another app.
        if (FamilyApp.inFront) {
            // Our own app is on screen: the call screen opens, and a banner on top of it would be a double.
            showIncomingCall(this, room, patient, contact, Ring.SCREEN)
            startActivity(
                Intent(this, IncomingCallActivity::class.java).apply {
                    putExtra("room_name",    room)
                    putExtra("patient_name", patient)
                    putExtra("contact_name", contact)
                    flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP
                }
            )
        } else {
            showIncomingCall(this, room, patient, contact, Ring.BANNER)
        }
    }

    /** BANNER: ring, banner, full screen when locked. SCREEN: ring only, the call screen is open.
     *  SILENCED: no sound, stays in the shade so the call can still be answered. */
    enum class Ring { BANNER, SCREEN, SILENCED }

    companion object {
        const val CALL_NOTIF_ID = 1001

        /** Post (or replace) the call notification. One ID, so a new mode replaces the old one. */
        fun showIncomingCall(ctx: Context, roomName: String, patientName: String, contactName: String, mode: Ring) {
            val nm = ctx.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager

            val channelId = when (mode) {
                Ring.BANNER  -> "incoming_calls_v6"
                Ring.SCREEN  -> "incoming_calls_open_v1"
                Ring.SILENCED -> "incoming_calls_silenced_v1"
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                for (old in listOf("incoming_video_calls", "incoming_calls_v2", "incoming_calls_v3", "incoming_calls_v4", "incoming_calls_v5"))
                    nm.deleteNotificationChannel(old)
                val channel = when (mode) {
                    // High importance is required for the banner and the full-screen intent.
                    Ring.BANNER   -> NotificationChannel(channelId, "Incoming Calls", NotificationManager.IMPORTANCE_HIGH)
                    // Default importance rings without a banner.
                    Ring.SCREEN   -> NotificationChannel(channelId, "Incoming calls while the app is open", NotificationManager.IMPORTANCE_DEFAULT)
                    Ring.SILENCED -> NotificationChannel(channelId, "Silenced calls", NotificationManager.IMPORTANCE_LOW)
                }
                channel.description = "Video call notifications"
                if (mode != Ring.SILENCED) {
                    // The notification is the ringer, so a call is heard even when only the banner shows.
                    channel.setSound(
                        RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE),
                        AudioAttributes.Builder()
                            .setUsage(AudioAttributes.USAGE_NOTIFICATION_RINGTONE)
                            .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                            .build()
                    )
                    channel.enableVibration(true)
                    channel.vibrationPattern = longArrayOf(0, 1000, 1000)
                }
                nm.createNotificationChannel(channel)
            }

            // Tap notification body → open IncomingCallActivity
            val callIntent = Intent(ctx, IncomingCallActivity::class.java).apply {
                putExtra("room_name",    roomName)
                putExtra("patient_name", patientName)
                putExtra("contact_name", contactName)
                flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP
            }
            val contentPi = PendingIntent.getActivity(
                ctx, 0, callIntent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            )

            // Accept action
            val acceptIntent = Intent(ctx, IncomingCallActivity::class.java).apply {
                putExtra("room_name",    roomName)
                putExtra("patient_name", patientName)
                putExtra("contact_name", contactName)
                putExtra("auto_accept",  true)
                flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP
            }
            val acceptPi = PendingIntent.getActivity(
                ctx, 1, acceptIntent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            )

            // Decline action
            val declinePi = PendingIntent.getBroadcast(
                ctx, 2,
                Intent(ctx, DeclineReceiver::class.java)
                    .putExtra("notification_id", CALL_NOTIF_ID)
                    .putExtra("room_name", roomName),
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            )

            val notif = NotificationCompat.Builder(ctx, channelId)
                .setSmallIcon(android.R.drawable.ic_menu_call)
                .setContentTitle("$patientName is calling")
                .setContentText("Tap to answer")
                .setPriority(NotificationCompat.PRIORITY_HIGH)
                .setCategory(NotificationCompat.CATEGORY_CALL)
                .setContentIntent(contentPi)
                .apply { if (mode == Ring.BANNER) setFullScreenIntent(contentPi, true) }
                .addAction(android.R.drawable.ic_menu_call, "Answer", acceptPi)
                .addAction(android.R.drawable.ic_delete,    "Decline", declinePi)
                .setAutoCancel(true)
                .setOngoing(true)
                .setTimeoutAfter(60_000) // in case the call_cancelled push never arrives
                .build()
            if (mode != Ring.SILENCED) notif.flags = notif.flags or Notification.FLAG_INSISTENT // repeat the ringtone until answered or cancelled

            nm.notify(CALL_NOTIF_ID, notif)
        }

        /** "Missed call from <patient>", tap opens the app (Call button on the home screen).
         *  One notification per call: the push and the local ring timeout can both post it. */
        fun showMissedCall(ctx: Context, patientName: String, roomName: String) {
            val nm = ctx.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            val channelId = "missed_calls"
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                nm.createNotificationChannel(
                    NotificationChannel(channelId, "Missed calls", NotificationManager.IMPORTANCE_DEFAULT)
                        .apply { description = "Calls you didn't answer" }
                )
            }
            val open = PendingIntent.getActivity(
                ctx, 3,
                Intent(ctx, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP),
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            )
            val time = java.text.DateFormat.getTimeInstance(java.text.DateFormat.SHORT).format(java.util.Date())
            val notif = NotificationCompat.Builder(ctx, channelId)
                .setSmallIcon(android.R.drawable.sym_call_missed)
                .setContentTitle("Missed call from $patientName")
                .setContentText("$time · Tap to call back")
                .setCategory(NotificationCompat.CATEGORY_MISSED_CALL)
                .setContentIntent(open)
                .setAutoCancel(true)
                .build()
            nm.notify("missed:$roomName", MISSED_NOTIF_ID, notif)
        }
        const val MISSED_NOTIF_ID = 1003
        const val MESSAGE_NOTIF_ID = 1004
        const val INVITE_NOTIF_ID = 1005
        private const val INVITE_MS = 15 * 60_000L

        private fun open(ctx: Context, request: Int, screen: Class<*>): PendingIntent = PendingIntent.getActivity(
            ctx, request,
            // Plain NEW_TASK: clearing the task would end a call that is running in it
            Intent(ctx, screen).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        private fun channel(nm: NotificationManager, id: String, name: String, about: String) {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O)
                nm.createNotificationChannel(NotificationChannel(id, name, NotificationManager.IMPORTANCE_HIGH).apply { description = about })
        }

        /** One notification for the family chat; new messages are added to it until it is opened. */
        private fun showMessage(ctx: Context, data: Map<String, String>) {
            val nm = ctx.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            channel(nm, "family_messages", "Family messages", "Messages from your family")
            val shown = runCatching { nm.activeNotifications.firstOrNull { it.id == MESSAGE_NOTIF_ID }?.notification }.getOrNull()
            val style = shown?.let { NotificationCompat.MessagingStyle.extractMessagingStyleFromNotification(it) }
                ?: NotificationCompat.MessagingStyle(Person.Builder().setName("You").build())
                    .setConversationTitle("Family messages").setGroupConversation(true)
            val at = data["at"]?.toLongOrNull() ?: System.currentTimeMillis()
            style.addMessage(data["body"] ?: "", at, Person.Builder().setName(data["senderName"] ?: "Family").build())
            nm.notify(MESSAGE_NOTIF_ID, NotificationCompat.Builder(ctx, "family_messages")
                .setSmallIcon(R.drawable.ic_fk_chat)
                .setStyle(style)
                .setPriority(NotificationCompat.PRIORITY_HIGH)
                .setCategory(NotificationCompat.CATEGORY_MESSAGE)
                .setContentIntent(open(ctx, 4, MessagesActivity::class.java))
                .setAutoCancel(true)
                .build())
        }

        fun clearMessages(ctx: Context) =
            (ctx.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager).cancel(MESSAGE_NOTIF_ID)

        private fun showInvite(ctx: Context, data: Map<String, String>) {
            // Delivered late (the phone was off): nobody is waiting any more
            val sent = data["at"]?.toLongOrNull() ?: return
            if (System.currentTimeMillis() - sent > INVITE_MS) return
            val nm = ctx.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            channel(nm, "waiting_room", "Waiting room invitations", "When someone asks you to join a family call")
            nm.notify(INVITE_NOTIF_ID, NotificationCompat.Builder(ctx, "waiting_room")
                .setSmallIcon(R.drawable.ic_fk_people)
                .setContentTitle(data["title"])
                .setContentText(data["body"])
                .setPriority(NotificationCompat.PRIORITY_HIGH)
                .setContentIntent(open(ctx, 5, WaitingRoomActivity::class.java))
                .setAutoCancel(true)
                .setTimeoutAfter(INVITE_MS)
                .build())
        }
    }
}
