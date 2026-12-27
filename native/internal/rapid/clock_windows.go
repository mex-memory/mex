package rapid

import (
	"syscall"
	"time"
	"unsafe"
)

// Use the system clock directly so the early command has no net dependency.
var precise = syscall.NewLazyDLL("kernel32.dll").NewProc("GetSystemTimePreciseAsFileTime")

// EventNow reads precise Windows wall time and retains the monotonic clock.
// The ordinary timer tick can give back-to-back events the same timestamp.
// Stop processing needs the order of main-agent and subagent events.
func EventNow() time.Time {
	t := time.Now()
	var ft syscall.Filetime
	precise.Call(uintptr(unsafe.Pointer(&ft)))
	return t.Add(time.Unix(0, ft.Nanoseconds()).Sub(t.Round(0)))
}
