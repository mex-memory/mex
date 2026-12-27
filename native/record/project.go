package record

import (
	"context"
	"errors"
	"os/exec"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/mex-memory/mex/native/internal/gitpath"
	"github.com/mex-memory/mex/native/internal/proc"
)

type ProjectIdentity struct {
	ID          string `json:"id"`
	Kind        string `json:"kind"`
	RootPath    string `json:"rootPath"`
	Provisional string `json:"provisional,omitempty"`
}

type GitRunner func(directory string, args ...string) (string, error)

func gitTimeout(args []string) time.Duration {
	// One walk of the whole history, not restarted. A short bound reports a different id under load.
	if len(args) > 0 && args[0] == "rev-list" {
		return 10 * time.Second
	}
	return 1500 * time.Millisecond
}

func runGit(directory string, args ...string) (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), gitTimeout(args))
	defer cancel()
	opened := gitpath.Open(directory)
	defer opened.Close()
	lead := append([]string{"-C", opened.Path}, opened.Config(directory)...)
	cmd := proc.Hide(exec.CommandContext(ctx, "git", append(lead, args...)...))
	output, err := cmd.Output()
	if exit, ok := err.(*exec.ExitError); ok {
		exit.Stderr = []byte(opened.Rewrite(string(exit.Stderr)))
	}
	if ctx.Err() == context.DeadlineExceeded {
		return "", context.DeadlineExceeded
	}
	return strings.TrimSpace(opened.Rewrite(string(output))), err
}

var rootHash = sync.OnceValue(func() *regexp.Regexp { return regexp.MustCompile(`^[0-9a-f]{40,64}$`) })

// ResolveProject uses git (bounded calls) only for identity, never a repo build command.
// Only unregistered folders need this fallback; hooks use Reader.CheckoutProjectID.
func ResolveProject(directory string) (ProjectIdentity, error) {
	return resolveProject(directory, runGit)
}

var errUnresolved = errors.New("git did not provide a project id")

func folderIdentity(root string) ProjectIdentity {
	return ProjectIdentity{ID: "f-" + shortHash(root), Kind: "folder", RootPath: root}
}

func unresolved(root string) (ProjectIdentity, error) {
	return ProjectIdentity{Kind: "unknown", RootPath: root}, errUnresolved
}

func classifyGit(err error) string {
	if err == nil {
		return ""
	}
	if errors.Is(err, context.DeadlineExceeded) || errors.Is(err, context.Canceled) {
		return "unanswered"
	}
	var exitErr *exec.ExitError
	if errors.As(err, &exitErr) {
		if exitErr.ProcessState != nil && !exitErr.ProcessState.Exited() {
			return "unanswered"
		}
		text := strings.ToLower(string(exitErr.Stderr))
		// A path past the Windows limit is not "this folder is not a repository".
		if gitpath.LongPathRefusal(text) {
			return "path"
		}
		if strings.Contains(text, "not a git repository") || strings.Contains(text, "must be run in a work tree") {
			return "folder"
		}
		return "refused"
	}
	var execErr *exec.Error
	if errors.As(err, &execErr) {
		if errors.Is(execErr.Err, exec.ErrNotFound) {
			return "folder"
		}
		return "unanswered"
	}
	return "folder"
}

func identityFailure(root string, err error) (ProjectIdentity, error) {
	switch classifyGit(err) {
	case "folder":
		return folderIdentity(root), nil
	case "path":
		// No id. A guessed folder id would store this checkout under the wrong name.
		return ProjectIdentity{Kind: "unknown", RootPath: root}, gitpath.ErrLongPath
	default:
		return unresolved(root)
	}
}

func missingHead(err error) bool {
	var exitErr *exec.ExitError
	if !errors.As(err, &exitErr) {
		return false
	}
	text := strings.ToLower(string(exitErr.Stderr))
	return strings.Contains(text, "ambiguous argument 'head'") || strings.Contains(text, "unknown revision or path not in the working tree")
}

func unborn(root string, git GitRunner) (ProjectIdentity, error, bool) {
	ref, refErr := git(root, "symbolic-ref", "--quiet", "HEAD")
	if refErr != nil {
		return ProjectIdentity{}, refErr, false
	}
	if !strings.HasPrefix(ref, "refs/heads/") {
		return ProjectIdentity{}, nil, false
	}
	refs, listErr := git(root, "for-each-ref", "--format=%(refname)", "--", ref)
	if listErr != nil {
		return ProjectIdentity{}, listErr, false
	}
	for _, candidate := range strings.Fields(refs) {
		if candidate == ref {
			return ProjectIdentity{}, nil, false
		}
	}
	id := folderIdentity(root)
	id.Provisional = "unborn"
	return id, nil, true
}

func resolveProject(directory string, git GitRunner) (ProjectIdentity, error) {
	root, err := realPath(directory)
	if err != nil {
		return ProjectIdentity{}, err
	}
	top, gitErr := git(root, "rev-parse", "--show-toplevel")
	if gitErr != nil {
		return identityFailure(root, gitErr)
	}
	if strings.TrimSpace(top) == "" {
		return folderIdentity(root), nil
	}
	if resolved, pathErr := realPath(top); pathErr == nil {
		root = resolved
	} else {
		return folderIdentity(root), nil
	}
	shallow, shallowErr := git(root, "rev-parse", "--is-shallow-repository")
	if shallowErr != nil {
		return identityFailure(root, shallowErr)
	}
	if shallow == "true" {
		id := folderIdentity(root)
		id.Provisional = "shallow"
		return id, nil
	}
	output, rootsErr := git(root, "rev-list", "--max-parents=0", "HEAD")
	if rootsErr != nil {
		if classifyGit(rootsErr) == "unanswered" {
			return unresolved(root)
		}
		// Only a missing HEAD can be an unborn branch. Another fatal will not change on a second look.
		if missingHead(rootsErr) {
			id, follow, ok := unborn(root, git)
			if ok {
				return id, nil
			}
			if follow != nil {
				return identityFailure(root, follow)
			}
		}
		return identityFailure(root, rootsErr)
	}
	roots := []string{}
	for _, hash := range strings.Fields(output) {
		if rootHash().MatchString(hash) {
			roots = append(roots, hash)
		}
	}
	sort.Strings(roots)
	if len(roots) > 0 {
		return ProjectIdentity{ID: "g-" + shortHash(roots[0]), Kind: "git", RootPath: root}, nil
	}
	return folderIdentity(root), nil
}
