//go:build !windows

package record

import "github.com/mex-memory/mex/native/internal/meters"

// Keep record and early counter appends on the same platform-specific writer.
func appendPending(path string, data []byte) (int64, bool) { return meters.Append(path, data) }
