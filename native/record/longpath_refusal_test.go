package record

import (
	"errors"
	"os/exec"
	"strings"
	"testing"

	"github.com/mex-memory/mex/native/internal/gitpath"
)

func TestLongPathRefusalIsNotAFolderID(t *testing.T) {
	messages := []string{
		"fatal: Filename too long\n",
		"fatal: Invalid path 'C:/src/checkout': Filename too long\n",
		"fatal: cannot change to 'C:/src/checkout': Filename too long\n",
	}
	for _, message := range messages {
		directory := t.TempDir()
		project, err := resolveProject(directory, func(string, ...string) (string, error) {
			return "", &exec.ExitError{Stderr: []byte(message)}
		})
		if !errors.Is(err, gitpath.ErrLongPath) {
			t.Fatalf("%q: err = %v, want the path limit", message, err)
		}
		if project.ID != "" || project.Kind == "folder" || project.Kind == "git" || strings.HasPrefix(project.ID, "f-") || strings.HasPrefix(project.ID, "g-") {
			t.Fatalf("%q became an id: %+v", message, project)
		}
	}
	directory := t.TempDir()
	project, err := resolveProject(directory, func(string, ...string) (string, error) {
		return "", &exec.ExitError{Stderr: []byte("fatal: not a git repository: this folder\n")}
	})
	if errors.Is(err, gitpath.ErrLongPath) || err != nil || project.Kind != "folder" || !strings.HasPrefix(project.ID, "f-") {
		t.Fatalf("not a repository was treated as the path limit: %+v %v", project, err)
	}
}
