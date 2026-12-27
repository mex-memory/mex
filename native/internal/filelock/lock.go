// Package filelock is the exclusive lock MEX already uses around hooks.db.
// The lock file stays in place so every process locks the same file. The OS
// releases it when the handle is closed or the process exits, including when
// a rename is interrupted.
package filelock

import (
	"context"
	"os"
	"time"
)

// Try acquires the same exclusive lock as Lock, without waiting for another
// holder. A nil file and nil error means the lock is held elsewhere.
func Try(path string) (*os.File, error) {
	file, err := os.OpenFile(path+".recover-lock", os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return nil, err
	}
	locked, err := tryLock(file)
	if err != nil || !locked {
		_ = file.Close()
		return nil, err
	}
	return file, nil
}

// Lock waits until it holds the exclusive lock on path+".recover-lock", or
// until ctx ends. The caller must Unlock the returned file.
func Lock(ctx context.Context, path string) (*os.File, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	file, err := os.OpenFile(path+".recover-lock", os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return nil, err
	}
	var retry *time.Ticker
	defer func() {
		if retry != nil {
			retry.Stop()
		}
	}()
	for {
		if err := ctx.Err(); err != nil {
			_ = file.Close()
			return nil, err
		}
		locked, err := tryLock(file)
		if err != nil {
			_ = file.Close()
			return nil, err
		}
		if locked {
			return file, nil
		}
		if retry == nil {
			retry = time.NewTicker(2 * time.Millisecond)
		}
		select {
		case <-ctx.Done():
		case <-retry.C:
		}
	}
}

// Unlock releases the lock and closes the file.
func Unlock(file *os.File) {
	if file == nil {
		return
	}
	unlock(file)
}
