// Package crossing remembers a rule an agent went past a speed bump to break.
// The rule keeps holding until that edit is in this checkout's HEAD. An
// uncommitted edit is not evidence the rule is wrong, and a later session in
// the same checkout still has to face it. Once the edit is committed, or the
// file is gone, the ordinary verdict applies again.
package crossing

import (
	"bytes"
	"compress/zlib"
	"context"
	"crypto/sha1"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"hash"
	"io"
	"os"
	"path"
	"path/filepath"
	"strings"

	"github.com/mex-memory/mex/native/internal/filelock"
	"github.com/mex-memory/mex/native/record/place"
)

const (
	// objectBytes is the most of one loose git object the hook will inflate.
	objectBytes = 8 << 20
	setBytes    = 1 << 20
)

// hashLimit is how much of one file a hook will hash. The read is streamed,
// so the baseline is a hash rather than a copy. Past this the file is
// "large": the exception stays, because a commit we can read is not proof
// this file changed. Tests may lower it.
var hashLimit int64 = 32 << 20

// fileSnap is the worktree file as it was before the edit that crossed.
type fileSnap struct {
	Rel       string `json:"rel"`
	Content   string `json:"content"` // sha256 of the worktree bytes, or absent / large / unreadable
	Blob      string `json:"blob,omitempty"`
	BlobLF    string `json:"blob_lf,omitempty"`
	Blob256   string `json:"blob256,omitempty"`
	Blob256LF string `json:"blob256_lf,omitempty"`
}

// ruleSnap is one rule the agent deliberately crossed, and the commit that
// was HEAD when it did.
type ruleSnap struct {
	ID    string     `json:"id"`
	Head  string     `json:"head,omitempty"`
	Files []fileSnap `json:"files"`
	// Trees is the blob id of each crossed path at a commit the loose-object
	// read could not see, keyed by that commit. An empty string means the
	// path is not in the commit. A missing commit means we have not asked yet.
	Trees map[string]map[string]string `json:"trees,omitempty"`
}

// baseSnap is the worktree file before a shell command whose new bytes were
// not in the command. The post-tool hook is another process, so the pre-image
// has to be on disk already. It is not a deliberate crossing until the diff
// shows the rule was broken.
type baseSnap struct {
	Snap fileSnap `json:"snap"`
	At   int64    `json:"at"`
}

type setFile struct {
	Rules []ruleSnap          `json:"rules"`
	Heads map[string]string   `json:"heads,omitempty"`
	Bases map[string]baseSnap `json:"bases,omitempty"`
}

// commitState is what one commit says about an open crossing.
type commitState int

const (
	commitUnknown commitState = iota
	commitHeld
	commitPast
)

// Set is the checkout's open crossings. A missing file is an empty set.
type Set struct {
	checkout  string
	recordDir string
	rules     map[string]ruleSnap
	heads     map[string]string
	bases     map[string]baseSnap
	head      string
	headOK    bool
	headRead  bool
	gitDir    string
	objectDir string
	located   bool
	locateOK  bool
}

// noteOverlap, when set by a test, runs after this note has read the crossing
// file and before that read is merged back. Two processes can overlap those
// steps. Production leaves it nil.
var noteOverlap func()

// Open reads the checkout's crossings. A missing or unreadable file is an
// empty set, which keeps nothing: the hook then behaves as it did before.
// The checkout is stored by its real path, the same path a brief uses, so a
// slashed path and a cleaned one name one file.
func Open(recordDir, checkout string) *Set {
	checkout = canonical(checkout)
	s := &Set{checkout: checkout, recordDir: recordDir, rules: map[string]ruleSnap{}}
	if recordDir == "" || checkout == "" {
		return s
	}
	data, err := readRegular(pathFor(recordDir, checkout), setBytes)
	if err != nil {
		return s
	}
	var file setFile
	if json.Unmarshal(data, &file) != nil {
		return s
	}
	for _, rule := range file.Rules {
		if rule.ID == "" || len(rule.Files) == 0 {
			continue
		}
		s.rules[rule.ID] = rule
	}
	s.heads = file.Heads
	s.bases = file.Bases
	return s
}

