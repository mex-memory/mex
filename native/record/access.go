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

func prepareRecordAccess(path string) error {
	info, err := os.Lstat(path)
	if errors.Is(err, fs.ErrNotExist) {
		f, createErr := os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
		if createErr == nil {
			if err := f.Close(); err != nil {
				return err
			}
		} else if !errors.Is(createErr, fs.ErrExist) {
			return createErr
		}
		info, err = os.Lstat(path)
	}
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() || info.Size() != 0 ||
		(runtime.GOOS != "windows" && info.Mode().Perm()&0o077 != 0) || !safefile.Regular(path) {
		return errors.New("unsafe database access lock")
	}
	for _, suffix := range recordSidecars {
		if _, err := os.Lstat(path + suffix); !errors.Is(err, fs.ErrNotExist) {
			return errors.New("unsafe database access lock sidecar")
		}
	}
	return nil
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
	if err := prepareRecordAccess(path); err != nil {
		return nil, err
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
		_, err = os.Lstat(filepath.Join(dir, ".record-restore.pending"))
		if errors.Is(err, fs.ErrNotExist) {
			return unlock, nil
		}
		if err == nil {
			err = errors.New("database restore is unfinished")
		}
	}
	unlock()
	return nil, err
}
