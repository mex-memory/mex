package record

import (
	"context"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"

	"github.com/mex-memory/mex/native/internal/safefile"
)

// The Node record opener uses the same rollback-mode SQLite lock. It is
// separate from record.db so restore can take it even if the record is corrupt.
var recordSidecars = [...]string{"-wal", "-shm", "-journal"}

func checkRecordAccess(path string) (bool, error) {
	info, err := os.Lstat(path)
	missing := errors.Is(err, fs.ErrNotExist)
	if err != nil && !missing {
		return false, err
	}
	if !missing && (!info.Mode().IsRegular() || info.Size() != 0 ||
		(runtime.GOOS != "windows" && info.Mode().Perm()&0o077 != 0) || !safefile.Regular(path)) {
		return false, errors.New("unsafe database access lock")
	}
	for _, suffix := range recordSidecars {
		if _, err := os.Lstat(path + suffix); !errors.Is(err, fs.ErrNotExist) {
			return false, errors.New("unsafe database access lock sidecar")
		}
	}
	return !missing, nil
}

func refuseTruncatedRecordWithSidecars(path string) error {
	info, err := os.Stat(path)
	if err != nil {
		return err
	}
	if info.Size() < 512 {
		for _, suffix := range recordSidecars {
			if _, err := os.Lstat(path + suffix); !errors.Is(err, fs.ErrNotExist) {
				// Opening even read-only can remove a WAL beside an empty file.
				return errors.New("truncated record database has sidecars")
			}
		}
	}
	return nil
}

func lockRecordRead(ctx context.Context, record string) (func(), error) {
	dir := filepath.Dir(record)
	path := filepath.Join(dir, ".record-access")
	found, err := checkRecordAccess(path)
	if err != nil {
		return nil, err
	}
	if !found {
		if err := refusePendingRestore(dir); err != nil {
			return nil, err
		}
		return func() {}, nil
	}
	db, err := openDatabase(path, true)
	if err != nil {
		return nil, err
	}
	conn, err := db.Conn(ctx)
	if err != nil {
		_ = db.Close()
		return nil, err
	}
	unlock := func() {
		_ = conn.Close()
		_ = db.Close()
	}
	// Use the connection directly so the deadline bounds acquisition only.
	// A transaction tied to the context would release as soon as open returns.
	var count int
	if _, err = conn.ExecContext(ctx, "BEGIN"); err == nil {
		err = conn.QueryRowContext(ctx, "SELECT count(*) FROM sqlite_schema").Scan(&count)
	}
	if err == nil {
		err = refusePendingRestore(dir)
	}
	if err == nil {
		return unlock, nil
	}
	unlock()
	return nil, err
}

func refusePendingRestore(dir string) error {
	_, err := os.Lstat(filepath.Join(dir, ".record-restore.pending"))
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err == nil {
		return errors.New("database restore is unfinished")
	}
	return err
}
