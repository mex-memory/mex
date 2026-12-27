package startup

import (
	"errors"
	"os"
	"syscall"
)

// Inspect and read the same handle. Opening the reparse point itself keeps
// a link out of the read and avoids the extra open in os.SameFile on Windows.
func openControl(file string) (*os.File, error) {
	f, err := os.OpenFile(file, os.O_RDONLY|syscall.FILE_FLAG_OPEN_REPARSE_POINT, 0)
	if err != nil {
		return nil, err
	}
	info, err := f.Stat()
	if err != nil {
		f.Close()
		return nil, err
	}
	if !info.Mode().IsRegular() || info.Size() > 4096 {
		f.Close()
		return nil, errors.New("invalid control file")
	}
	return f, nil
}
