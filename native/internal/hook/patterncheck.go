package hook

import (
	"encoding/json"
	"io"
	"os"
	"path/filepath"

	"github.com/mex-memory/mex/native/index"
	"github.com/mex-memory/mex/native/pattern"
)

// Bounds on the area a pattern check reads. A partial area can't prove rarity.
const (
	patternCheckFiles     = 5000
	patternCheckFileBytes = 512 << 10
	patternCheckBytes     = 64 << 20
	patternCheckMax       = 64 // candidates in one request
)

type patternCheckRequest struct {
	Checkout        string              `json:"checkout"`
	ProjectID       string              `json:"project_id"`
	RecordDirectory string              `json:"record_directory"`
	Scope           []string            `json:"scope"` // the entry's scope globs: the area
	Candidates      []pattern.Candidate `json:"candidates"`
	// When present, these are the regular blobs in the pinned scope, one ID per file.
	PinnedBlobs     *[]string `json:"pinned_blobs,omitempty"`
	IndexScopeMasks []uint16  `json:"index_scope_masks,omitempty"`
	History         []byte    `json:"history,omitempty"`
	Directives      []string  `json:"directives,omitempty"`
}

// patternCheck answers `mex-hook --pattern-check`: the $0 self-check for
// patterns learned from a review, run in the background before an entry is
// written. The area's files are listed by the file index and read from the
// checkout; without a complete area the frequency is unknown and anti patterns are
// dropped.
func patternCheck(stdin io.Reader, stdout io.Writer) int {
	var req patternCheckRequest
	enc := json.NewEncoder(stdout)
	if err := json.NewDecoder(io.LimitReader(stdin, maxPayload)).Decode(&req); err != nil || req.Checkout == "" || len(req.Candidates) > patternCheckMax {
		_ = enc.Encode(checkFailure{Error: "invalid request"})
		return 2
	}
	results := make([]pattern.Verdict, len(req.Candidates))
	if len(req.Directives) != 0 {
		if len(req.Directives) > patternCheckMax || len(req.History) > 4<<20 {
			_ = enc.Encode(checkFailure{Error: "invalid request"})
			return 2
		}
		_ = enc.Encode(struct {
			Counts []int `json:"history_adds"`
		}{pattern.DirectiveHistory(string(req.History), req.Directives)})
		return 0
	}
	if req.PinnedBlobs != nil {
		if len(req.Scope) > 12 || len(req.IndexScopeMasks) != 0 && len(req.IndexScopeMasks) != len(*req.PinnedBlobs) {
			_ = enc.Encode(checkFailure{Error: "invalid request"})
			return 2
		}
		results = checkPinnedArea(req.Checkout, *req.PinnedBlobs, req.IndexScopeMasks, len(req.Scope), req.Candidates)
	} else {
		area := readArea(req)
		for i, c := range req.Candidates {
			results[i] = pattern.SelfCheck(c, area)
		}
	}
	for i, c := range req.Candidates {
		results[i].Directive = c.Match == "literal" && pattern.IsDirectiveLiteral(c.Pattern)
	}
	_ = enc.Encode(struct {
		OK      bool              `json:"ok"`
		Results []pattern.Verdict `json:"results"`
	}{true, results})
	return 0
}

// readArea reads the files the scope covers, or returns nil when the index
// can't say which files those are.
func readArea(req patternCheckRequest) pattern.Area {
	if req.RecordDirectory == "" || req.ProjectID == "" || len(req.Scope) == 0 {
		return nil
	}
	idx, err := index.Open(req.RecordDirectory, req.ProjectID, req.Checkout)
	if err != nil {
		return nil
	}
	defer idx.Close()
	seen := map[string]bool{}
	var paths []string
	for _, glob := range req.Scope {
		found, truncated, err := idx.PathsMatching(glob, patternCheckFiles)
		if err != nil || truncated {
			return nil
		}
		for _, p := range found {
			if seen[p] {
				continue
			}
			if len(paths) == patternCheckFiles {
				return nil
			}
			seen[p] = true
			paths = append(paths, p)
		}
	}
	root, err := os.OpenRoot(req.Checkout)
	if err != nil {
		return nil
	}
	defer root.Close()
	area := pattern.Area{}
	total := 0
	for _, p := range paths {
		info, err := root.Stat(filepath.FromSlash(p))
		if err != nil || !info.Mode().IsRegular() || info.Size() > patternCheckFileBytes || info.Size() > int64(patternCheckBytes-total) {
			return nil
		}
		data, err := root.ReadFile(filepath.FromSlash(p))
		if err != nil || len(data) > patternCheckFileBytes || len(data) > patternCheckBytes-total {
			return nil
		}
		total += len(data)
		area = append(area, string(data))
	}
	return area
}
