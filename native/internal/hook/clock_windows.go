package hook

import (
	"time"

	"golang.org/x/sys/windows"
)

// hookNow is the time one hook call works at. Go's wall clock on Windows
// moves on the system timer tick, 15.6 ms unless a program asked for finer,
// so hooks run back to back got the same timestamp. Stop orders the main
// agent's rows against its subagents', and a command against the send-back
// it answers, by that timestamp. The precise system time has no tick; the
// monotonic reading is kept.
func hookNow() time.Time {
	now := time.Now()
	var ft windows.Filetime
	windows.GetSystemTimePreciseAsFileTime(&ft)
	return now.Add(time.Unix(0, ft.Nanoseconds()).Sub(now.Round(0)))
}