// Keeps reports that id was deliberately crossed and the edit is still only
// in the working tree. False means the ordinary verdict stands: the rule was
// not crossed, the edit was reverted, the file is gone, or the change is in
// HEAD. An unreadable commit keeps the exception; it is not treated as released.
// If required paths are supplied, each must itself have been crossed,
// still differ from its own baseline and remain uncommitted.
func (s *Set) Keeps(id string, required ...string) bool {
	if s == nil {
		return false
	}
	s.absorbIfHeld()
	rule, ok := s.rules[id]
	if !ok || len(rule.Files) == 0 {
		return false
	}
	dirty := false
	var matched map[string]bool
	if len(required) > 0 {
		matched = make(map[string]bool, len(required))
		for _, rel := range required {
			matched[rel] = false
		}
	}
	for _, file := range rule.Files {
		now := s.snapshot(file.Rel).Content
		if now == "absent" {
			return false // renamed or deleted: the rule's file is gone
		}
		if now == file.Content && file.Content != "large" && file.Content != "unreadable" {
			continue
		}
		dirty = true
		if _, required := matched[file.Rel]; required {
			if now == "large" || now == "unreadable" || file.Content == "large" || file.Content == "unreadable" {
				return false
			}
			matched[file.Rel] = true
		}
	}
	if !dirty {
		return false // back to the bytes from before the cross
	}
	for _, found := range matched {
		if !found {
			return false
		}
	}
	head, ok := s.headCommit()
	if !ok || head == rule.Head {
		// No commit id, or HEAD has not moved. A missing id is not a commit
		// of the edit: ask again on a later hook.
		return true
	}
	if len(required) == 0 {
		return s.committedPast(head, rule) != commitPast
	}
	blobs, ok := s.blobsAt(head, rule)
	if !ok {
		return true
	}
	for _, file := range rule.Files {
		if matched[file.Rel] && verdict(blobs, ruleSnap{Files: []fileSnap{file}}) == commitPast {
			return false
		}
	}
	return true
}

// Note records that id was deliberately crossed in rel, using the bytes on
// disk now (the edit has not been applied yet). A crossing that is still
// uncommitted keeps its original baseline. Two notes at once both stay:
// the write re-reads the file under the same lock the hooks database uses.
func Note(recordDir, checkout, id, rel string) error {
	checkout = canonical(checkout)
	if recordDir == "" || checkout == "" || !safeID(id) || !safeRel(rel) {
		return nil
	}
	s := Open(recordDir, checkout)
	before := make(map[string]ruleSnap, len(s.rules))
	for rid, rule := range s.rules {
		before[rid] = rule
	}
	s.dropReleased()
	dropped := map[string]ruleSnap{}
	for rid, rule := range before {
		if _, ok := s.rules[rid]; !ok {
			dropped[rid] = rule
		}
	}
	snap := s.snapshot(rel)
	head, _ := s.headCommit()
	if noteOverlap != nil {
		noteOverlap()
	}
	err := s.locked(func() error {
		fresh := Open(recordDir, checkout)
		for rid, was := range dropped {
			if cur, ok := fresh.rules[rid]; ok && sameFiles(cur, was) {
				delete(fresh.rules, rid)
			}
		}
		for rid, rule := range s.rules {
			if cur, ok := fresh.rules[rid]; ok {
				cur.Trees = unionTrees(cur.Trees, rule.Trees)
				fresh.rules[rid] = cur
			}
		}
		for fp, oid := range s.heads {
			if fresh.heads == nil {
				fresh.heads = map[string]string{}
			}
			if _, ok := fresh.heads[fp]; !ok {
				fresh.heads[fp] = oid
			}
		}
		if rule, ok := fresh.rules[id]; ok {
			if !rule.has(rel) {
				rule.Files = append(rule.Files, snap)
				fresh.rules[id] = rule
			}
			return fresh.save()
		}
		fresh.rules[id] = ruleSnap{ID: id, Head: head, Files: []fileSnap{snap}}
		return fresh.save()
	})
	// The lock was busy. The note is a side file, merged by the next hook
	// that gets the lock. The main file is not written without it.
	if err != nil && errors.Is(err, context.DeadlineExceeded) && writeHeld(recordDir, checkout, heldNote{ID: id, Head: head, File: snap}) == nil {
		return nil
	}
	return err
}

