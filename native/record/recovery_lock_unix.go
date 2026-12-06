//go:build linux || darwin

package record

import (
	"errors"
	"os"

	"golang.org/x/sys/unix"
)

func tryLockHooksOpen(file *os.File) (bool, error) {
	err := unix.Flock(int(file.Fd()), unix.LOCK_EX|unix.LOCK_NB)
	if errors.Is(err, unix.EWOULDBLOCK) || errors.Is(err, unix.EINTR) {
		return false, nil
	}
	return err == nil, err
}

func unlockHooksOpen(file *os.File) {
	_ = file.Close()
}
