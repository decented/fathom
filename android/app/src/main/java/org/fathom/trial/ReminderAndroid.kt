package org.fathom.trial

import android.app.AlarmManager
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import java.util.concurrent.Executors

/** The Android side of the reminders (docs/m5-android-reminders.md): alarms, notification channels, notifications. The decisions are in ReminderModel.kt. */
internal object ReminderIntents {
    const val ACTION_ALARM = "org.fathom.trial.REMINDER_ALARM"
    const val EXTRA_OPEN_PATH = "org.fathom.trial.OPEN_PATH"
    /** An opaque URI per alarm makes each pending intent distinct and findable again from the profile and id alone (extras do not count, and request codes could collide). */
    fun alarmData(profile: String, id: String): Uri = Uri.fromParts("fathom-reminder", "$profile/$id", null)
    fun parseAlarm(intent: Intent): Pair<String, String>? {
        if (intent.action != ACTION_ALARM) return null
        val parts = intent.data?.takeIf { it.scheme == "fathom-reminder" }?.schemeSpecificPart?.split("/") ?: return null
        if (parts.size != 2 || !ReminderRules.validProfile(parts[0]) || !ReminderRules.validId(parts[1])) return null
        return parts[0] to parts[1]
    }
}

internal class AndroidAlarms(private val context: Context) : AlarmPort {
    private val manager: AlarmManager = context.getSystemService(AlarmManager::class.java)

    /** Exact alarms where the system allows them; the inexact fallback otherwise (which can arrive up to about an hour late). Before Android 12 they are always allowed; from Android 13 Fathom holds USE_EXACT_ALARM, granted at install, so this is true there unless the system still refuses (the fallback stays for that); on 12 and 12L the person can revoke SCHEDULE_EXACT_ALARM. Android's own limit on pending alarms throws IllegalStateException; the scheduler catches it for each alarm. */
    fun exactAllowed(): Boolean = Build.VERSION.SDK_INT < Build.VERSION_CODES.S || manager.canScheduleExactAlarms()

    private fun intent(profile: String, id: String) = Intent(ReminderIntents.ACTION_ALARM).setClass(context, ReminderReceiver::class.java).setData(ReminderIntents.alarmData(profile, id))
    override fun set(profile: String, item: StoredReminder, triggerAt: Long) {
        val pending = PendingIntent.getBroadcast(context, 0, intent(profile, item.id), PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        if (exactAllowed()) {
            try { manager.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, triggerAt, pending); return }
            catch (_: SecurityException) { /* the permission was withdrawn a moment ago */ }
        }
        manager.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, triggerAt, pending)
    }
    override fun dismissAll(profile: String) {
        val notifications = context.getSystemService(NotificationManager::class.java)
        val tag = ReminderRules.notificationTag(profile)
        for (posted in notifications.activeNotifications) if (posted.tag == tag) notifications.cancel(tag, posted.id)
    }
    override fun cancel(profile: String, id: String) {
        val pending = PendingIntent.getBroadcast(context, 0, intent(profile, id), PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_NO_CREATE) ?: return
        manager.cancel(pending); pending.cancel()
    }
}

internal object ReminderChannels {
    private fun channelId(channel: String) = "fathom-$channel"
    private fun fallback(context: Context, channel: String): String = context.getString(when (channel) {
        "deadlines" -> R.string.reminder_channel_deadlines
        "log" -> R.string.reminder_channel_log
        else -> R.string.reminder_channel_calendar
    })
    /** Creates the three channels, or renames them to the words the page passes (in the person's language). Without words, a channel that exists is left as it is, so the page's names are not undone. */
    fun ensure(context: Context, labels: Map<String, String> = emptyMap()) {
        val manager = context.getSystemService(NotificationManager::class.java)
        for (channel in ReminderRules.PATHS.keys) {
            val given = labels[channel]?.takeIf { it.isNotBlank() && it.length <= 64 }
            if (given == null && manager.getNotificationChannel(channelId(channel)) != null) continue
            val name = given ?: fallback(context, channel)
            val made = NotificationChannel(channelId(channel), name, NotificationManager.IMPORTANCE_DEFAULT)
            made.lockscreenVisibility = Notification.VISIBILITY_PRIVATE
            manager.createNotificationChannel(made)
        }
    }
    fun id(channel: String) = channelId(channel)
}

internal object ReminderNotifier {
    fun show(context: Context, profile: String, item: StoredReminder) {
        val manager = context.getSystemService(NotificationManager::class.java)
        if (!manager.areNotificationsEnabled()) return
        ReminderChannels.ensure(context)
        // Tapping opens the app on a fixed screen. No family data is opened before unlock; the page asks for this path once a profile is open.
        val open = Intent(context, MainActivity::class.java).setAction(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER)
            .setFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP).putExtra(ReminderIntents.EXTRA_OPEN_PATH, item.path)
            .setData(Uri.fromParts("fathom-open", item.path, null))
        val tap = PendingIntent.getActivity(context, 0, open, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        val notification = Notification.Builder(context, ReminderChannels.id(item.channel))
            .setSmallIcon(R.drawable.ic_stat_fathom).setContentTitle(item.title).setContentText(item.body)
            .setCategory(Notification.CATEGORY_REMINDER).setVisibility(Notification.VISIBILITY_PRIVATE)
            .setContentIntent(tap).setAutoCancel(true).setShowWhen(true).setWhen(item.at).build()
        // A tag from the profile and a number from the id: the id itself is not what a notification listener sees, and the tag lets one profile's notifications be removed (clear).
        manager.notify(ReminderRules.notificationTag(profile), ReminderRules.notificationNumber(item.id), notification)
    }
}

/** One scheduler and one worker thread for the process, shared by the plugin and the receiver. */
internal class RemindersRuntime private constructor(val context: Context) {
    val alarms = AndroidAlarms(context)
    val scheduler = ReminderScheduler(ReminderStore(java.io.File(context.filesDir, "fathom-reminders")), alarms) { System.currentTimeMillis() }
    val worker = Executors.newSingleThreadExecutor()
    val open = OpenRequest { System.currentTimeMillis() }
    companion object {
        @Volatile private var instance: RemindersRuntime? = null
        fun get(context: Context): RemindersRuntime = instance ?: synchronized(this) { instance ?: RemindersRuntime(context.applicationContext).also { instance = it } }
    }
}
