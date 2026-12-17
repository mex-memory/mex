package safefile

import (
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"time"
)

func Regular(path string) bool {
	return regularFile(path, inspectFile)
}

func regularFile(path string, inspect func(*uint16) (safe, deleting bool)) bool {
	absolute, err := filepath.Abs(path)
	if err != nil {
		return false
	}
	if !strings.HasPrefix(absolute, `\\?\`) {
		if strings.HasPrefix(absolute, `\\`) {
			absolute = `\\?\UNC\` + absolute[2:]
		} else {
			absolute = `\\?\` + absolute
		}
	}
	name, err := syscall.UTF16PtrFromString(absolute)
	if err != nil {
		return false
	}
	// SQLite can unlink these files as the last connection closes. Windows
	// may still see the name while the file has zero links or cannot be
	// opened. Only a fresh inspection can establish that it is now absent
	// or a regular single-link file. Never relax checks on the database.
	for attempt := 0; ; attempt++ {
		safe, deleting := inspect(name)
		if !deleting || attempt == 2 {
			return safe
		}
		switch filepath.Base(absolute) {
		case "hooks.db-wal", "hooks.db-shm":
			time.Sleep(time.Millisecond)
		default:
			return false
		}
	}
}

func inspectFile(name *uint16) (safe, deleting bool) {
	// Inspect type and link count through one metadata-only handle. Opening
	// the reparse point itself prevents following a file that is swapped for
	// a symlink between separate path-stat and open operations.
	const fileReadAttributes = 0x0080
	handle, err := syscall.CreateFile(name, fileReadAttributes,
		syscall.FILE_SHARE_READ|syscall.FILE_SHARE_WRITE|syscall.FILE_SHARE_DELETE,
		nil, syscall.OPEN_EXISTING, syscall.FILE_FLAG_OPEN_REPARSE_POINT|syscall.FILE_FLAG_BACKUP_SEMANTICS, 0)
	if err != nil {
		return os.IsNotExist(err), err == syscall.ERROR_ACCESS_DENIED
	}
	defer syscall.CloseHandle(handle)
	kind, err := syscall.GetFileType(handle)
	if err != nil || kind != syscall.FILE_TYPE_DISK {
		return false, false
	}
	var info syscall.ByHandleFileInformation
	if err := syscall.GetFileInformationByHandle(handle, &info); err != nil {
		return false, false
	}
	if info.FileAttributes&(syscall.FILE_ATTRIBUTE_DIRECTORY|syscall.FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
		return false, false
	}
	return info.NumberOfLinks == 1, info.NumberOfLinks == 0
}
