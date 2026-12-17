package ca.looknet.familykiosk.family

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.os.Build
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.content.FileProvider
import kotlinx.coroutines.*
import java.io.File
import java.security.MessageDigest

class UpdateManager(private val context: Context) {

    private val tag     = "FamilyUpdate"
    private val nm      = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
    private val notifId get() = NOTIF_ID
    private val channel = "update_progress"
    private val api = NetworkClient.api
    private val downloadApi = NetworkClient.downloadApi

    private fun ensureChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            nm.createNotificationChannel(
                NotificationChannel(channel, "App Updates", NotificationManager.IMPORTANCE_LOW)
            )
        }
    }

    private fun notify(text: String, ongoing: Boolean = true) {
        ensureChannel()
        val notif = NotificationCompat.Builder(context, channel)
            .setSmallIcon(android.R.drawable.stat_sys_download)
            .setContentTitle("Family App Update")
            .setContentText(text)
            .setOngoing(ongoing)
            .setAutoCancel(!ongoing)
            .build()
        nm.notify(notifId, notif)
        Log.i(tag, text)
    }

    private fun notifyDone(text: String) {
        ensureChannel()
        val notif = NotificationCompat.Builder(context, channel)
            .setSmallIcon(android.R.drawable.stat_sys_download_done)
            .setContentTitle("Family App Update")
            .setContentText(text)
            .setOngoing(false)
            .setAutoCancel(true)
            .build()
        nm.notify(notifId, notif)
        Log.i(tag, text)
    }

    private fun notifyError(text: String) {
        ensureChannel()
        val notif = NotificationCompat.Builder(context, channel)
            .setSmallIcon(android.R.drawable.stat_notify_error)
            .setContentTitle("Family App Update Failed")
            .setContentText(text)
            .setStyle(NotificationCompat.BigTextStyle().bigText(text))
            .setOngoing(false)
            .setAutoCancel(true)
            .build()
        nm.notify(notifId, notif)
        Log.e(tag, text)
    }

    fun checkAndUpdate() {
        CoroutineScope(Dispatchers.IO + SupervisorJob()).launch {
            Log.i(tag, "checkAndUpdate() — current versionCode=${BuildConfig.VERSION_CODE}")
            val release = runCatching { fetchLatest() }.getOrElse {
                notifyError("Version check failed: ${it.javaClass.simpleName}: ${it.message}")
                Log.e(tag, "Version check exception", it)
                return@launch
            }
            Log.i(tag, "Server version=${release.version}, local=${BuildConfig.VERSION_CODE}")
            if (release.version > BuildConfig.VERSION_CODE) {
                notify("Downloading v${release.version}…")
                report("downloading", release.version)
                downloadAndInstall(release)
            } else {
                Log.d(tag, "Up to date (v${BuildConfig.VERSION_CODE})")
                nm.cancel(notifId)
            }
        }
    }

    private suspend fun fetchLatest(): Release {
        val response = api.fetchLatestRelease()
        if (response.isSuccessful) {
            return response.body()!!
        } else {
            throw Exception("HTTP ${response.code()} during version check")
        }
    }

    private suspend fun downloadAndInstall(release: Release) {
        val apkFile = File(context.cacheDir, "family-update-v${release.version}.apk")
        try {
            val downloadUrl = NetworkClient.apiBase + "family/apk/download"
            Log.i(tag, "Downloading from $downloadUrl (release url: ${release.url})")
            val responseBody = downloadApi.downloadFile(downloadUrl)

            responseBody.byteStream().use { input ->
                apkFile.outputStream().use { output ->
                    input.copyTo(output)
                }
            }

            Log.i(tag, "Downloaded ${apkFile.length()} bytes to ${apkFile.path}")

            notify("Verifying download…")
            val digest = MessageDigest.getInstance("SHA-256")
            apkFile.inputStream().use { digest.update(it.readBytes()) }
            val computed = digest.digest().joinToString("") { "%02x".format(it) }
            Log.i(tag, "SHA-256 computed : $computed")
            Log.i(tag, "SHA-256 expected : ${release.sha256}")
            if (!computed.equals(release.sha256, ignoreCase = true)) {
                report("failed", release.version, "sha256 mismatch")
                notifyError("SHA-256 mismatch — update aborted\nExpected: ${release.sha256.take(16)}…\nGot:      ${computed.take(16)}…")
                apkFile.delete()
                return
            }

            notify("v${release.version} ready — tap to install")
            report("ready", release.version)
            promptInstall(apkFile, release.version)
        } catch (e: Exception) {
            notifyError("Download/install failed: ${e.javaClass.simpleName}: ${e.message}")
            Log.e(tag, "downloadAndInstall exception", e)
            report("failed", release.version, "${e.javaClass.simpleName}: ${e.message}")
            apkFile.delete()
        }
    }

    private fun promptInstall(apkFile: File, version: Int) {
        val apkUri = FileProvider.getUriForFile(
            context,
            "${context.packageName}.fileprovider",
            apkFile
        )
        val installIntent = Intent(Intent.ACTION_INSTALL_PACKAGE).apply {
            setDataAndType(apkUri, "application/vnd.android.package-archive")
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            putExtra(Intent.EXTRA_NOT_UNKNOWN_SOURCE, true)
            putExtra(Intent.EXTRA_RETURN_RESULT, true)
        }

        // Try direct launch via trampoline (works if app is in the foreground)
        val trampolineIntent = Intent(context, InstallTrampolineActivity::class.java).apply {
            putExtra(Intent.EXTRA_INTENT, installIntent)
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        try {
            context.startActivity(trampolineIntent)
            Log.i(tag, "Launched install dialog directly for v$version")
            return
        } catch (e: Exception) {
            Log.w(tag, "Direct startActivity blocked, falling back to notification: ${e.message}")
        }

        // Fallback: post a high-priority notification the user taps to confirm
        val nm2 = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        val installChannel = "update_install"
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            nm2.createNotificationChannel(
                NotificationChannel(installChannel, "App Install", NotificationManager.IMPORTANCE_HIGH)
            )
        }
        val pi = PendingIntent.getActivity(
            context, version,
            trampolineIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        val notif = NotificationCompat.Builder(context, installChannel)
            .setSmallIcon(android.R.drawable.stat_sys_download_done)
            .setContentTitle("Family App v$version ready to install")
            .setContentText("Tap to install the update")
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setAutoCancel(true)
            .setContentIntent(pi)
            .build()
        nm2.notify(NOTIF_ID + 1, notif)
        Log.i(tag, "Install notification posted for v$version")
    }

    /** Tell the server which OTA step this phone reached. Best effort: never blocks or throws. */
    private suspend fun report(status: String, version: Int, detail: String? = null) =
        reportUpdateStatus(context, status, version, detail)

    companion object {
        const val NOTIF_ID = 2001

        suspend fun reportUpdateStatus(context: Context, status: String, version: Int, detail: String? = null) {
            runCatching {
                val prefs = SecurityUtils.getSecurePrefs(context)
                val deviceId = prefs.getString("device_id", null) ?: return
                val token = prefs.getString("device_token", "") ?: ""
                NetworkClient.api.reportUpdateStatus(deviceId, token, UpdateStatusPayload(status, version, detail))
            }.onFailure { Log.w("FamilyUpdate", "update-status report failed: ${it.message}") }
        }
    }

    fun notifyInstallResult(success: Boolean, version: Int, detail: String?) {
        if (success) {
            notifyDone("v$version installed successfully")
        } else {
            notifyError("Install failed (v$version): ${detail ?: "unknown error"}")
            CoroutineScope(Dispatchers.IO).launch { reportUpdateStatus(context, "failed", version, detail) }
        }
    }
}
