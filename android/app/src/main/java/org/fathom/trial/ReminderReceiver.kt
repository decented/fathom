package org.fathom.trial

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

/** Shows a reminder when its alarm goes off, and registers the alarms again after a restart, an update of the app, a clock or zone change, or when the person grants exact alarms again (Android 12 and 12L only: from 13 the permission is granted at install and the system sends no such change). It runs nothing of the web layer: no unlock is needed to show the fixed words. */
class ReminderReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val runtime = RemindersRuntime.get(context)
        val pending = goAsync()
        runtime.worker.execute {
            try {
                val alarm = ReminderIntents.parseAlarm(intent)
                if (alarm != null) {
                    runtime.scheduler.fire(alarm.first, alarm.second)?.let { ReminderNotifier.show(runtime.context, alarm.first, it) }
                } else when (intent.action) {
                    Intent.ACTION_BOOT_COMPLETED, Intent.ACTION_MY_PACKAGE_REPLACED, Intent.ACTION_TIME_CHANGED, Intent.ACTION_TIMEZONE_CHANGED, ACTION_EXACT_STATE -> runtime.scheduler.reregister()
                }
            } catch (_: Exception) {
                // A reminder that cannot be read or shown is dropped; nothing here may crash the process.
            } finally { pending.finish() }
        }
    }
    companion object { const val ACTION_EXACT_STATE = "android.app.action.SCHEDULE_EXACT_ALARM_PERMISSION_STATE_CHANGED" }
}
