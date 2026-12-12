package org.fathom.trial

/** The only files the save picker may create: a backup (`.fathom`), a calendar export (`.ics`) and an evidence file (`.fathom-proof`, spec 10 §4), each with its own
 * media type and never another's. The name is 1 to 128 characters with no control character or path or reserved character. */
internal fun saveAllowed(name: String, mime: String): Boolean {
    if (name.length !in 1..128 || name.any { it.code < 32 || it in "\\/:*?\"<>|" }) return false
    return mime == "application/octet-stream" && name.endsWith(".fathom", true) ||
        mime == "text/calendar" && name.endsWith(".ics", true) ||
        mime == "application/octet-stream" && name.endsWith(".fathom-proof", true)
}