// dropReleased forgets a crossing whose file is gone or whose edit is in
// HEAD. A baseline that still matches is kept: the edit that crossed may
// not have been written yet, and a second note must not drop the first.
func (s *Set) dropReleased() {
	for id, rule := range s.rules {
		if s.released(rule) {
			delete(s.rules, id)
		}
	}
}

func (s *Set) released(rule ruleSnap) bool {
	if len(rule.Files) == 0 {
		return true
	}
	for _, file := range rule.Files {
		if s.snapshot(file.Rel).Content == "absent" {
			return true
		}
	}
	head, ok := s.headCommit()
	if !ok || head == rule.Head {
		return false
	}
	return s.committedPast(head, rule) == commitPast
}

func (r ruleSnap) has(rel string) bool {
	for _, file := range r.Files {
		if file.Rel == rel {
			return true
		}
	}
	return false
}

func sameFiles(a, b ruleSnap) bool {
	if len(a.Files) != len(b.Files) {
		return false
	}
	for i := range a.Files {
		if a.Files[i].Rel != b.Files[i].Rel || a.Files[i].Content != b.Files[i].Content {
			return false
		}
	}
	return true
}

func unionTrees(a, b map[string]map[string]string) map[string]map[string]string {
	if len(a) == 0 && len(b) == 0 {
		return nil
	}
	out := map[string]map[string]string{}
	for head, files := range a {
		out[head] = copyBlobs(files)
	}
	for head, files := range b {
		if out[head] == nil {
			out[head] = copyBlobs(files)
			continue
		}
		for rel, blob := range files {
			out[head][rel] = blob
		}
	}
	return out
}

func copyBlobs(in map[string]string) map[string]string {
	out := make(map[string]string, len(in))
	for rel, blob := range in {
		out[rel] = blob
	}
	return out
}

func (s *Set) save() error {
	file := setFile{Heads: s.heads, Bases: s.bases}
	if len(s.heads) == 0 {
		file.Heads = nil
	}
	if len(s.bases) == 0 {
		file.Bases = nil
	}
	for _, rule := range s.rules {
		file.Rules = append(file.Rules, rule)
	}
	data, err := json.Marshal(file)
	if err != nil {
		return err
	}
	if int64(len(data)) > setBytes {
		return os.ErrInvalid
	}
	dest := pathFor(s.recordDir, s.checkout)
	if err := os.MkdirAll(filepath.Dir(dest), 0o700); err != nil {
		return err
	}
	tmp := fmt.Sprintf("%s.%d.tmp", dest, os.Getpid())
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return err
	}
	if err := os.Rename(tmp, dest); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return nil
}

func (s *Set) locked(fn func() error) error {
	if s == nil || s.recordDir == "" || s.checkout == "" {
		if s == nil {
			return nil
		}
		return fn()
	}
	dest := pathFor(s.recordDir, s.checkout)
	if err := os.MkdirAll(filepath.Dir(dest), 0o700); err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(context.Background(), gitBound)
	defer cancel()
	lock, err := filelock.Lock(ctx, dest)
	if err != nil {
		return err
	}
	defer filelock.Unlock(lock)
	// A note that could not lock last time is merged before this write, so
	// the two cannot overwrite each other.
	_ = absorbHeld(s.recordDir, s.checkout)
	return fn()
}

func canonical(checkout string) string {
	if checkout == "" {
		return ""
	}
	if real, err := place.RealPath(checkout); err == nil && real != "" {
		return real
	}
	return checkout
}

func pathFor(recordDir, checkout string) string {
	return filepath.Join(recordDir, "speed-bump", "crossed", place.ShortHash(checkout)+".json")
}

