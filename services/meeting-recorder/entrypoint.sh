#!/bin/sh
set -eu
umask 077
mkdir -p "$XDG_RUNTIME_DIR"
chmod 700 "$XDG_RUNTIME_DIR"
Xvfb "$DISPLAY" -screen 0 1280x720x24 -nolisten tcp &
pulseaudio --daemonize=yes --exit-idle-time=-1 --log-target=stderr
pactl load-module module-null-sink sink_name=meeting sink_properties=device.description=WissMeeting >/dev/null
pactl set-default-sink meeting
pactl set-default-source meeting.monitor
sleep 1
exec "$@"
