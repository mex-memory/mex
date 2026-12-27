//go:build !windows

package gitpath

import "errors"

func createJunction(link, target string) error {
	return errors.New("junctions are only created on Windows")
}