func (s *Set) headCommit() (string, bool) {
	if !s.headRead {
		s.headRead = true
		if oid, needGit, fp := readHeadFiles(s.checkout); oid != "" {
			s.head, s.headOK = oid, true
		} else if needGit {
			if id, ok := s.heads[fp]; ok {
				if validSHA(id) {
					s.head, s.headOK = id, true
				}
			} else if id, ok := s.askHead(fp); ok {
				s.head, s.headOK = id, true
			}
		}
	}
	return s.head, s.headOK
}

func (s *Set) askHead(fp string) (string, bool) {
	if fp == "" {
		return "", false
	}
	ctx, cancel := context.WithTimeout(context.Background(), gitBound)
	defer cancel()
	out, err := runGitCommand(ctx, s.checkout, "rev-parse", "--verify", "--quiet", "HEAD")
	if err != nil {
		// A finished git that has no commit is an answer. A timeout or a
		// missing git is not, and the next hook asks again. A path past the
		// Windows limit is not "no commit": caching that would stop asking
		// and would write a record for a checkout git never read.
		if ctx.Err() == nil && gitRan(err) && !longPathRefusal(err) {
			if s.heads == nil {
				s.heads = map[string]string{}
			}
			s.heads[fp] = ""
			s.rememberHead(fp, "")
		}
		return "", false
	}
	id := strings.ToLower(strings.TrimSpace(string(out)))
	if !validSHA(id) {
		return "", false
	}
	if s.heads == nil {
		s.heads = map[string]string{}
	}
	s.heads[fp] = id
	s.rememberHead(fp, id)
	return id, true
}

func (s *Set) rememberHead(fp, id string) {
	if s.recordDir == "" {
		return
	}
	_ = s.locked(func() error {
		fresh := Open(s.recordDir, s.checkout)
		if fresh.heads == nil {
			fresh.heads = map[string]string{}
		}
		fresh.heads[fp] = id
		return fresh.save()
	})
}

func (s *Set) dirs() (gitDir, objectDir string, ok bool) {
	if !s.located {
		s.located = true
		s.gitDir, s.objectDir, s.locateOK = locateGit(s.checkout)
	}
	return s.gitDir, s.objectDir, s.locateOK
}

// committedPast reports whether every crossed file is in this commit as
// different bytes than the baseline. A file still at its baseline, or absent
// from the commit while it is still in the worktree, keeps the exception.
// Unknown keeps it too, and is not stored: the next hook asks again.
func (s *Set) committedPast(head string, rule ruleSnap) commitState {
	blobs, ok := s.blobsAt(head, rule)
	if !ok {
		return commitUnknown
	}
	return verdict(blobs, rule)
}

func (s *Set) blobsAt(head string, rule ruleSnap) (map[string]string, bool) {
	if blobs, ok := s.handBlobs(head, rule); ok {
		return blobs, true
	}
	if blobs, ok := cachedBlobs(rule, head); ok {
		return blobs, true
	}
	blobs, ok := s.askTree(head, rule)
	if !ok {
		return nil, false
	}
	s.rememberTree(head, rule.ID, blobs)
	return blobs, true
}

func cachedBlobs(rule ruleSnap, head string) (map[string]string, bool) {
	blobs := rule.Trees[head]
	if blobs == nil {
		return nil, false
	}
	for _, file := range rule.Files {
		if _, ok := blobs[file.Rel]; !ok {
			return nil, false
		}
	}
	return blobs, true
}

func (s *Set) handBlobs(head string, rule ruleSnap) (map[string]string, bool) {
	_, objectDir, ok := s.dirs()
	if !ok || !validSHA(head) {
		return nil, false
	}
	blobs := make(map[string]string, len(rule.Files))
	for _, file := range rule.Files {
		blob, found, readable := treeBlob(objectDir, head, file.Rel)
		if !readable {
			return nil, false
		}
		if found {
			blobs[file.Rel] = blob
		} else {
			blobs[file.Rel] = ""
		}
	}
	return blobs, true
}

