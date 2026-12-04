//go:build !windows

// Package proc holds process-launch settings shared by the hook's packages.
package proc

import "os/exec"

// Hide does nothing outside Windows, where a started program never opens a window.
func Hide(cmd *exec.Cmd) *exec.Cmd { return cmd }
