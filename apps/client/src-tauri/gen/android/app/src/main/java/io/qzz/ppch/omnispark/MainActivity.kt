package io.qzz.ppch.omnispark

import android.content.Intent
import android.os.Bundle
import androidx.activity.OnBackPressedCallback
import androidx.activity.enableEdgeToEdge

class MainActivity : TauriActivity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
    OmniNativeBridge.setMain(this)
    OmniNativeBridge.handleIntent(intent)
    // §7.3: back press while a process-text session is active completes it
    // without a replacement and finishes, returning the user to the source
    // app's task (where ProcessTextActivity resumes and delivers CANCELED).
    onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
      override fun handleOnBackPressed() {
        if (ProcessTextSession.active != null) {
          ProcessTextSession.complete(null)
          OmniNativeBridge.notifySessionEnded()
          finish()
        } else {
          isEnabled = false
          onBackPressedDispatcher.onBackPressed()
          isEnabled = true
        }
      }
    })
  }

  override fun onNewIntent(intent: Intent) {
    super.onNewIntent(intent)
    OmniNativeBridge.handleIntent(intent)
  }

  override fun onResume() {
    super.onResume()
    OmniNativeBridge.setMain(this)
  }

  override fun onDestroy() {
    OmniNativeBridge.clearMain(this)
    super.onDestroy()
  }
}
