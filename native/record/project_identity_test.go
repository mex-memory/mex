package record

import (
	"context"
	"os"
	"os/exec"
	"strings"
	"testing"
	"time"
)

func TestRevListBudget(t *testing.T) {
	if gitTimeout([]string{"rev-list", "--max-parents=0", "HEAD"}) != 10*time.Second {
		t.Fatal("root lookup budget")
	}
	if gitTimeout([]string{"rev-parse", "--show-toplevel"}) != 1500*time.Millisecond {
		t.Fatal("quick budget")
	}
}

func TestTimeoutIsNotAFolderID(t *testing.T) {
	directory := t.TempDir()
	calls := []string{}
	project, err := resolveProject(directory, func(dir string, args ...string) (string, error) {
		calls = append(calls, strings.Join(args, " "))
		switch args[0] {
		case "rev-parse":
			if args[1] == "--show-toplevel" {
				return dir, nil
			}
			return "false", nil
		case "rev-list":
			return "", context.DeadlineExceeded
		case "symbolic-ref":
			return "refs/heads/main", nil
		case "for-each-ref":
			return "refs/heads/main", nil
		default:
			t.Fatalf("unexpected git %s", strings.Join(args, " "))
		}
		return "", nil
	})
	if err == nil || project.Kind == "folder" || project.Kind == "git" || strings.HasPrefix(project.ID, "f-") || strings.HasPrefix(project.ID, "g-") {
		t.Fatalf("timeout became an id: %+v %v", project, err)
	}
	for _, call := range calls {
		if strings.Contains(call, "symbolic-ref") {
			t.Fatal("unborn check after a timeout")
		}
	}
}

func TestCanceledIsNotAFolderID(t *testing.T) {
	directory := t.TempDir()
	project, err := resolveProject(directory, func(string, ...string) (string, error) {
		return "", context.Canceled
	})
	if err == nil || project.Kind == "folder" || project.Kind == "git" || strings.HasPrefix(project.ID, "f-") || strings.HasPrefix(project.ID, "g-") {
		t.Fatalf("cancel became an id: %+v %v", project, err)
	}
}

func TestNotAWorkTreeStaysAFolder(t *testing.T) {
	directory := t.TempDir()
	project, err := resolveProject(directory, func(string, ...string) (string, error) {
		return "", &exec.ExitError{Stderr: []byte("fatal: not a git repository: this folder\n")}
	})
	if err != nil || project.Kind != "folder" || !strings.HasPrefix(project.ID, "f-") || project.Provisional != "" {
		t.Fatalf("not a work tree: %+v %v", project, err)
	}
}

func TestAnsweredFatalIsNotAFolderID(t *testing.T) {
	directory := t.TempDir()
	calls := []string{}
	project, err := resolveProject(directory, func(dir string, args ...string) (string, error) {
		calls = append(calls, strings.Join(args, " "))
		switch args[0] {
		case "rev-parse":
			if args[1] == "--show-toplevel" {
				return dir, nil
			}
			return "false", nil
		case "rev-list":
			return "", &exec.ExitError{Stderr: []byte("fatal: detected dubious ownership in repository at 'C:/Keep/This Path'\n")}
		case "symbolic-ref":
			return "refs/heads/main", nil
		case "for-each-ref":
			return "refs/heads/main", nil
		default:
			t.Fatalf("unexpected git %s", strings.Join(args, " "))
		}
		return "", nil
	})
	if err == nil || project.ID != "" || project.Kind == "folder" || project.Kind == "git" {
		t.Fatalf("fatal became an id: %+v %v", project, err)
	}
	for _, call := range calls {
		if strings.Contains(call, "symbolic-ref") {
			t.Fatal("unborn check after an answered fatal")
		}
	}
}

