package hook

import (
	"bytes"
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/mex-memory/mex/native/internal/contract"
	"github.com/mex-memory/mex/native/internal/proc"
)

// personalExcludeTimeout covers a few Git listings plus starting Node.
// A prompt hook has 10s; this stays inside it and then fails open.
const personalExcludeTimeout = 8 * time.Second

// personalExcludeCooldown skips another Node start when the last one could
// not change the exclude file. A mex command does not use this pause.
const personalExcludeCooldown = 30 * time.Second

// personalNote is one sentence about a personal rule that is already in Git.
type personalNote struct {
	Key  string `json:"key"`
	Note string `json:"note"`
}

type personalExcludeReply struct {
	Notes []personalNote `json:"notes"`
}

// healPersonalRules asks the CLI to record a moved personal rule's new path.
// Tests replace it. The real one never panics and never returns an error:
// the agent keeps working.
var healPersonalRules = spawnPersonalExcludeHeal

func personalExcludeNotice(ev contract.Event, h home) []personalNote {
	if ev.Checkout == "" || ev.ProjectID == "" || h.mex == "" {
		return nil
	}
	switch ev.Kind {
	case contract.SessionStart, contract.Prompt, contract.Stop:
	default:
		return nil
	}
	if !personalExcludeNeedsHeal(ev.Checkout, h.mex, ev.ProjectID) {
		return nil
	}
	return healPersonalRules(h, ev.Checkout, ev.ProjectID)
}

func joinPersonalNotes(notes []personalNote) string {
	lines := make([]string, 0, len(notes))
	for _, note := range notes {
		if note.Note != "" {
			lines = append(lines, note.Note)
		}
	}
	return strings.Join(lines, "\n")
}

func excludeModTime(root string) int64 {
	file, ok := personalExcludeFile(root)
	if !ok {
		return 0
	}
	st, err := os.Lstat(file)
	if err != nil || !st.Mode().IsRegular() {
		return 0
	}
	return st.ModTime().UnixNano()
}

func cooldownFile(mex, projectID string) string {
	return filepath.Join(mex, "projects", projectID, "personal-exclude-cooldown")
}

func personalExcludeCooling(mex, projectID, root string) bool {
	if !projectIDRe().MatchString(projectID) {
		return false
	}
	body, err := os.ReadFile(cooldownFile(mex, projectID))
	if err != nil {
		return false
	}
	parts := strings.Split(strings.TrimSpace(string(body)), " ")
	if len(parts) != 2 {
		return false
	}
	when, err := strconv.ParseInt(parts[0], 10, 64)
	if err != nil {
		return false
	}
	mtime, err := strconv.ParseInt(parts[1], 10, 64)
	if err != nil || excludeModTime(root) != mtime {
		return false
	}
	return time.Since(time.UnixMilli(when)) < personalExcludeCooldown
}

func markPersonalExcludeCooldown(mex, projectID, root string) {
	if !projectIDRe().MatchString(projectID) {
		return
	}
	dir := filepath.Join(mex, "projects", projectID)
	st, err := os.Lstat(dir)
	if err != nil || !st.IsDir() || st.Mode()&os.ModeSymlink != 0 {
		return
	}
	text := strconv.FormatInt(time.Now().UnixMilli(), 10) + " " + strconv.FormatInt(excludeModTime(root), 10) + "\n"
	_ = os.WriteFile(cooldownFile(mex, projectID), []byte(text), 0o600)
}

