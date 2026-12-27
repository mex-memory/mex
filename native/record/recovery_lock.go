package record

import (
	"context"
	"errors"
	"os"

	"github.com/mex-memory/mex/native/internal/filelock"
)

// The hooks database, a crossing note and a speed-bump note share one lock
// implementation. A second format would let two writers each believe they
// were alone.
func lockHooksOpen(ctx context.Context, path string) (*os.File, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	file, err := filelock.Lock(ctx, path)
	if err != nil && ctx.Err() != nil {
		return nil, errors.Join(ErrRecoveryBusy, err)
	}
	return file, err
}

func unlockHooksOpen(file *os.File) {
	filelock.Unlock(file)
}
