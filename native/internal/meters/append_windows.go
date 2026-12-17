package meters

import (
	"os"
	"syscall"
)

// Read metadata and append on the same, non-following handle. The append-only
// handle retains the atomic append position when another hook writes too.
func appendPending(path string, data []byte) (int64, bool) {
	if len(data) == 0 {
		st, err := os.Lstat(path)
		if err != nil {
			return 0, true
		}
		if !st.Mode().IsRegular() || st.Size() >= maxPendingBytes {
			return 0, false
		}
		return st.Size(), true
	}
	f, err := os.OpenFile(path, os.O_CREATE|os.O_APPEND|os.O_WRONLY|syscall.FILE_FLAG_OPEN_REPARSE_POINT, 0600)
	if err != nil {
		return 0, false
	}
	defer f.Close()
	h := syscall.Handle(f.Fd())
	kind, err := syscall.GetFileType(h)
	if err != nil || kind != syscall.FILE_TYPE_DISK {
		return 0, false
	}
	var info syscall.ByHandleFileInformation
	if syscall.GetFileInformationByHandle(h, &info) != nil || info.FileAttributes&(syscall.FILE_ATTRIBUTE_DIRECTORY|syscall.FILE_ATTRIBUTE_REPARSE_POINT) != 0 ||
		info.NumberOfLinks != 1 || info.FileSizeHigh != 0 || info.FileSizeLow >= maxPendingBytes {
		return 0, false
	}
	n, err := f.Write(data)
	if n == 0 && err != nil {
		return 0, false
	}
	return int64(info.FileSizeLow) + int64(n), true
}
