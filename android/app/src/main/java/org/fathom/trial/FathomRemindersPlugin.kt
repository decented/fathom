package org.fathom.trial

import android.Manifest
import android.app.NotificationManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.provider.Settings
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import com.getcapacitor.annotation.Permission
import com.getcapacitor.annotation.PermissionCallback
import org.json.JSONObject

/**
 * The page's door to the reminders (docs/m5-android-reminders.md). `replaceAll` takes only what the page's privacy boundary builds (opaque id, time, channel, generic words, fixed path) and
 * stores it again only after checking it. The notification permission is asked for only from `requestNotifications`, which the person's own Settings action calls.
 */
@CapacitorPlugin(name = "FathomReminders", permissions = [Permission(strings = [Manifest.permission.POST_NOTIFICATIONS], alias = "notifications")])
class FathomRemindersPlugin : Plugin() {
    private val runtime by lazy { RemindersRuntime.get(context) }
    private val prefs by lazy { context.getSharedPreferences("fathom_reminders_state", Context.MODE_PRIVATE) }

    override fun load() {
        runtime.open.offer(ReminderRules.openPathOf(activity?.intent?.action, activity?.intent?.getStringExtra(ReminderIntents.EXTRA_OPEN_PATH))); activity?.intent?.removeExtra(ReminderIntents.EXTRA_OPEN_PATH)
        // Every start of the app registers every profile's stored alarms again (the system drops them on a force-stop). It reads and writes only this native data, so it needs no unlock, and it
        // runs on the worker, ahead of any call the page makes.
        runtime.worker.execute { try { runtime.scheduler.reregisterAtStart() } catch (_: Exception) { /* the next start tries again */ } }
    }
    override fun handleOnNewIntent(intent: Intent) { runtime.open.offer(ReminderRules.openPathOf(intent.action, intent.getStringExtra(ReminderIntents.EXTRA_OPEN_PATH))); intent.removeExtra(ReminderIntents.EXTRA_OPEN_PATH) }

    private fun perform(call: PluginCall, work: () -> JSObject) {
        // Only the bundled origin may use this, as with the other plugins.
        bridge.executeOnMainThread {
            if (bridge.webView.url?.startsWith("https://localhost/") != true) { call.reject("Reminders unavailable", "NotSupported"); return@executeOnMainThread }
            runtime.worker.execute {
                try { call.resolve(work()) }
                catch (error: ReminderFailure) { call.reject("Reminder operation could not complete", error.code) }
                catch (_: Exception) { call.reject("Reminder operation could not complete", "NativeFailure") }
            }
        }
    }

    private fun notificationState(): String {
        val enabled = context.getSystemService(NotificationManager::class.java).areNotificationsEnabled()
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return if (enabled) "granted" else "denied"
        if (context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED) return if (enabled) "granted" else "denied"
        // The system asks at most twice; after that a refusal is final and only the system settings can allow it.
        val asked = prefs.getBoolean("asked", false)
        val final = asked && activity?.let { !it.shouldShowRequestPermissionRationale(Manifest.permission.POST_NOTIFICATIONS) } == true
        return if (final) "denied" else "prompt"
    }
    private fun status(): JSObject = JSObject().put("notifications", notificationState()).put("exactAlarms", runtime.alarms.exactAllowed()).put("exactAlarmsSettable", ReminderRules.exactAlarmSettingApplies(Build.VERSION.SDK_INT))

    @PluginMethod fun status(call: PluginCall) = perform(call) { status() }

    @PluginMethod fun requestNotifications(call: PluginCall) {
        bridge.executeOnMainThread {
            if (bridge.webView.url?.startsWith("https://localhost/") != true) { call.reject("Reminders unavailable", "NotSupported"); return@executeOnMainThread }
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU || notificationState() != "prompt") { call.resolve(status()); return@executeOnMainThread }
            requestPermissionForAlias("notifications", call, "notificationsResult")
        }
    }
    @PermissionCallback private fun notificationsResult(call: PluginCall) { prefs.edit().putBoolean("asked", true).apply(); call.resolve(status()) }

    @PluginMethod fun replaceAll(call: PluginCall) = perform(call) {
        val profile = call.getString("profile")
        if (!ReminderRules.validProfile(profile)) throw ReminderFailure("InvalidInput")
        val array = call.data.get("items") as? org.json.JSONArray ?: throw ReminderFailure("InvalidInput")
        if (array.length() > ReminderRules.MAX_INCOMING) throw ReminderFailure("InvalidInput")
        val items = ArrayList<StoredReminder>(array.length())
        for (index in 0 until array.length()) {
            val o = array.optJSONObject(index) ?: throw ReminderFailure("InvalidInput")
            items.add(ReminderRules.checked(o.opt("id") as? String, (o.opt("at") as? Number)?.toDouble(), o.opt("channel") as? String, o.opt("title") as? String, o.opt("body") as? String, o.opt("path") as? String))
        }
        val labels = HashMap<String, String>()
        (call.data.get("labels") as? JSONObject)?.let { l -> for (channel in ReminderRules.PATHS.keys) (l.opt(channel) as? String)?.takeIf { it.isNotBlank() }?.let { labels[channel] = it } }
        ReminderChannels.ensure(context, labels)
        val result = runtime.scheduler.replaceAll(profile!!, items)
        JSObject().put("scheduled", result.scheduled).put("waiting", result.waiting).put("exactAlarms", runtime.alarms.exactAllowed())
    }

    @PluginMethod fun clear(call: PluginCall) = perform(call) {
        val profile = call.getString("profile")
        if (!ReminderRules.validProfile(profile)) throw ReminderFailure("InvalidInput")
        runtime.scheduler.clear(profile!!)
        JSObject()
    }

    /** The start-up sweep: the page sends the whole registry, and every stored profile not in it is dropped. A missing or malformed list is refused and drops nothing. */
    @PluginMethod fun keepProfiles(call: PluginCall) = perform(call) {
        val array = call.data.opt("profiles") as? org.json.JSONArray ?: throw ReminderFailure("InvalidInput")
        val profiles = ArrayList<String>(array.length())
        for (index in 0 until array.length()) profiles.add(array.opt(index) as? String ?: throw ReminderFailure("InvalidInput"))
        runtime.scheduler.keepOnly(profiles)
        JSObject()
    }

    @PluginMethod fun takeOpenPath(call: PluginCall) = perform(call) { JSObject().put("path", runtime.open.take()) }

    @PluginMethod fun openSettings(call: PluginCall) {
        bridge.executeOnMainThread {
            if (bridge.webView.url?.startsWith("https://localhost/") != true) { call.reject("Reminders unavailable", "NotSupported"); return@executeOnMainThread }
            try {
                val page = call.getString("page")
                val pkg = context.packageName
                val intent = when {
                    page == "notifications" -> Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, pkg)
                    // Only Android 12 and 12L have this page for the app; from 13 the permission is granted at install and there is nothing to open.
                    page == "alarms" && ReminderRules.exactAlarmSettingApplies(Build.VERSION.SDK_INT) -> Intent(Settings.ACTION_REQUEST_SCHEDULE_EXACT_ALARM, Uri.parse("package:$pkg"))
                    page == "alarms" -> throw ReminderFailure("NotSupported")
                    else -> throw ReminderFailure("InvalidInput")
                }
                activity.startActivity(intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
                call.resolve()
            } catch (error: ReminderFailure) { call.reject("Reminder operation could not complete", error.code) }
            catch (_: Exception) { call.reject("Reminder operation could not complete", "NativeFailure") }
        }
    }
}
