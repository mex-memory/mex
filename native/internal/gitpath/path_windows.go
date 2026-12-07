//go:build windows

package gitpath

import (
	"encoding/binary"
	"os"
	"strings"

	"golang.org/x/sys/windows"
)

const (
	ioReparseTagMountPoint = 0xA0000003
	fsctlSetReparsePoint   = 0x000900A4
)

// createJunction points link at target. The target may be longer than 260
// characters: the reparse buffer uses the NT path, which is not limited by
// the Win32 MAX_PATH that cmd's mklink still has.
func createJunction(link, target string) error {
	if err := os.Mkdir(link, 0o700); err != nil {
		return err
	}
	target = strings.ReplaceAll(target, "/", `\`)
	printName := target
	if !strings.HasSuffix(printName, `\`) {
		printName += `\`
	}
	subst := `\??\` + printName
	handle, err := windows.CreateFile(
		windows.StringToUTF16Ptr(link),
		windows.GENERIC_WRITE,
		windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE|windows.FILE_SHARE_DELETE,
		nil,
		windows.OPEN_EXISTING,
		windows.FILE_FLAG_BACKUP_SEMANTICS|windows.FILE_FLAG_OPEN_REPARSE_POINT,
		0,
	)
	if err != nil {
		_ = os.Remove(link)
		return err
	}
	defer windows.CloseHandle(handle)
	// Both names are stored, each with its NUL. The lengths omit the NUL;
	// the print name starts after the substitute name's NUL. This is the
	// mount-point buffer Windows accepts.
	substChars, err := windows.UTF16FromString(subst)
	if err != nil {
		_ = os.Remove(link)
		return err
	}
	printChars, err := windows.UTF16FromString(printName)
	if err != nil {
		_ = os.Remove(link)
		return err
	}
	path := append(substChars, printChars...)
	substBytes := (len(substChars) - 1) * 2
	printBytes := (len(printChars) - 1) * 2
	printOffset := len(substChars) * 2
	dataLen := 8 + len(path)*2
	buf := make([]byte, 8+dataLen)
	binary.LittleEndian.PutUint32(buf[0:], ioReparseTagMountPoint)
	binary.LittleEndian.PutUint16(buf[4:], uint16(dataLen))
	binary.LittleEndian.PutUint16(buf[8:], 0)
	binary.LittleEndian.PutUint16(buf[10:], uint16(substBytes))
	binary.LittleEndian.PutUint16(buf[12:], uint16(printOffset))
	binary.LittleEndian.PutUint16(buf[14:], uint16(printBytes))
	for i, char := range path {
		binary.LittleEndian.PutUint16(buf[16+i*2:], char)
	}
	var returned uint32
	if err := windows.DeviceIoControl(handle, fsctlSetReparsePoint, &buf[0], uint32(len(buf)), nil, 0, &returned, nil); err != nil {
		_ = os.Remove(link)
		return err
	}
	return nil
}