func (s *Set) askTree(head string, rule ruleSnap) (map[string]string, bool) {
	if !validSHA(head) || len(rule.Files) == 0 {
		return nil, false
	}
	rels := make([]string, 0, len(rule.Files))
	for _, file := range rule.Files {
		if !safeRel(file.Rel) {
			return nil, false
		}
		rels = append(rels, file.Rel)
	}
	ctx, cancel := context.WithTimeout(context.Background(), gitBound)
	defer cancel()
	args := append([]string{"ls-tree", "-z", head, "--"}, rels...)
	out, err := runGitCommand(ctx, s.checkout, args...)
	if err != nil {
		return nil, false
	}
	return parseLsTree(out, rels)
}

func (s *Set) rememberTree(head, id string, blobs map[string]string) {
	if rule, ok := s.rules[id]; ok {
		if rule.Trees == nil {
			rule.Trees = map[string]map[string]string{}
		}
		rule.Trees[head] = copyBlobs(blobs)
		s.rules[id] = rule
	}
	if s.recordDir == "" {
		return
	}
	_ = s.locked(func() error {
		fresh := Open(s.recordDir, s.checkout)
		rule, ok := fresh.rules[id]
		if !ok {
			return nil
		}
		if rule.Trees == nil {
			rule.Trees = map[string]map[string]string{}
		}
		rule.Trees[head] = copyBlobs(blobs)
		fresh.rules[id] = rule
		return fresh.save()
	})
}

// verdict is commitPast only when every file is in this commit and none of
// them is still the baseline. One file we cannot judge keeps the whole rule.
func verdict(blobs map[string]string, rule ruleSnap) commitState {
	if len(rule.Files) == 0 {
		return commitPast
	}
	for _, file := range rule.Files {
		blob, ok := blobs[file.Rel]
		if !ok {
			return commitUnknown
		}
		if file.Content == "large" || file.Content == "unreadable" {
			// No baseline. Keep the exception: a commit we can read is not
			// proof this file changed.
			return commitUnknown
		}
		if blob == "" || matchesBaseline(blob, file) {
			return commitHeld
		}
		if !canJudge(blob, file) {
			return commitUnknown
		}
	}
	return commitPast
}

func matchesBaseline(blob string, file fileSnap) bool {
	if blob == "" || file.Content == "absent" || file.Content == "large" || file.Content == "unreadable" {
		return false
	}
	if len(blob) == 64 {
		return blob == file.Blob256 || (file.Blob256LF != "" && blob == file.Blob256LF)
	}
	return blob == file.Blob || (file.BlobLF != "" && blob == file.BlobLF)
}

func canJudge(blob string, file fileSnap) bool {
	if file.Content == "absent" || file.Content == "large" || file.Content == "unreadable" {
		return true
	}
	if len(blob) == 64 {
		return file.Blob256 != "" || file.Blob256LF != ""
	}
	return len(blob) == 40 && (file.Blob != "" || file.BlobLF != "")
}

func (s *Set) snapshot(rel string) fileSnap {
	snap := fileSnap{Rel: rel, Content: "unreadable"}
	if !safeRel(rel) {
		return snap
	}
	p := filepath.Join(s.checkout, filepath.FromSlash(rel))
	info, err := os.Lstat(p)
	if err != nil {
		snap.Content = "absent"
		return snap
	}
	if !info.Mode().IsRegular() || info.Mode()&os.ModeSymlink != 0 {
		snap.Content = "large"
		return snap
	}
	if info.Size() > hashLimit {
		snap.Content = "large"
		return snap
	}
	content, blob, blob256, blobLF, blob256LF, ok := hashWorktree(p, info.Size())
	if !ok {
		return snap
	}
	snap.Content = content
	snap.Blob = blob
	snap.Blob256 = blob256
	snap.BlobLF = blobLF
	snap.Blob256LF = blob256LF
	return snap
}

