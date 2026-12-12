package org.fathom.trial

/** A provider's optional display label never grants access or chooses the write path.
 * Missing, invalid or refused metadata must not turn a successful save into a failure. */
internal fun readDocumentDisplayName(read: () -> String?): String? = try {
    read()?.takeIf { name -> name.length in 1..512 && !name.isBlank() && name.none { it.code < 32 || it.code == 127 } }
} catch (_: Exception) { null }
