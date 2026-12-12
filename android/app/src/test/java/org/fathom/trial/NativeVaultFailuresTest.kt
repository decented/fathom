package org.fathom.trial

import org.junit.Assert.assertEquals
import org.junit.Test
import java.security.ProviderException
import java.security.UnrecoverableKeyException
import javax.crypto.AEADBadTagException

class NativeVaultFailuresTest {
    @Test fun onlyBadBytesAreCorrupt() {
        assertEquals("Corrupt", vaultOpenFailure(AEADBadTagException("tag")).code)
        assertEquals("Corrupt", vaultOpenFailure(IllegalArgumentException("base64")).code)
    }
    @Test fun aKeystoreThatFailsForNowDestroysNothing() {
        assertEquals("NativeFailure", vaultOpenFailure(ProviderException("transient")).code)
        assertEquals("NativeFailure", vaultOpenFailure(java.security.InvalidKeyException("transient")).code)
    }
    @Test fun aKnownFailureKeepsItsCode() {
        assertEquals("KeyLost", vaultOpenFailure(VaultFailure("KeyLost")).code)
    }
    @Test fun onlyAnUnrecoverableKeyWithNoCauseIsLost() {
        assertEquals("KeyLost", vaultKeyReadFailure(UnrecoverableKeyException("gone")).code)
        assertEquals("NativeFailure", vaultKeyReadFailure(java.security.KeyStoreException("busy")).code)
    }
    /** As the Android Keystore provider reports any keystore error other than a missing key: "Failed to obtain information about key", with that error as its cause. */
    @Test fun aKeystoreErrorInsideUnrecoverableKeyDestroysNothing() {
        val wrapped = UnrecoverableKeyException("Failed to obtain information about key").apply { initCause(java.security.KeyStoreException("system error")) }
        assertEquals("NativeFailure", vaultKeyReadFailure(wrapped).code)
        val other = UnrecoverableKeyException("Failed to obtain information about key").apply { initCause(RuntimeException("daemon")) }
        assertEquals("NativeFailure", vaultKeyReadFailure(other).code)
    }
}
