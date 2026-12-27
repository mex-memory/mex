//go:build !windows

package meters

import "os"

func appendPending(path string, data []byte) (size int64, ok bool) {
	if info, err := os.Lstat(path); err == nil {
		if !info.Mode().IsRegular() || info.Size() >= maxPendingBytes {
			return 0, false
		}
		size = info.Size()
	}
	if len(data) == 0 {
		return size, true
	}
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_APPEND|os.O_CREATE, 0600)
	if err != nil {
		return 0, false
	}
	n, err := f.Write(data)
	f.Close()
	if n == 0 && err != nil {
		return 0, false
	}
	return size + int64(n), true
}
