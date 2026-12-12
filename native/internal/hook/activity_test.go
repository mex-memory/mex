package hook

import (
	"bytes"
	"database/sql"
	"errors"
	"os"
	"path/filepath"
	"testing"

	"github.com/mex-memory/mex/native/record/place"
)

func TestActivityProfilesReadLinkedWorktreeHeadAndActualAgentHome(t *testing.T) {
	h, env := fakeHome(t, true)
	parent := t.TempDir()
	root := filepath.Join(parent, "linked")
	git := filepath.Join(parent, "git", "worktrees", "linked")
	write(t, filepath.Join(root, ".git"), "gitdir: "+git+"\n")
	write(t, filepath.Join(git, "HEAD"), "ref: refs/heads/topic/windows-safe\n")
	register(t, h, root, projectID, "on", "")
	for session, config := range map[string]string{"one": "personal", "two": "work"} {
		settings, err := place.AbsolutePath(filepath.Join(parent, config))
		if err != nil {
			t.Fatal(err)
		}
		actual := withEnv(env, map[string]string{"CLAUDE_CONFIG_DIR": settings})
		payload := personPayload(t, "SessionStart", session, root, nil)
		Run([]string{"claude-code", "SessionStart"}, bytes.NewReader(payload), &bytes.Buffer{}, &bytes.Buffer{}, actual)
		db, err := sql.Open("sqlite", filepath.Join(h.recordDirectory(), "hooks.db"))
		if err != nil {
			t.Fatal(err)
		}
		var branch, home string
		err = db.QueryRow("SELECT branch,agent_home FROM session_profiles WHERE session_id=?", session).Scan(&branch, &home)
		db.Close()
		if err != nil || branch != "topic/windows-safe" || home != settings {
			t.Fatalf("profile: branch=%q settings=%q err=%v", branch, home, err)
		}
	}
}

func TestActivityHookFailureKeepsItsExactSessionAndStep(t *testing.T) {
	h, env := fakeHome(t, true)
	root := repo(t, t.TempDir())
	register(t, h, root, projectID, "on", "")
	env = withEnv(env, map[string]string{"CLAUDE_CODE_ENTRYPOINT": "cli"})
	featureFault = func(feature string) error {
		if feature == codeNotice {
			return errors.New("private diagnostic")
		}
		return nil
	}
	t.Cleanup(func() { featureFault = nil })
	payload := personPayload(t, "SessionStart", "named", root, nil)
	Run([]string{"claude-code", "SessionStart"}, bytes.NewReader(payload), &bytes.Buffer{}, &bytes.Buffer{}, env)
	got := loadHookErrors(hookErrorsPath(h.recordDirectory()))
	for _, err := range got.Recent {
		if err.Code == codeNotice && err.Activity != nil && err.Activity.Session == "named" &&
			err.Activity.Project == projectID && !err.Activity.StepAt.IsZero() {
			return
		}
	}
	_, err := os.Stat(hookErrorsPath(h.recordDirectory()))
	t.Fatalf("session failure wasn't attributed: %+v (%v)", got.Recent, err)
}
