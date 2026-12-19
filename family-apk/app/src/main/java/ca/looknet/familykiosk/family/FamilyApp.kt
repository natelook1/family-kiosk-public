package ca.looknet.familykiosk.family

import android.app.Activity
import android.app.Application
import android.os.Bundle

/** Knows whether one of our own screens is in front right now (decides how a call is shown). */
class FamilyApp : Application(), Application.ActivityLifecycleCallbacks {
    private var started = 0
    override fun onCreate() { super.onCreate(); app = this; registerActivityLifecycleCallbacks(this) }
    override fun onActivityResumed(a: Activity) { front = a }
    override fun onActivityPaused(a: Activity)  { if (front === a) front = null }
    override fun onActivityCreated(a: Activity, s: Bundle?) {}
    override fun onActivityStarted(a: Activity) { if (started++ == 0) WaitingRoom.onAppVisible(true) }
    override fun onActivityStopped(a: Activity) { if (--started == 0) WaitingRoom.onAppVisible(false) }
    override fun onActivitySaveInstanceState(a: Activity, s: Bundle) {}
    override fun onActivityDestroyed(a: Activity) {}

    companion object {
        lateinit var app: FamilyApp
            private set
        @Volatile var front: Activity? = null
            private set
        val inFront: Boolean get() = front != null
    }
}
