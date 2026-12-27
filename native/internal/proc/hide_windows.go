// Package proc holds process-launch settings shared by the hook's packages.
package proc

import (
	"os/exec"
	"syscall"
)

// createNoWindow gives a console program a console of its own that is never shown.
const createNoWindow = 0x08000000

// Hide keeps a console program from opening a window on Windows. A MEX process
// started detached has no console, and a console program it starts would
// otherwise get a visible one: a terminal that flashes open on the person's screen.
func Hide(cmd *exec.Cmd) *exec.Cmd {
	if cmd.SysProcAttr == nil {
		cmd.SysProcAttr = &syscall.SysProcAttr{}
	}
	cmd.SysProcAttr.HideWindow = true
	cmd.SysProcAttr.CreationFlags |= createNoWindow
	return cmd
}
