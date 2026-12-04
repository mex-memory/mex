package proc

import (
	"os/exec"
	"testing"
)

func TestHideKeepsOtherFlags(t *testing.T) {
	cmd := Hide(exec.Command("git", "--version"))
	if !cmd.SysProcAttr.HideWindow || cmd.SysProcAttr.CreationFlags&createNoWindow == 0 {
		t.Fatalf("window not hidden: %+v", cmd.SysProcAttr)
	}
	if out, err := cmd.Output(); err != nil || len(out) == 0 {
		t.Fatalf("hidden git did not run: %v %q", err, out)
	}
}
