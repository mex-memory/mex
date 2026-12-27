package crossing

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"time"

	"github.com/mex-memory/mex/native/internal/filelock"
)

const (
	// A shell command can run for a long time. The pre-image has to still be
	// here when it finishes. Older than this, the post-tool is not that command.
	baselineKeep = 24 * time.Hour
	baselineMax  = 64
	// Long enough to take a free lock. A busy lock is left for the next hook,
	// which is the retry, so this wait does not stall the agent.
	holdWait = 20 * time.Millisecond
)

// heldNote is one note that could not take the crossing lock. It is merged
// into the main file by the next hook that does.
type heldNote struct {
	ID   string   `json:"id,omitempty"`
	Head string   `json:"head,omitempty"`
	File fileSnap `json:"file"`
	Key  string   `json:"key,omitempty"`
	At   int64    `json:"at,omitempty"`
}

func heldDir(recordDir, checkout string) string {
	return pathFor(recordDir, checkout) + ".held"
}

func baselineKey(session, command, rel string) string {
	sum := sha256.Sum256([]byte(session + "\x00" + command + "\x00" + rel))
	return hex.EncodeToString(sum[:])
}

// RememberBaseline stores the bytes at rel before a shell command runs. The
// command names the file but not the new text, so the speed bump cannot see
// the edit yet. The post-tool process reads this back.
func RememberBaseline(recordDir, checkout, session, command, rel string) error {
	checkout = canonical(checkout)
	if recordDir == "" || checkout == "" || session == "" || command == "" || !safeRel(rel) {
		return nil
	}
	s := Open(recordDir, checkout)
	snap := s.snapshot(rel)
	key := baselineKey(session, command, rel)
	now := time.Now().Unix()
	err := s.locked(func() error {
		fresh := Open(recordDir, checkout)
		fresh.dropOldBases(now)
		if fresh.bases == nil {
			fresh.bases = map[string]baseSnap{}
		}
		fresh.bases[key] = baseSnap{Snap: snap, At: now}
		return fresh.save()
	})
	if err != nil && errors.Is(err, context.DeadlineExceeded) && writeHeld(recordDir, checkout, heldNote{Key: key, File: snap, At: now}) == nil {
		return nil
	}
	return err
}

// NoteFromBaseline records a crossing from the pre-image RememberBaseline
// stored. It is not a knowing cross: the agent was not stopped. No saved
// pre-image means nothing is recorded. The new bytes are not a baseline.
func NoteFromBaseline(recordDir, checkout, session, command, id, rel string) error {
	checkout = canonical(checkout)
	if recordDir == "" || checkout == "" || session == "" || command == "" || !safeID(id) || !safeRel(rel) {
		return nil
	}
	key := baselineKey(session, command, rel)
	s := Open(recordDir, checkout)
	s.absorbIfHeld()
	return s.locked(func() error {
		fresh := Open(recordDir, checkout)
		base, ok := fresh.bases[key]
		if !ok {
			return nil
		}
		delete(fresh.bases, key)
		if rule, exists := fresh.rules[id]; exists {
			if !rule.has(rel) {
				rule.Files = append(rule.Files, base.Snap)
				fresh.rules[id] = rule
			}
		} else {
			head, _ := fresh.headCommit()
			fresh.rules[id] = ruleSnap{ID: id, Head: head, Files: []fileSnap{base.Snap}}
		}
		return fresh.save()
	})
}

func (s *Set) dropOldBases(now int64) {
	if len(s.bases) == 0 {
		return
	}
	cutoff := now - int64(baselineKeep/time.Second)
	for key, base := range s.bases {
		if base.At < cutoff {
			delete(s.bases, key)
		}
	}
	for len(s.bases) > baselineMax {
		var oldestKey string
		var oldest int64
		first := true
		for key, base := range s.bases {
			if first || base.At < oldest {
				first = false
				oldest = base.At
				oldestKey = key
			}
		}
		delete(s.bases, oldestKey)
	}
}

func writeHeld(recordDir, checkout string, note heldNote) error {
	if note.File.Rel == "" || (note.ID == "" && note.Key == "") {
		return os.ErrInvalid
	}
	dir := heldDir(recordDir, checkout)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	data, err := json.Marshal(note)
	if err != nil {
		return err
	}
	for i := 0; i < 5; i++ {
		name := filepath.Join(dir, fmt.Sprintf("%d-%d-%d.json", time.Now().UnixNano(), os.Getpid(), i))
		f, err := os.OpenFile(name, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
		if err != nil {
			continue
		}
		_, werr := f.Write(data)
		cerr := f.Close()
		if werr != nil || cerr != nil {
			_ = os.Remove(name)
			if werr != nil {
				return werr
			}
			return cerr
		}
		return nil
	}
	return os.ErrExist
}

// absorbHeld merges side files into the main crossing file. The caller holds
// the lock. A file that is not a note is removed so it cannot block the next hook.
func absorbHeld(recordDir, checkout string) error {
	dir := heldDir(recordDir, checkout)
	entries, err := os.ReadDir(dir)
	if err != nil || len(entries) == 0 {
		return nil
	}
	fresh := Open(recordDir, checkout)
	changed := false
	for _, entry := range entries {
		if entry.IsDir() {
			continue
		}
		name := filepath.Join(dir, entry.Name())
		raw, err := os.ReadFile(name)
		if err != nil {
			continue
		}
		var note heldNote
		if json.Unmarshal(raw, &note) != nil || note.File.Rel == "" || !safeRel(note.File.Rel) {
			_ = os.Remove(name)
			continue
		}
		if note.Key != "" {
			if fresh.bases == nil {
				fresh.bases = map[string]baseSnap{}
			}
			if cur, ok := fresh.bases[note.Key]; !ok || note.At >= cur.At {
				fresh.bases[note.Key] = baseSnap{Snap: note.File, At: note.At}
				changed = true
			}
		} else if safeID(note.ID) {
			rule := fresh.rules[note.ID]
			if rule.ID == "" {
				rule = ruleSnap{ID: note.ID, Head: note.Head, Files: []fileSnap{note.File}}
				fresh.rules[note.ID] = rule
				changed = true
			} else if !rule.has(note.File.Rel) {
				rule.Files = append(rule.Files, note.File)
				fresh.rules[note.ID] = rule
				changed = true
			}
		}
		_ = os.Remove(name)
	}
	if !changed {
		return nil
	}
	return fresh.save()
}

// absorbIfHeld merges a side file when the lock is free. A busy lock leaves
// the note where it is; the next hook tries again.
func (s *Set) absorbIfHeld() {
	if s == nil || s.recordDir == "" || s.checkout == "" {
		return
	}
	entries, err := os.ReadDir(heldDir(s.recordDir, s.checkout))
	if err != nil || len(entries) == 0 {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), holdWait)
	defer cancel()
	lock, err := filelock.Lock(ctx, pathFor(s.recordDir, s.checkout))
	if err != nil {
		return
	}
	defer filelock.Unlock(lock)
	if absorbHeld(s.recordDir, s.checkout) != nil {
		return
	}
	fresh := Open(s.recordDir, s.checkout)
	s.rules = fresh.rules
	s.heads = fresh.heads
	s.bases = fresh.bases
}
