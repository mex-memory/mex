//go:build !windows

package hook

import "time"

// hookNow is the time one hook call works at. Outside Windows the wall clock
// is already precise.
func hookNow() time.Time {
	return time.Now()
}
