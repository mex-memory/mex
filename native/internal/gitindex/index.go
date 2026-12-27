// Package gitindex reads names out of a git index without running git.
// Capture and the shell parser share it so version 4's prefix compression
// lives in one place.
package gitindex

import (
	"bytes"
	"encoding/binary"
	"errors"
	"os"
)

// errIndex is an index this parser will not guess at. Callers that can ask
// git do; callers that cannot treat the tree as too wide to walk.
var errIndex = errors.New("unreadable git index")

// Each calls fn with every path in the index, in index order, using slashes.
// fn returning false stops the walk. A missing file is os.ErrNotExist.
func Each(indexPath string, fn func(name string) bool) error {
	data, err := os.ReadFile(indexPath)
	if err != nil {
		return err
	}
	if len(data) < 12 || len(data) > 8<<20 || string(data[:4]) != "DIRC" {
		return errIndex
	}
	version := binary.BigEndian.Uint32(data[4:8])
	count := binary.BigEndian.Uint32(data[8:12])
	if version < 2 || version > 4 || count > 2_000_000 {
		return errIndex
	}
	i := 12
	var prev string
	for n := uint32(0); n < count; n++ {
		if i+62 > len(data) {
			return errIndex
		}
		flags := binary.BigEndian.Uint16(data[i+60 : i+62])
		nameAt := i + 62
		if version >= 3 && flags&0x4000 != 0 {
			nameAt += 2
		}
		var name string
		var endAt int
		if version >= 4 {
			// Version 4 stores the path relative to the previous entry:
			// a varint of how many trailing bytes to drop, then the new
			// tail and a NUL. The name length in the flags is the full path.
			strip, nread, ok := indexVarint(data[nameAt:])
			if !ok || strip > len(prev) {
				return errIndex
			}
			nameAt += nread
			end := bytes.IndexByte(data[nameAt:], 0)
			if end < 0 {
				return errIndex
			}
			name = prev[:len(prev)-strip] + string(data[nameAt:nameAt+end])
			prev = name
			endAt = nameAt + end + 1
		} else {
			nameLen := int(flags & 0xFFF)
			if nameLen == 0xFFF {
				end := bytes.IndexByte(data[nameAt:], 0)
				if end < 0 {
					return errIndex
				}
				nameLen = end
			} else if nameAt+nameLen > len(data) {
				return errIndex
			}
			name = string(data[nameAt : nameAt+nameLen])
			endAt = nameAt + nameLen + 1
		}
		if fn != nil && !fn(name) {
			return nil
		}
		// Versions 2 and 3 pad the entry, including its NUL, to a multiple
		// of 8. Version 4 does not: the next entry starts at the next byte.
		span := endAt - i
		if version < 4 && span%8 != 0 {
			span += 8 - span%8
		}
		if span <= 0 || i+span > len(data) {
			return errIndex
		}
		i += span
	}
	return nil
}

// indexVarint reads the index's offset encoding: the low 7 bits of each
// byte, and a high bit that means another byte follows. Each continuation
// adds one, matching how git writes a prefix-compressed path.
func indexVarint(data []byte) (int, int, bool) {
	if len(data) == 0 {
		return 0, 0, false
	}
	c := data[0]
	val := int(c & 127)
	i := 1
	for c&128 != 0 {
		if i >= len(data) || val > 1<<24 {
			return 0, 0, false
		}
		val++
		c = data[i]
		i++
		val = (val << 7) + int(c&127)
	}
	return val, i, true
}
