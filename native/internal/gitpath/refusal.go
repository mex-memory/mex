package gitpath

import (
	"context"
	"errors"
	"fmt"
	"os/exec"
	"strings"
	"time"

	"github.com/mex-memory/mex/native/internal/proc"
)

// ErrLongPath is git's refusal to use a checkout whose path is past the
// Windows limit. It is not "this is not a repository".
var ErrLongPath = errors.New("git cannot use a path past the Windows limit")

// LongPathRefusal reports git's Windows path-limit failure. All three forms
// git prints contain "Filename too long": that phrase alone, "Invalid path
// …: Filename too long", and "cannot change to …: Filename too long".
// A bare "Invalid path" is a different failure (a file name git will not
// store) and is not this.
func LongPathRefusal(text string) bool {
	return strings.Contains(strings.ToLower(text), "filename too long")
}

// LongCheckoutSkipReason is the skip text for a test git that cannot use a
// checkout past 260 characters. output is git's combined output. An empty
// string means this failure is not that refusal, so the test must still fail.
// The probe also treats a bare "Invalid path" as the refusal: that is how
// current Git for Windows fails commit and rev-parse through the junction.
func LongCheckoutSkipReason(output, version string) string {
	lower := strings.ToLower(output)
	if !strings.Contains(lower, "filename too long") && !strings.Contains(lower, "invalid path") {
		return ""
	}
	version = strings.TrimSpace(version)
	if version == "" {
		version = "git version unknown"
	}
	return version + ": current Git for Windows refuses a checkout past 260 characters even through a junction"
}

type errSkip string

func (e errSkip) Error() string { return string(e) }

// ProbeLongCheckout runs git init and one empty commit through the short
// junction for directory. reason is set when this git refuses a checkout
// past 260 characters; the caller skips. Any other failure is err.
func ProbeLongCheckout(directory string) (reason string, err error) {
	opened := Open(directory)
	defer opened.Close()
	version := gitVersionLine()
	run := func(args ...string) error {
		lead := append([]string{"-C", opened.Path}, opened.Config(directory)...)
		lead = append(lead, "-c", "user.name=Dev", "-c", "user.email=dev@example.com", "-c", "core.autocrlf=false")
		cmd := exec.Command("git", append(lead, args...)...)
		out, runErr := cmd.CombinedOutput()
		if runErr == nil {
			return nil
		}
		if skip := LongCheckoutSkipReason(string(out), version); skip != "" {
			return errSkip(skip)
		}
		return fmt.Errorf("git %s: %w\n%s", strings.Join(args, " "), runErr, out)
	}
	if err = run("init", "-q", "-b", "main"); err != nil {
		return splitSkip(err)
	}
	if err = run("commit", "--allow-empty", "-qm", "base"); err != nil {
		return splitSkip(err)
	}
	return "", nil
}

func splitSkip(err error) (string, error) {
	var skip errSkip
	if errors.As(err, &skip) {
		return string(skip), nil
	}
	return "", err
}

func gitVersionLine() string {
	out, err := exec.Command("git", "version").Output()
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(out))
}

// Refused reports that git cannot use directory because the path is past the
// Windows limit. A shorter path is not asked: ordinary session starts must
// not pay for a git process. On a git that can use the junction, this is false.
func Refused(directory string) bool {
	if len(directory) < windowsPathLimit {
		return false
	}
	opened := Open(directory)
	defer opened.Close()
	// The same short look setup uses. A git that does not answer is not this
	// refusal, and the hook must not wait on it.
	ctx, cancel := context.WithTimeout(context.Background(), 1500*time.Millisecond)
	defer cancel()
	lead := append([]string{"-C", opened.Path}, opened.Config(directory)...)
	cmd := proc.Hide(exec.CommandContext(ctx, "git", append(lead, "rev-parse", "--is-inside-work-tree")...))
	out, err := cmd.CombinedOutput()
	if err == nil {
		return false
	}
	return LongPathRefusal(string(out))
}