func TestShallowAndUnbornStayProvisional(t *testing.T) {
	directory := t.TempDir()
	shallow, err := resolveProject(directory, func(dir string, args ...string) (string, error) {
		if args[0] == "rev-list" {
			t.Fatal("shallow lookup walked history")
		}
		if args[1] == "--show-toplevel" {
			return dir, nil
		}
		return "true", nil
	})
	if err != nil || shallow.Kind != "folder" || shallow.Provisional != "shallow" || shallow.ID != "f-"+shortHash(shallow.RootPath) {
		t.Fatalf("shallow: %+v %v", shallow, err)
	}
	unborn, err := resolveProject(directory, func(dir string, args ...string) (string, error) {
		switch args[0] {
		case "rev-parse":
			if args[1] == "--show-toplevel" {
				return dir, nil
			}
			return "false", nil
		case "rev-list":
			return "", &exec.ExitError{Stderr: []byte("fatal: ambiguous argument 'HEAD': unknown revision or path not in the working tree.\n")}
		case "symbolic-ref":
			return "refs/heads/main", nil
		case "for-each-ref":
			return "", nil
		default:
			t.Fatalf("unexpected git %s", strings.Join(args, " "))
		}
		return "", nil
	})
	if err != nil || unborn.Kind != "folder" || unborn.Provisional != "unborn" || !strings.HasPrefix(unborn.ID, "f-") {
		t.Fatalf("unborn: %+v %v", unborn, err)
	}
}

func TestRealGitIdentityIsStable(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Fatal(err)
	}
	root := t.TempDir()
	repo := root + "/repo"
	if err := os.Mkdir(repo, 0o700); err != nil {
		t.Fatal(err)
	}
	gitRun(t, repo, "init", "-q", "-b", "main")
	gitRun(t, repo, "-c", "user.name=Fixture", "-c", "user.email=fixture.invalid", "-c", "commit.gpgsign=false", "commit", "-q", "--allow-empty", "-m", "root")
	first, err := ResolveProject(repo)
	if err != nil {
		t.Fatal(err)
	}
	second, err := ResolveProject(repo)
	if err != nil || second != first || !strings.HasPrefix(first.ID, "g-") {
		t.Fatalf("unstable: %+v %+v %v", first, second, err)
	}
	gitRun(t, repo, "-c", "user.name=Fixture", "-c", "user.email=fixture.invalid", "-c", "commit.gpgsign=false", "commit", "-q", "--allow-empty", "-m", "second")
	third, err := ResolveProject(repo)
	if err != nil || third.ID != first.ID {
		t.Fatalf("changed after a commit: %+v %+v %v", first, third, err)
	}

	shallow := root + "/shallow"
	clone := exec.Command("git", "clone", "--depth", "1", "--quiet", "file:///"+strings.ReplaceAll(repo, "\\", "/"), shallow)
	if out, err := clone.CombinedOutput(); err != nil {
		t.Fatalf("clone: %v\n%s", err, out)
	}
	shallowID, err := ResolveProject(shallow)
	if err != nil || shallowID.Kind != "folder" || shallowID.Provisional != "shallow" || !strings.HasPrefix(shallowID.ID, "f-") || shallowID.ID == first.ID {
		t.Fatalf("shallow: %+v %v", shallowID, err)
	}

	unborn := root + "/unborn"
	if err := os.Mkdir(unborn, 0o700); err != nil {
		t.Fatal(err)
	}
	gitRun(t, unborn, "init", "-q", "-b", "main")
	unbornID, err := ResolveProject(unborn)
	if err != nil || unbornID.Kind != "folder" || unbornID.Provisional != "unborn" || !strings.HasPrefix(unbornID.ID, "f-") {
		t.Fatalf("unborn: %+v %v", unbornID, err)
	}
}

func gitRun(t *testing.T, dir string, args ...string) {
	t.Helper()
	cmd := exec.Command("git", append([]string{"-C", dir}, args...)...)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("git %s: %v\n%s", strings.Join(args, " "), err, out)
	}
}
