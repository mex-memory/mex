// Package crossing remembers a rule an agent went past a speed bump to break.
// The rule keeps holding until that edit is in this checkout's HEAD. An
// uncommitted edit is not evidence the rule is wrong, and a later session in
// the same checkout still has to face it. Once the edit is committed, or the
// file is gone, the ordinary verdict applies again.
package crossing

import (
	"bytes"
	"compress/zlib"
	"crypto/sha1"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path"
	"path/filepath"
	"strings"

	"github.com/mex-memory/mex/native/internal/gitstate"
	"github.com/mex-memory/mex/native/record/place"
)

const (
	// fileBytes is the most of one file the exception compares. Larger files
	// have no baseline, so a moved HEAD releases the exception.
	fileBytes = 1 << 20
	// indexBytes is the most of a git index the hook will parse.
	indexBytes = 32 << 20
	// objectBytes is the most of one loose git object the hook will inflate.
	objectBytes = 8 << 20
	setBytes    = 1 << 20
)

// fileSnap is the worktree file as it was before the edit that crossed.
type fileSnap struct {
	Rel     string `json:"rel"`
	Content string `json:"content"` // sha256, or absent / large / unreadable
	Blob    string `json:"blob,omitempty"`
	BlobLF  string `json:"blob_lf,omitempty"`
}

// ruleSnap is one rule the agent deliberately crossed, and the commit that
// was HEAD when it did.
type ruleSnap struct {
	ID    string     `json:"id"`
	Head  string     `json:"head,omitempty"`
	Files []fileSnap `json:"files"`
}

type setFile struct {
	Rules []ruleSnap `json:"rules"`
}

// Set is the checkout's open crossings. A missing file is an empty set.
type Set struct {
	checkout  string
	rules     map[string]ruleSnap
	head      string
	headOK    bool
	headRead  bool
	gitDir    string
	objectDir string
	located   bool
	locateOK  bool
}

// Open reads the checkout's crossings. A missing or unreadable file is an
// empty set, which keeps nothing: the hook then behaves as it did before.
// The checkout is stored by its real path, the same path a brief uses, so a
// slashed path and a cleaned one name one file.
func Open(recordDir, checkout string) *Set {
	checkout = canonical(checkout)
	s := &Set{checkout: checkout, rules: map[string]ruleSnap{}}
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
	return s
}

// Keeps reports that id was deliberately crossed and the edit is still only
// in the working tree. False means the ordinary verdict stands: the rule was
// not crossed, the edit was reverted, the file is gone, or the change is in
// HEAD.
func (s *Set) Keeps(id string) bool {
	if s == nil {
		return false
	}
	rule, ok := s.rules[id]
	if !ok || len(rule.Files) == 0 {
		return false
	}
	dirty := false
	for _, file := range rule.Files {
		now := s.snapshot(file.Rel).Content
		if now == "absent" {
			return false // renamed or deleted: the rule's file is gone
		}
		if now == file.Content && file.Content != "large" && file.Content != "unreadable" {
			continue
		}
		dirty = true
	}
	if !dirty {
		return false // back to the bytes from before the cross
	}
	head, ok := s.headCommit()
	if !ok {
		// No commit id now. A repo that never had one stays excepted until
		// the file is reverted or gone. One that lost a commit id releases,
		// so a rule is never stuck on forever.
		return rule.Head == ""
	}
	if head == rule.Head {
		return true
	}
	// SHA-256 commits are not read here. Once HEAD moves, the exception
	// ends rather than staying in force.
	if len(head) != 40 {
		return false
	}
	return !s.committedPast(head, rule)
}

