package ca.looknet.familykiosk.family

import android.app.Activity
import android.content.Intent
import android.os.Build
import android.os.Bundle
import android.util.Log

/**
 * Zero-UI trampoline that immediately forwards the PackageInstaller confirmation
 * intent passed via EXTRA_INTENT. Starting an activity from Activity context is
 * always permitted, which avoids the Android 12+ background-start restriction
 * that silently drops startActivity() calls from BroadcastReceivers.
 */
class InstallTrampolineActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        val confirmIntent = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            intent.getParcelableExtra(Intent.EXTRA_INTENT, Intent::class.java)
        } else {
            @Suppress("DEPRECATION")
            intent.getParcelableExtra(Intent.EXTRA_INTENT)
        }

        if (confirmIntent != null) {
            Log.i("InstallTrampoline", "Launching PackageInstaller confirmation dialog")
            startActivity(confirmIntent)
        } else {
            Log.e("InstallTrampoline", "No EXTRA_INTENT — nothing to launch")
        }

        finish()
    }
}
