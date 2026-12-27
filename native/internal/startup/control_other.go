//go:build !windows

package startup

import (
	"errors"
	"os"
)

// Check the leaf before opening it, then verify the opened file still
// matches. In particular, don't open a named pipe to inspect its contents.
func openControl(file string) (*os.File, error) {
	before, err := os.Lstat(file)
	if err != nil {
		return nil, err
	}
	if !before.Mode().IsRegular() || before.Size() > 4096 {
		return nil, errors.New("invalid control file")
	}
	f, err := os.Open(file)
	if err != nil {
		return nil, err
	}
	after, err := f.Stat()
	if err != nil {
		f.Close()
		return nil, err
	}
	if !after.Mode().IsRegular() || !os.SameFile(before, after) {
		f.Close()
		return nil, errors.New("control file changed")
	}
	return f, nil
}
