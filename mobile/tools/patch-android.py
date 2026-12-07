#!/usr/bin/env python3
"""Adds what the background service needs to the generated Android project (permissions + service)."""
import sys
path = sys.argv[1]
s = open(path, encoding='utf-8').read()
perms = """    <uses-permission android:name="android.permission.POST_NOTIFICATIONS" />
    <uses-permission android:name="android.permission.FOREGROUND_SERVICE" />
    <uses-permission android:name="android.permission.FOREGROUND_SERVICE_SPECIAL_USE" />
    <uses-permission android:name="android.permission.WAKE_LOCK" />
    <uses-permission android:name="android.permission.REQUEST_IGNORE_BATTERY_OPTIMIZATIONS" />
"""
service = """        <service
            android:name=".KeepAliveService"
            android:exported="false"
            android:foregroundServiceType="specialUse">
            <property
                android:name="android.app.PROPERTY_SPECIAL_USE_FGS_SUBTYPE"
                android:value="Continuous collection of public crypto market data chosen by the user" />
        </service>
"""
assert '<application' in s and '</application>' in s, 'unexpected manifest'
if 'KeepAliveService' not in s:
    s = s.replace('<application', perms + '    <application', 1)
    s = s.replace('</application>', service + '    </application>', 1)
open(path, 'w', encoding='utf-8').write(s)
print('manifest patched')