// Note records that id was deliberately crossed in rel, using the bytes on
// disk now (the edit has not been applied yet). A crossing that is still
// uncommitted keeps its original baseline.
func Note(recordDir, checkout, id, rel string) error {
	checkout = canonical(checkout)
	if recordDir == "" || checkout == "" || !safeID(id) || !safeRel(rel) {
		return nil
	}
	s := Open(recordDir, checkout)
	s.dropReleased()
	// Still open, including a baseline whose edit has not been written yet.
	// Replacing it would drop the other file of the same crossing.
	if rule, ok := s.rules[id]; ok {
		if !rule.has(rel) {
			rule.Files = append(rule.Files, s.snapshot(rel))
			s.rules[id] = rule
		}
		return s.save(recordDir)
	}
	head, _ := s.headCommit()
	s.rules[id] = ruleSnap{ID: id, Head: head, Files: []fileSnap{s.snapshot(rel)}}
	return s.save(recordDir)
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
	if !ok {
		return rule.Head != ""
	}
	if head == rule.Head {
		return false
	}
	if len(head) != 40 {
		return true
	}
	return s.committedPast(head, rule)
}

func (r ruleSnap) has(rel string) bool {
	for _, file := range r.Files {
		if file.Rel == rel {
			return true
		}
	}
	return false
}

func (s *Set) save(recordDir string) error {
	file := setFile{}
	for _, rule := range s.rules {
		file.Rules = append(file.Rules, rule)
	}
	data, err := json.Marshal(file)
	if err != nil {
		return err
	}
	dest := pathFor(recordDir, s.checkout)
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
		if pos, ok := gitstate.Read(s.checkout); ok && validSHA(pos.Head) {
			s.head, s.headOK = pos.Head, true
		}
	}
	return s.head, s.headOK
}

func (s *Set) dirs() (gitDir, objectDir string, ok bool) {
	if !s.located {
		s.located = true
		s.gitDir, s.objectDir, s.locateOK = locateGit(s.checkout)
	}
	return s.gitDir, s.objectDir, s.locateOK
}

// committedPast reports that every crossed file is in HEAD as different
// bytes than the baseline, or is gone from that commit. One file still at
// its baseline keeps the exception: another file from the same crossing
// being committed is not the whole edit. Unknown, when HEAD has moved, is
// also over: a rule must not stay enforced when we cannot see the commit.
func (s *Set) committedPast(head string, rule ruleSnap) bool {
	gitDir, objectDir, ok := s.dirs()
	if !ok {
		return true
	}
	for _, file := range rule.Files {
		blob, found, readable := treeBlob(objectDir, head, file.Rel)
		switch {
		case readable && found:
			if sameBlob(blob, file) && file.Content != "absent" {
				return false
			}
		case readable && !found:
			if file.Content == "absent" {
				return false
			}
		default:
			sha, parsed := indexBlob(gitDir, file.Rel)
			if !parsed {
				return true
			}
			if file.Content == "absent" {
				if sha == "" {
					return false
				}
				continue
			}
			if sha != "" && sameBlob(sha, file) {
				return false
			}
		}
	}
	return len(rule.Files) > 0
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
	if !info.Mode().IsRegular() || info.Mode()&os.ModeSymlink != 0 || info.Size() > fileBytes {
		snap.Content = "large"
		return snap
	}
	f, err := os.Open(p)
	if err != nil {
		return snap
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, fileBytes+1))
	if err != nil || int64(len(data)) > fileBytes {
		snap.Content = "large"
		return snap
	}
	sum := sha256.Sum256(data)
	snap.Content = hex.EncodeToString(sum[:])
	snap.Blob = blobSHA1(data)
	if lf := bytes.ReplaceAll(data, []byte("\r\n"), []byte("\n")); !bytes.Equal(lf, data) {
		snap.BlobLF = blobSHA1(lf)
	}
	return snap
}

func sameBlob(blob string, file fileSnap) bool {
	return blob != "" && (blob == file.Blob || (file.BlobLF != "" && blob == file.BlobLF))
}

