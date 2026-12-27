package capture

import (
	"path/filepath"
	"reflect"
	"testing"
)

func TestShellHintDirsPreferTheCommand(t *testing.T) {
	root := t.TempDir()
	got := ShellHintDirs(root, root, []string{"node scripts/fix.js"}, []string{"src", "."}, []string{"lib"})
	if !reflect.DeepEqual(got, []string{"scripts", "src", "lib"}) {
		t.Fatalf("hints: %v", got)
	}
	if filepath.IsAbs(got[0]) {
		t.Fatal("hint was not checkout-relative")
	}
}