func spawnPersonalExcludeHeal(h home, root, projectID string) []personalNote {
	if personalExcludeCooling(h.mex, projectID, root) {
		return nil
	}
	l, ok := h.launcher()
	if !ok || !exists(l.Entry) || !exists(l.Node) {
		return nil
	}
	before := excludeModTime(root)
	ctx, cancel := context.WithTimeout(context.Background(), personalExcludeTimeout)
	defer cancel()
	body, err := json.Marshal(map[string]string{"root": root, "projectId": projectID})
	if err != nil {
		return nil
	}
	cmd := proc.Hide(exec.CommandContext(ctx, l.Node, l.Entry, "__heal-personal-rules"))
	cmd.Dir = root
	cmd.Stdin = bytes.NewReader(body)
	// The hook's own environment can point at the person's real home.
	// This repair must use the same MEX home the hook already resolved.
	env := append(os.Environ(),
		"MEX_HOME="+filepath.Dir(h.mex),
		"MEX_BACKGROUND=1",
		"MEX_INSTALL_AUTO=0",
		"MEX_TELEMETRY=0",
	)
	// An empty home would point Node at the wrong place. Leave the process
	// values when this hook was not given a home directory.
	if h.user != "" {
		env = append(env, "HOME="+h.user, "USERPROFILE="+h.user)
	}
	cmd.Env = env
	out, _ := cmd.Output()
	if excludeModTime(root) == before {
		markPersonalExcludeCooldown(h.mex, projectID, root)
	}
	var reply personalExcludeReply
	if json.Unmarshal(bytes.TrimSpace(out), &reply) != nil {
		return nil
	}
	return reply.Notes
}

func projectDir(mex, projectID string) (string, bool) {
	if !projectIDRe().MatchString(projectID) {
		return "", false
	}
	dir := filepath.Join(mex, "projects", projectID)
	st, err := os.Lstat(dir)
	if err != nil || !st.IsDir() || st.Mode()&os.ModeSymlink != 0 {
		return "", false
	}
	return dir, true
}

type saidFile struct {
	Version int      `json:"version"`
	Said    []string `json:"said"`
}

type pendingFile struct {
	Version int            `json:"version"`
	Items   []personalNote `json:"items"`
}

// rememberPersonalExclude records that the sentence was shown.
func rememberPersonalExclude(mex, projectID string, notes []personalNote) {
	dir, ok := projectDir(mex, projectID)
	if !ok || len(notes) == 0 {
		return
	}
	said := saidFile{Version: 1}
	if body, err := os.ReadFile(filepath.Join(dir, "personal-exclude-said.json")); err == nil && len(body) <= 64*1024 {
		_ = json.Unmarshal(body, &said)
	}
	if said.Version != 1 {
		said = saidFile{Version: 1}
	}
	have := map[string]struct{}{}
	for _, key := range said.Said {
		have[key] = struct{}{}
	}
	for _, note := range notes {
		if note.Key == "" {
			continue
		}
		if _, seen := have[note.Key]; seen {
			continue
		}
		have[note.Key] = struct{}{}
		said.Said = append(said.Said, note.Key)
	}
	if len(said.Said) > 256 {
		said.Said = said.Said[len(said.Said)-256:]
	}
	if body, err := json.Marshal(said); err == nil {
		_ = writePlain(filepath.Join(dir, "personal-exclude-said.json"), append(body, '\n'))
	}
	pendingPath := filepath.Join(dir, "personal-exclude-pending.json")
	body, err := os.ReadFile(pendingPath)
	if err != nil || len(body) > 64*1024 {
		return
	}
	var pending pendingFile
	if json.Unmarshal(body, &pending) != nil || pending.Version != 1 {
		return
	}
	var left []personalNote
	for _, item := range pending.Items {
		if _, seen := have[item.Key]; !seen {
			left = append(left, item)
		}
	}
	if len(left) == 0 {
		_ = os.Remove(pendingPath)
		return
	}
	pending.Items = left
	if next, err := json.Marshal(pending); err == nil {
		_ = writePlain(pendingPath, append(next, '\n'))
	}
}

func writePlain(file string, body []byte) error {
	st, err := os.Lstat(file)
	if err == nil && (st.Mode()&os.ModeSymlink != 0 || !st.Mode().IsRegular()) {
		return os.ErrInvalid
	}
	if err != nil && !os.IsNotExist(err) {
		return err
	}
	temporary := file + ".tmp"
	if err := os.WriteFile(temporary, body, 0o600); err != nil {
		return err
	}
	return os.Rename(temporary, file)
}