func blobSHA1(data []byte) string {
	h := sha1.New()
	fmt.Fprintf(h, "blob %d\x00", len(data))
	_, _ = h.Write(data)
	return hex.EncodeToString(h.Sum(nil))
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

func locateGit(checkout string) (gitDir, objectDir string, ok bool) {
	dir := filepath.Join(checkout, ".git")
	info, err := os.Lstat(dir)
	if err != nil || info.Mode()&os.ModeSymlink != 0 {
		return "", "", false
	}
	if !info.IsDir() {
		data, err := readRegular(dir, 4096)
		if err != nil || !strings.HasPrefix(string(data), "gitdir: ") {
			return "", "", false
		}
		dir = strings.TrimSpace(strings.TrimPrefix(string(data), "gitdir: "))
		if !filepath.IsAbs(dir) {
			dir = filepath.Join(checkout, dir)
		}
	}
	common := dir
	if data, err := readRegular(filepath.Join(dir, "commondir"), 4096); err == nil {
		common = strings.TrimSpace(string(data))
		if !filepath.IsAbs(common) {
			common = filepath.Join(dir, common)
		}
	}
	return dir, common, true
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
// object is packed or otherwise unavailable.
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
	if !validSHA(tree) {
		return "", false, false
	}
	return walkTree(objectDir, tree, strings.Split(rel, "/"))
}

func walkTree(objectDir, sha string, parts []string) (string, bool, bool) {
	raw, ok := loose(objectDir, sha)
	if !ok {
		return "", false, false
	}
	kind, body, ok := gitObject(raw)
	if !ok || kind != "tree" {
		return "", false, false
	}
	mode, entry, found := treeEntry(body, parts[0])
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
	return walkTree(objectDir, entry, parts[1:])
}

func treeEntry(body []byte, name string) (mode, sha string, found bool) {
	for len(body) > 0 {
		sp := bytes.IndexByte(body, ' ')
		nul := bytes.IndexByte(body, 0)
		if sp <= 0 || nul < sp+1 || nul+21 > len(body) {
			return "", "", false
		}
		entryMode := string(body[:sp])
		entryName := string(body[sp+1 : nul])
		entrySHA := hex.EncodeToString(body[nul+1 : nul+21])
		body = body[nul+21:]
		if entryName == name {
			return entryMode, entrySHA, true
		}
	}
	return "", "", false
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

func loose(objectDir, sha string) ([]byte, bool) {
	if !validSHA(sha) {
		return nil, false
	}
	p := filepath.Join(objectDir, "objects", sha[:2], sha[2:])
	data, err := readRegular(p, objectBytes)
	if err != nil {
		return nil, false
	}
	return data, true
}

// indexBlob reads path's stage-0 blob from a version 2 or 3 index.
// parsed is false when the index is missing, too new, or not understandable.
// A parsed index that lacks the path returns an empty sha.
func indexBlob(gitDir, rel string) (sha string, parsed bool) {
	data, err := readRegular(filepath.Join(gitDir, "index"), indexBytes)
	if err != nil || len(data) < 12 || string(data[:4]) != "DIRC" {
		return "", false
	}
	version := binary.BigEndian.Uint32(data[4:8])
	if version != 2 && version != 3 {
		return "", false
	}
	count := binary.BigEndian.Uint32(data[8:12])
	if count > 500000 {
		return "", false
	}
	off := 12
	for n := uint32(0); n < count; n++ {
		if off+62 > len(data) {
			return "", false
		}
		flags := binary.BigEndian.Uint16(data[off+60 : off+62])
		nameAt := off + 62
		if flags&0x4000 != 0 {
			if version < 3 || nameAt+2 > len(data) {
				return "", false
			}
			nameAt += 2
		}
		nul := bytes.IndexByte(data[nameAt:], 0)
		if nul < 0 {
			return "", false
		}
		name := string(data[nameAt : nameAt+nul])
		length := (nameAt - off) + nul + 1
		if rem := length % 8; rem != 0 {
			length += 8 - rem
		}
		if off+length > len(data) {
			return "", false
		}
		stage := (flags >> 12) & 0x3
		if stage == 0 && name == rel {
			return hex.EncodeToString(data[off+40 : off+60]), true
		}
		off += length
	}
	return "", true
}