// hashWorktree hashes the file in two passes at most. The second pass runs
// only when the file has CRLF, and only to match the line-feed blob git
// stores. The bytes are not kept.
func hashWorktree(p string, size int64) (content, blob, blob256, blobLF, blob256LF string, ok bool) {
	f, err := os.Open(p)
	if err != nil {
		return "", "", "", "", "", false
	}
	defer f.Close()
	contentH := sha256.New()
	blobH := sha1.New()
	blob256H := sha256.New()
	fmt.Fprintf(blobH, "blob %d\x00", size)
	fmt.Fprintf(blob256H, "blob %d\x00", size)
	buf := make([]byte, 32<<10)
	var nread int64
	var prev byte
	var havePrev bool
	pairs := 0
	for {
		n, rerr := f.Read(buf)
		if n > 0 {
			chunk := buf[:n]
			_, _ = contentH.Write(chunk)
			_, _ = blobH.Write(chunk)
			_, _ = blob256H.Write(chunk)
			nread += int64(n)
			for _, b := range chunk {
				if havePrev && prev == '\r' && b == '\n' {
					pairs++
				}
				prev = b
				havePrev = true
			}
		}
		if rerr == io.EOF {
			break
		}
		if rerr != nil {
			return "", "", "", "", "", false
		}
	}
	if nread != size {
		return "", "", "", "", "", false
	}
	content = hex.EncodeToString(contentH.Sum(nil))
	blob = hex.EncodeToString(blobH.Sum(nil))
	blob256 = hex.EncodeToString(blob256H.Sum(nil))
	if pairs == 0 {
		return content, blob, blob256, "", "", true
	}
	if _, err := f.Seek(0, io.SeekStart); err != nil {
		return "", "", "", "", "", false
	}
	stripped := size - int64(pairs)
	lf1 := sha1.New()
	lf256 := sha256.New()
	fmt.Fprintf(lf1, "blob %d\x00", stripped)
	fmt.Fprintf(lf256, "blob %d\x00", stripped)
	if !writeLineFeed(f, lf1, lf256) {
		return "", "", "", "", "", false
	}
	return content, blob, blob256, hex.EncodeToString(lf1.Sum(nil)), hex.EncodeToString(lf256.Sum(nil)), true
}

// writeLineFeed copies f to both hashes with CRLF reduced to LF, which is
// what git stores when the worktree file has carriage returns.
func writeLineFeed(f io.Reader, a, b hash.Hash) bool {
	buf := make([]byte, 32<<10)
	var hold bool
	flush := func(p []byte) bool {
		if len(p) == 0 {
			return true
		}
		_, errA := a.Write(p)
		_, errB := b.Write(p)
		return errA == nil && errB == nil
	}
	for {
		n, err := f.Read(buf)
		for _, c := range buf[:n] {
			if hold {
				hold = false
				if c == '\n' {
					if !flush([]byte{'\n'}) {
						return false
					}
					continue
				}
				if !flush([]byte{'\r', c}) {
					return false
				}
				continue
			}
			if c == '\r' {
				hold = true
				continue
			}
			if !flush([]byte{c}) {
				return false
			}
		}
		if err == io.EOF {
			if hold && !flush([]byte{'\r'}) {
				return false
			}
			return true
		}
		if err != nil {
			return false
		}
	}
}

func sameBlob(blob string, file fileSnap) bool {
	return matchesBaseline(blob, file)
}

func blobHash(h hash.Hash, data []byte) string {
	fmt.Fprintf(h, "blob %d\x00", len(data))
	_, _ = h.Write(data)
	return hex.EncodeToString(h.Sum(nil))
}

func blobSHA1(data []byte) string {
	return blobHash(sha1.New(), data)
}

func safeID(id string) bool {
	return id != "" && len(id) <= 128 && !strings.ContainsAny(id, "/\\\r\n\x00")
}

func safeRel(rel string) bool {
	if rel == "" || len(rel) > 512 || path.Clean(rel) != rel || strings.Contains(rel, "..") {
		return false
	}
	if strings.ContainsAny(rel, "\\\x00\r\n") || filepath.IsAbs(rel) {
		return false
	}
	return true
}

