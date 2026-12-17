package ca.looknet.familykiosk.family

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInstaller
import android.util.Log

class UpdateReceiver : BroadcastReceiver() {
    private val tag = "FamilyUpdateReceiver"

    override fun onReceive(context: Context, intent: Intent?) {
        if (intent == null) return
        val status  = intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE)
        val version = intent.getIntExtra("version", 0)
        val message = intent.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE)
        val updateManager = UpdateManager(context.applicationContext)

        when (status) {
            PackageInstaller.STATUS_SUCCESS -> {
                Log.i(tag, "Install successful for v$version")
                updateManager.notifyInstallResult(success = true, version = version, detail = null)
            }
            else -> {
                Log.e(tag, "PackageInstaller status=$status message=$message")
                updateManager.notifyInstallResult(success = false, version = version, detail = message)
            }
        }
    }
}
