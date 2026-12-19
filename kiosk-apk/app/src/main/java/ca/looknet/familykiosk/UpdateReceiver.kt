package ca.looknet.familykiosk

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInstaller
import android.util.Log

class UpdateReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val status  = intent.getIntExtra(PackageInstaller.EXTRA_STATUS, -1)
        val message = intent.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE)
        val log = { level: String, msg: String -> KioskCallService.remoteLog(context, level, "UpdateReceiver", "[v${BuildConfig.VERSION_CODE}] $msg") }
        when (status) {
            PackageInstaller.STATUS_SUCCESS ->
                log("I", "APK installed successfully")
            PackageInstaller.STATUS_PENDING_USER_ACTION -> {
                // A device-owner install shouldn't ask; if it does, the kiosk lock can hide the
                // prompt, so say so loudly. The stale-lock retry in UpdateManager tries again.
                log("W", "Install needs user confirmation (status=$status): $message; launching confirm screen")
                val confirmIntent = intent.getParcelableExtra<Intent>(Intent.EXTRA_INTENT)
                confirmIntent?.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                confirmIntent?.let { runCatching { context.startActivity(it) }.onFailure { e -> log("E", "Could not show confirm screen: ${e.message}") } }
            }
            else -> {
                log("E", "Install failed (status=$status): $message")
                // Let the next check retry this version.
                context.filesDir.listFiles { f -> f.name.startsWith("update-v") && f.name.endsWith(".lock") }?.forEach { it.delete() }
            }
        }
    }
}