func validSHA(s string) bool {
	if len(s) != 40 && len(s) != 64 {
		return false
	}
	for _, c := range s {
		if (c < '0' || c > '9') && (c < 'a' || c > 'f') {
			return false
		}
	}
	return true
}

func readRegular(name string, max int64) ([]byte, error) {
	info, err := os.Lstat(name)
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() || info.Mode()&os.ModeSymlink != 0 || info.Size() > max {
		return nil, os.ErrInvalid
	}
	f, err := os.Open(name)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, max+1))
	if err != nil || int64(len(data)) > max {
		return nil, os.ErrInvalid
	}
	return data, nil
}

// treeBlob reads path's blob id from a loose commit. found is false when the
// tree was readable and does not contain the path. readable is false when the
// object is packed or otherwise unavailable. Alternates are followed, so a
// borrowed loose object is still a hand-read.
func treeBlob(objectDir, head, rel string) (blob string, found, readable bool) {
	if !validSHA(head) || !safeRel(rel) {
		return "", false, false
	}
	raw, ok := loose(objectDir, head)
	if !ok {
		return "", false, false
	}
	kind, body, ok := gitObject(raw)
	if !ok || kind != "commit" {
		return "", false, false
	}
	tree := commitHeader(body, "tree")
	if !validSHA(tree) || len(tree) != len(head) {
		return "", false, false
	}
	return walkTree(objectDir, tree, strings.Split(rel, "/"), len(head)/2)
}

func walkTree(objectDir, sha string, parts []string, hashLen int) (string, bool, bool) {
	raw, ok := loose(objectDir, sha)
	if !ok {
		return "", false, false
	}
	kind, body, ok := gitObject(raw)
	if !ok || kind != "tree" {
		return "", false, false
	}
	mode, entry, found, well := treeEntry(body, parts[0], hashLen)
	if !well {
		return "", false, false
	}
	if !found {
		return "", false, true
	}
	isTree := mode == "40000" || mode == "040000"
	if len(parts) == 1 {
		if isTree {
			return "", false, true
		}
		return entry, true, true
	}
	if !isTree || !validSHA(entry) {
		return "", false, true
	}
	return walkTree(objectDir, entry, parts[1:], hashLen)
}

func treeEntry(body []byte, name string, hashLen int) (mode, sha string, found, well bool) {
	if hashLen != 20 && hashLen != 32 {
		return "", "", false, false
	}
	for len(body) > 0 {
		sp := bytes.IndexByte(body, ' ')
		nul := bytes.IndexByte(body, 0)
		if sp <= 0 || nul < sp+1 || nul+1+hashLen > len(body) {
			return "", "", false, false
		}
		entryMode := string(body[:sp])
		entryName := string(body[sp+1 : nul])
		entrySHA := hex.EncodeToString(body[nul+1 : nul+1+hashLen])
		body = body[nul+1+hashLen:]
		if entryName == name {
			return entryMode, entrySHA, true, true
		}
	}
	return "", "", false, true
}

func commitHeader(body []byte, key string) string {
	for _, line := range bytes.Split(body, []byte("\n")) {
		if len(line) == 0 {
			break
		}
		k, v, ok := strings.Cut(string(line), " ")
		if ok && k == key {
			return v
		}
	}
	return ""
}

func gitObject(raw []byte) (kind string, body []byte, ok bool) {
	r, err := zlib.NewReader(bytes.NewReader(raw))
	if err != nil {
		return "", nil, false
	}
	defer r.Close()
	data, err := io.ReadAll(io.LimitReader(r, objectBytes+1))
	if err != nil || len(data) > objectBytes {
		return "", nil, false
	}
	nul := bytes.IndexByte(data, 0)
	if nul <= 0 {
		return "", nil, false
	}
	header := string(data[:nul])
	kind, _, ok = strings.Cut(header, " ")
	if !ok || (kind != "commit" && kind != "tree" && kind != "blob") {
		return "", nil, false
	}
	return kind, data[nul+1:], true
}
