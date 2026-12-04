package hook

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strconv"

	"github.com/mex-memory/mex/native/capture"
	"github.com/mex-memory/mex/native/index/shift"
	"github.com/mex-memory/mex/native/internal/contract"
	"github.com/mex-memory/mex/native/internal/shellparse"
	"github.com/mex-memory/mex/native/record/place"
)

// maxShiftFileBytes caps how much of an edited file the hook reads to place a
// hunk. Bigger files are marked changed until the re-parse.
const maxShiftFileBytes = 4 << 20

var errNoDetection = errors.New("network detection is skipped on the hook path")

// noteEdit keeps the file index exact after an edit: for each edited file in an
// indexed checkout it writes a line shift, so outlines stay right until the
// background re-parse. It never parses, never opens a database, and ignores
// every error. It returns the edits it placed, or found it couldn't place,
// for the session's record of changed lines.
func noteEdit(ev contract.Event, recordDirectory string) []fileEdit {
	if recordDirectory == "" || ev.Kind != contract.PostTool || ev.Tool == nil || ev.Tool.Output == nil || !ev.Tool.Output.OK || ev.Tool.Output.Interrupted {
		return nil
	}
	edits := editsOf(*ev.Tool, ev.Cwd)
	if len(edits) == 0 {
		return nil
	}
	var noted []fileEdit
	location := place.Location{Directory: recordDirectory}
	wrote := false
	for _, edit := range edits {
		rel, inCheckout := "", false
		if ev.Checkout != "" {
			rel, inCheckout = place.RelativeToCheckout(ev.Checkout, edit.path)
		}
		edit.rel, _ = capture.EditPath(ev.Checkout, edit.path)
		checkout, indexed := shift.FindCheckout(location.Directory, edit.path)
		if !indexed && edit.rel == "" {
			continue
		}
		info, err := os.Stat(edit.path)
		if (indexed || inCheckout) && err == nil && info.Mode().IsRegular() && info.Size() <= maxShiftFileBytes &&
			(!edit.placed && len(edit.hunks) > 0 || inCheckout && shift.HasDocumentationSyntax(edit.path)) {
			if after, err := os.ReadFile(edit.path); err == nil {
				lang := shift.LangOf(edit.path)
				if !edit.placed && len(edit.hunks) > 0 {
					edit.ranges, edit.placed = shift.RangesFromHunks(string(after), edit.hunks, lang)
				}
				if inCheckout {
					edit.documentation = shift.DocumentationOnly(rel, string(after), edit.response, edit.hunks)
				}
			}
		}
		indexRel := rel
		if indexed && (!inCheckout || checkout.Root != ev.Checkout) {
			indexRel, indexed = place.RelativeToCheckout(checkout.Root, edit.path)
		}
		edit.indexed = indexed
		if indexed {
			edit.path = filepath.Join(checkout.Root, filepath.FromSlash(indexRel))
		}
		noted = append(noted, edit)
		if !indexed || err != nil || !info.Mode().IsRegular() || edit.placed && len(edit.ranges) == 0 {
			continue
		}
		ranges := edit.ranges
		if ranges == nil {
			ranges = []shift.Range{}
		}
		record := shift.Shift{Path: indexRel, MtimeNS: strconv.FormatInt(info.ModTime().UnixNano(), 10), Ranges: ranges, Unknown: !edit.placed}
		if shift.WriteShift(shift.Directory(location.Directory, checkout.ProjectID), checkout.Key, record) == nil {
			wrote = true
		}
	}
	if wrote {
		shift.MarkPending(location.Directory)
	}
	return noted
}

type fileEdit struct {
	path                          string
	ranges                        []shift.Range
	placed                        bool
	hunks                         []shift.Hunk
	rel                           string
	response                      string
	indexed, documentation, whole bool
}

// editsOf lists the files a tool changed, with exact ranges when the agent
// reported them, or the hunks to place.
func editsOf(tool contract.Tool, cwd string) []fileEdit {
	switch tool.Name {
	case contract.ToolEdit, contract.ToolWrite:
		if tool.Input.Path == "" {
			return nil
		}
		edit := fileEdit{path: tool.Input.Path, response: tool.Output.Text}
		if ranges, ok := shift.RangesFromStructuredPatch(tool.Output.Text, shift.LangOf(tool.Input.Path)); ok {
			edit.ranges, edit.placed = ranges, true
		} else if tool.Name == contract.ToolEdit && tool.Input.Old != nil && tool.Input.New != nil {
			edit.hunks = []shift.Hunk{{Old: *tool.Input.Old, New: *tool.Input.New}}
		}
		if tool.Name == contract.ToolWrite && !edit.placed {
			var result struct {
				Type string `json:"type"`
			}
			edit.whole = json.Unmarshal([]byte(edit.response), &result) == nil && result.Type == "create"
		}
		return []fileEdit{edit}
	case contract.ToolOther:
		if tool.RawName != "MultiEdit" && tool.RawName != "NotebookEdit" {
			return nil
		}
		var in struct {
			Path     string `json:"file_path"`
			Notebook string `json:"notebook_path"`
			Edits    []struct {
				Old string `json:"old_string"`
				New string `json:"new_string"`
			} `json:"edits"`
		}
		if json.Unmarshal(tool.RawInput, &in) != nil {
			return nil
		}
		if tool.RawName == "NotebookEdit" && in.Notebook != "" {
			return []fileEdit{{path: shellparse.Resolve(cwd, in.Notebook), whole: true}}
		}
		if in.Path == "" {
			return nil
		}
		edit := fileEdit{path: shellparse.Resolve(cwd, in.Path), response: tool.Output.Text}
		edit.ranges, edit.placed = shift.RangesFromStructuredPatch(edit.response, shift.LangOf(edit.path))
		for _, h := range in.Edits {
			edit.hunks = append(edit.hunks, shift.Hunk{Old: h.Old, New: h.New})
		}
		return []fileEdit{edit}
	case contract.ToolPatch:
		var edits []fileEdit
		for _, file := range tool.Input.Files {
			if file.Path == "" {
				continue
			}
			edit := fileEdit{path: file.Path, whole: file.Kind == "add" || file.Kind == "delete"}
			for _, hunk := range file.Hunks {
				edit.hunks = append(edit.hunks, shift.Hunk{Old: hunk.Old, New: hunk.New, Linewise: true})
			}
			edits = append(edits, edit)
		}
		return edits
	}
	return nil
}
