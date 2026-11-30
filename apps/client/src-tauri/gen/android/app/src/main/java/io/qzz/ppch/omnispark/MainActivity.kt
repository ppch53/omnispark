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
    // §7.3: back press while the sheet is showing (launch mode process_text_sheet)
    // completes the session without a replacement and finishes, returning the
    // user to the source app's task (where ProcessTextActivity resumes and
    // delivers CANCELED). After a 续聊 promote the launch mode is main and Back
    // falls through to default behaviour instead of finishing the main UI.
    onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
      override fun handleOnBackPressed() {
        if (OmniNativeBridge.launchMode == "process_text_sheet") {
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
