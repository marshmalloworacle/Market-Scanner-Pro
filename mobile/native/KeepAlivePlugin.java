package com.oilquest.marketscannerpro;

import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.os.Handler;
import android.os.Looper;
import android.os.PowerManager;
import android.provider.Settings;
import android.view.View;
import android.webkit.WebView;

import androidx.core.content.ContextCompat;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/** Lets the web app start/stop the background service and ask for unrestricted battery use. */
@CapacitorPlugin(name = "KeepAlive")
public class KeepAlivePlugin extends Plugin {
    private final Handler handler = new Handler(Looper.getMainLooper());
    private boolean on = false;

    // While the service is on, keep the web view "visible" so its timers are not slowed down in the background.
    private final Runnable tick = new Runnable() {
        @Override
        public void run() {
            if (!on) return;
            keepPageRunning();
            handler.postDelayed(this, 10000);
        }
    };

    private void keepPageRunning() {
        try {
            WebView wv = getBridge().getWebView();
            wv.onResume();
            wv.resumeTimers();
            wv.dispatchWindowVisibilityChanged(View.VISIBLE);
        } catch (Exception ignored) {
            // best effort
        }
    }

    @Override
    protected void handleOnPause() {
        if (on) keepPageRunning();
    }

    @Override
    protected void handleOnStop() {
        if (on) keepPageRunning();
    }

    private JSObject status() {
        JSObject r = new JSObject();
        r.put("running", KeepAliveService.running);
        PowerManager pm = (PowerManager) getContext().getSystemService(Context.POWER_SERVICE);
        r.put("unrestricted", pm != null && pm.isIgnoringBatteryOptimizations(getContext().getPackageName()));
        return r;
    }

    @PluginMethod
    public void start(PluginCall call) {
        try {
            Intent i = new Intent(getContext(), KeepAliveService.class);
            if (call.hasOption("title")) i.putExtra("title", call.getString("title"));
            if (call.hasOption("text")) i.putExtra("text", call.getString("text"));
            ContextCompat.startForegroundService(getContext(), i);
            on = true;
            handler.removeCallbacks(tick);
            handler.post(tick);
            JSObject r = status();
            r.put("running", true);
            call.resolve(r);
        } catch (Exception e) {
            call.reject("Could not start the background service: " + e.getMessage());
        }
    }

    @PluginMethod
    public void stop(PluginCall call) {
        on = false;
        handler.removeCallbacks(tick);
        getContext().stopService(new Intent(getContext(), KeepAliveService.class));
        JSObject r = status();
        r.put("running", false);
        call.resolve(r);
    }

    @PluginMethod
    public void update(PluginCall call) {
        KeepAliveService s = KeepAliveService.instance;
        if (s != null && call.hasOption("text")) s.updateText(call.getString("text"));
        call.resolve();
    }

    @PluginMethod
    public void status(PluginCall call) {
        call.resolve(status());
    }

    @PluginMethod
    public void requestUnrestricted(PluginCall call) {
        try {
            Intent i = new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:" + getContext().getPackageName()));
            i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            getContext().startActivity(i);
        } catch (Exception e) {
            try {
                Intent i = new Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS);
                i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                getContext().startActivity(i);
            } catch (Exception ignored) {
                // nothing more we can do
            }
        }
        call.resolve();
    }
}
