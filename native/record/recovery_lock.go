package record

import (
	"context"
	"errors"
	"os"
	"time"
)

// Keep the lock file in place so every opener locks the same file. The OS
// releases the lock on close or process exit, including an interrupted rename.
func lockHooksOpen(ctx context.Context, path string) (*os.File, error) {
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
			return nil, errors.Join(ErrRecoveryBusy, err)
		}
		locked, err := tryLockHooksOpen(file)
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
