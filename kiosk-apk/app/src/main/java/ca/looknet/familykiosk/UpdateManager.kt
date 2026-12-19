package ca.looknet.familykiosk

import android.app.PendingIntent
import android.app.admin.DevicePolicyManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInstaller
import android.os.Build
import android.util.Log
import kotlinx.coroutines.*
import org.json.JSONObject
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest
import java.util.concurrent.atomic.AtomicBoolean

class UpdateManager(private val context: Context) {

    private val tag = "UpdateManager"

    companion object {
        private val installing = AtomicBoolean(false)
        // A committed install that hasn't replaced us within this window failed silently
        // (no callback, or a confirm prompt the kiosk lock hid): retry instead of waiting forever.
        private const val STALE_LOCK_MS = 20 * 60_000L
        fun lockFile(context: Context, version: Int) = File(context.filesDir, "update-v$version.lock")
    }

    private fun report(level: String, message: String) =
        KioskCallService.remoteLog(context, level, tag, "[v${BuildConfig.VERSION_CODE}] $message")

    data class Release(val version: Int, val url: String, val sha256: String)

    fun checkAndUpdate() {
        CoroutineScope(Dispatchers.IO + SupervisorJob()).launch {
            val release = runCatching { fetchLatest() }.getOrElse {
                report("W", "Version check failed: ${it.message}")
                return@launch
            }
            if (release.version > BuildConfig.VERSION_CODE) {
                val lockFile = lockFile(context, release.version)
                if (lockFile.exists() && System.currentTimeMillis() - lockFile.lastModified() > STALE_LOCK_MS) {
                    report("W", "Install of v${release.version} committed ${(System.currentTimeMillis() - lockFile.lastModified()) / 60_000} min ago but never applied; retrying")
                    lockFile.delete()
                }
                if (!lockFile.createNewFile()) {
                    report("I", "Version ${release.version} already committed, waiting for the system to apply it")
                    return@launch
                }
                report("I", "New version ${release.version} available (current ${BuildConfig.VERSION_CODE}), downloading")
                downloadAndInstall(release)
            } else {
                // Clean up any stale lock files from previous versions
                context.filesDir.listFiles { f -> f.name.startsWith("update-v") && f.name.endsWith(".lock") }
                    ?.forEach { it.delete() }
                Log.d(tag, "Up to date (version ${BuildConfig.VERSION_CODE})")
            }
        }
    }

    private fun fetchLatest(): Release {
        val conn = URL("${BuildConfig.API_BASE}/kiosk/apk/latest").openConnection() as HttpURLConnection
        conn.connectTimeout = 10_000
        conn.readTimeout    = 10_000
        val json = JSONObject(conn.inputStream.bufferedReader().readText())
        return Release(
            version = json.getInt("version"),
            url     = json.optString("url"),
            sha256  = json.optString("sha256"),
        )
    }

    private fun downloadAndInstall(release: Release) {
        if (!installing.compareAndSet(false, true)) {
            Log.i(tag, "Install already in progress — skipping duplicate")
            return
        }
        val apkFile = File(context.cacheDir, "update-v${release.version}.apk")
        try {
            val conn = URL(release.url).openConnection() as HttpURLConnection
            conn.connectTimeout = 15_000
            conn.readTimeout    = 120_000
            conn.inputStream.use { input -> apkFile.outputStream().use { input.copyTo(it) } }

            // Verify SHA-256
            val digest = MessageDigest.getInstance("SHA-256")
            apkFile.inputStream().use { digest.update(it.readBytes()) }
            val computed = digest.digest().joinToString("") { "%02x".format(it) }
            if (!computed.equals(release.sha256, ignoreCase = true)) {
                report("E", "SHA-256 mismatch for v${release.version}, aborting install")
                apkFile.delete()
                lockFile(context, release.version).delete()
                installing.set(false)
                return
            }
            report("I", "Downloaded v${release.version} (${apkFile.length()} bytes), SHA-256 OK, installing")

            installApk(apkFile)
        } catch (e: Exception) {
            report("E", "Download/install of v${release.version} failed: ${e.message}")
            apkFile.delete()
            File(context.filesDir, "update-v${release.version}.lock").delete()
            installing.set(false)
        }
    }

    private fun installApk(apkFile: File) {
        val installer = context.packageManager.packageInstaller

        // Log any sessions already queued from previous attempts
        val existing = installer.mySessions
        if (existing.isNotEmpty()) {
            Log.w(tag, "Abandoning ${existing.size} stale session(s) before new install")
            existing.forEach { info ->
                runCatching { installer.abandonSession(info.sessionId) }
            }
        }

        val dpm = context.getSystemService(Context.DEVICE_POLICY_SERVICE) as DevicePolicyManager
        val isDeviceOwner = dpm.isDeviceOwnerApp(context.packageName)
        report("I", "installApk: isDeviceOwner=$isDeviceOwner sdk=${Build.VERSION.SDK_INT} file=${apkFile.name}")

        val params = PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL)
        params.setAppPackageName(context.packageName)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            params.setRequireUserAction(PackageInstaller.SessionParams.USER_ACTION_NOT_REQUIRED)
        }
        val sessionId = installer.createSession(params)
        Log.i(tag, "Created install session $sessionId for ${apkFile.name}")
        installer.openSession(sessionId).use { session ->
            session.openWrite("package", 0, apkFile.length()).use { out ->
                apkFile.inputStream().copyTo(out)
                session.fsync(out)
            }
            val pi = PendingIntent.getBroadcast(
                context, sessionId,
                Intent(context, UpdateReceiver::class.java),
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_MUTABLE
            )
            session.commit(pi.intentSender)
        }
        report("I", "Install session $sessionId committed, awaiting the system's result")

        // Device Owner apps can trigger a reboot to apply the update silently.
        // If UpdateReceiver never fires, the system is deferring to next boot — force it now.
        if (isDeviceOwner) {
            Thread.sleep(3000)
            val admin = ComponentName(context, DeviceAdminReceiver::class.java)
            runCatching {
                Log.i(tag, "Triggering DPM reboot to apply update")
                dpm.reboot(admin)
            }.onFailure {
                Log.e(tag, "DPM reboot failed: ${it.message}")
            }
        }
    }
}
