// Package claude is the Claude Code profile.
//
// Payload and reply shapes follow the Claude Code hooks reference, read on
// 12 Nov 2026. Hooks are registered in exec form (command plus args, no shell).
package claude

import (
	"encoding/json"
	"strconv"
	"strings"
	"time"

	"github.com/mex-memory/mex/native/internal/adapter"
	"github.com/mex-memory/mex/native/internal/contract"
	"github.com/mex-memory/mex/native/internal/shellparse"
)

const Agent = "claude-code"

func init() { adapter.Register(Profile{}) }

type Profile struct{}

func (Profile) ParseInstructionLoad(nativeEvent string, raw []byte) (adapter.InstructionLoad, bool, error) {
	if nativeEvent != "InstructionsLoaded" {
		return adapter.InstructionLoad{}, false, nil
	}
	var p struct {
		SessionID string `json:"session_id"`
		AgentID   string `json:"agent_id"`
		Cwd       string `json:"cwd"`
		Path      string `json:"file_path"`
	}
	if err := json.Unmarshal(raw, &p); err != nil {
		return adapter.InstructionLoad{}, true, err
	}
	return adapter.InstructionLoad{Event: contract.Event{Agent: Agent, SessionID: p.SessionID, AgentID: p.AgentID, Cwd: p.Cwd}, Path: absPath(p.Cwd, p.Path)}, true, nil
}

// Claude Code in VS Code puts one block of its own before the first prompt of
// a session. The person didn't type it, so it goes before anything matches,
// ranks or records the prompt. Only one closed block at the very start goes:
// an unclosed or oversized one leaves the prompt as it came.
const (
	hostBlockOpen  = "<browser_instruction>"
	hostBlockClose = "</browser_instruction>"
	maxHostBlock   = 16 << 10
)

func typedPrompt(text string) string {
	if !strings.HasPrefix(text, hostBlockOpen) {
		return text
	}
	end := strings.Index(text[:min(len(text), maxHostBlock)], hostBlockClose)
	if end < 0 {
		return text
	}
	return strings.TrimLeft(text[end+len(hostBlockClose):], "\r\n")
}

// Claude Code writes some prompts itself and sends them like the person's.
// These are every shape found in real sessions' prompts (hosts 2.1.33x–2.1.34x):
//   - a background task's result: a <task-notification> block naming the task;
//   - a message from a subagent (its hand-back) or from another session: an
//     <agent-message> or <cross-session-message> block. The transcript puts a
//     header line before it; the hook's prompt (2.1.340) starts at the block;
//   - a notice that a watched session went idle, saying it is automated;
//   - the turn that resumes work after a usage limit resets.
const (
	taskNotification = "<task-notification>"
	peerHeader       = "Another Claude session sent a message:"
	agentMessage     = "<agent-message from="
	sessionMessage   = "<cross-session-message from="
	idleNotice       = "[Cross-session idle notice] "
	idleAutomated    = "This is an automated notice"
	limitResumeStart = "Your "
	limitResume      = " usage limit has reset. Continue the task you were working on when the limit was reached"
	hostHead         = 512
)

// hostNotification reports a prompt Claude Code wrote, not the person. It is
// the host's or an agent's text, so it is never "what the person said", a
// control, or a prompt moment. Only the start of the prompt is read: a
// person who quotes one of these mid-prompt is still the person speaking.
func hostNotification(text string) bool {
	text = strings.TrimLeft(text, " \t\r\n")
	head := text[:min(len(text), hostHead)]
	switch {
	case strings.HasPrefix(head, taskNotification):
		return strings.Contains(head, "<task-id>")
	case strings.HasPrefix(head, peerHeader):
		rest := strings.TrimLeft(head[len(peerHeader):], " \t\r\n")
		return strings.HasPrefix(rest, agentMessage) || strings.HasPrefix(rest, sessionMessage)
	case strings.HasPrefix(head, agentMessage) || strings.HasPrefix(head, sessionMessage):
		// Without the header, the tag must stand alone on the first line, as
		// the host writes it: a person's prompt that starts with the tag and
		// goes on is still the person's.
		line, _, ok := strings.Cut(head, "\n")
		return ok && strings.HasSuffix(strings.TrimRight(line, " \t\r"), `">`)
	case strings.HasPrefix(head, idleNotice):
		return strings.Contains(head, idleAutomated)
	case strings.HasPrefix(head, limitResumeStart):
		// The plan's name sits between the two parts, on the first line.
		line := head[:min(len(head), 160)]
		if end := strings.IndexByte(line, '\n'); end >= 0 {
			line = line[:end]
		}
		return strings.Contains(line, limitResume)
	}
	return false
}

var caps = adapter.Capabilities{
	Agent: Agent,
	Kinds: []adapter.KindSupport{
		{Kind: contract.SessionStart, NativeEvent: "SessionStart", Context: adapter.ChannelSystem, PersonLine: true, TimeoutSeconds: 10},
		{Kind: contract.Prompt, NativeEvent: "UserPromptSubmit", Context: adapter.ChannelSystem, ConsumePrompt: true, PersonLine: true, TimeoutSeconds: 10},
		{Kind: contract.PreTool, NativeEvent: "PreToolUse", Context: adapter.ChannelSystem, Deny: true, ReplaceInput: true, PersonLine: true, TimeoutSeconds: 10},
		{Kind: contract.PostTool, NativeEvent: "PostToolUse", Context: adapter.ChannelToolResult, ReplaceOutput: true, PersonLine: true, TimeoutSeconds: 10},
		{Kind: contract.PostToolFailure, NativeEvent: "PostToolUseFailure", Context: adapter.ChannelToolResult, PersonLine: true, TimeoutSeconds: 10},
		{Kind: contract.PostToolBatch, NativeEvent: "PostToolBatch", Context: adapter.ChannelSystem, PersonLine: true, TimeoutSeconds: 10},
		// PreCompact's stdout becomes compaction instructions, so its empty
		// reply is no output at all; MEX steers it as plain text, not as reply
		// context. Claude Code discards systemMessage here (docs, 13 Nov 2026).
		{Kind: contract.PreCompact, NativeEvent: "PreCompact", Context: adapter.ChannelNone, TimeoutSeconds: 10},
		// PostCompact can't add context; the recovery block goes out on
		// SessionStart with source "compact".
		{Kind: contract.PostCompact, NativeEvent: "PostCompact", Context: adapter.ChannelNone, TimeoutSeconds: 10},
		{Kind: contract.SubagentStart, NativeEvent: "SubagentStart", Context: adapter.ChannelSystem, PersonLine: true, TimeoutSeconds: 10},
		{Kind: contract.Stop, NativeEvent: "Stop", Context: adapter.ChannelSystem, Deny: true, PersonLine: true, TimeoutSeconds: 10},
		// SessionEnd hooks share a 1.5 s budget by default.
		{Kind: contract.SessionEnd, NativeEvent: "SessionEnd", Context: adapter.ChannelNone, TimeoutSeconds: 1},
	},
	FailureBlocks:  false,
	SubagentID:     "agent_id",
	SettingsFile:   ".claude/settings.json",
	PolicySwitches: []string{"managed-settings.json: allowManagedHooksOnly", "settings.json: disableAllHooks"},
}

func (Profile) Capabilities() adapter.Capabilities { return caps }

func (Profile) Command(binary, nativeEvent string) adapter.Command {
	return adapter.Command{Path: binary, Args: []string{Agent, nativeEvent}}
}

func (Profile) EmptyReply(nativeEvent string) []byte {
	if nativeEvent == "PreCompact" {
		// Any stdout here would become instructions for the summary.
		return []byte{}
	}
	return []byte("{}\n")
}

// payload is the union of the fields MEX reads from any Claude Code hook.
type payload struct {
	SessionID      string          `json:"session_id"`
	TranscriptPath string          `json:"transcript_path"`
	Cwd            string          `json:"cwd"`
	HookEventName  string          `json:"hook_event_name"`
	AgentID        string          `json:"agent_id"`
	Source         string          `json:"source"`
	Model          string          `json:"model"`
	AgentType      string          `json:"agent_type"`
	Prompt         string          `json:"prompt"`
	ToolName       string          `json:"tool_name"`
	ToolUseID      string          `json:"tool_use_id"`
	ToolInput      json.RawMessage `json:"tool_input"`
	ToolResponse   json.RawMessage `json:"tool_response"`
	DurationMS     int64           `json:"duration_ms"`
	Error          string          `json:"error"`
	IsInterrupt    bool            `json:"is_interrupt"`
	CompactSummary string          `json:"compact_summary"`
	StopHookActive bool            `json:"stop_hook_active"`
	ToolCalls      []batchCall     `json:"tool_calls"`
}

type batchCall struct {
	ToolName     string          `json:"tool_name"`
	ToolInput    json.RawMessage `json:"tool_input"`
	ToolResponse json.RawMessage `json:"tool_response"`
	// ToolUseID is the same id PostToolUse sends for this call. The batch
	// otherwise could not be told from another call in the same turn.
	ToolUseID string `json:"tool_use_id"`
}

func (Profile) Parse(nativeEvent string, raw []byte) (contract.Event, error) {
	kind, ok := caps.KindFor(nativeEvent)
	if !ok {
		return contract.Event{}, adapter.ErrUnknownEvent
	}
	var p payload
	if err := json.Unmarshal(raw, &p); err != nil {
		return contract.Event{}, err
	}
	ev := contract.Event{
		Agent:      Agent,
		Kind:       kind,
		SessionID:  p.SessionID,
		AgentID:    p.AgentID,
		Cwd:        p.Cwd,
		Transcript: p.TranscriptPath,
		Model:      p.Model,
		AgentType:  p.AgentType,
	}
	switch kind {
	case contract.PostCompact:
		ev.Summary = p.CompactSummary
	case contract.Stop:
		ev.StopActive = p.StopHookActive
	case contract.SessionStart:
		ev.Source = p.Source
	case contract.Prompt:
		// Claude Code doesn't say whether a prompt was typed or pasted.
		ev.Prompt = &contract.PromptIn{Text: typedPrompt(p.Prompt), Typed: !hostNotification(p.Prompt)}
	case contract.PreTool:
		t := parseTool(p.ToolName, p.ToolInput, p.Cwd)
		ev.Tool = &t
	case contract.PostTool:
		t := parseTool(p.ToolName, p.ToolInput, p.Cwd)
		t.Output = &contract.ToolOutput{Text: responseText(p.ToolResponse), OK: true,
			Background: t.Name == contract.ToolShell && backgrounded(p.ToolInput, p.ToolResponse)}
		ev.Tool = &t
	case contract.PostToolFailure:
		t := parseTool(p.ToolName, p.ToolInput, p.Cwd)
		t.Output = &contract.ToolOutput{Text: p.Error, OK: false, ExitCode: exitCode(p.Error), Interrupted: p.IsInterrupt}
		ev.Tool = &t
	case contract.PostToolBatch:
		ev.Batch = make([]contract.Tool, 0, len(p.ToolCalls))
		for _, c := range p.ToolCalls {
			t := parseTool(c.ToolName, c.ToolInput, p.Cwd)
			t.UseID = c.ToolUseID
			t.Output = &contract.ToolOutput{Text: responseText(c.ToolResponse), OK: true,
				Background: t.Name == contract.ToolShell && backgrounded(c.ToolInput, c.ToolResponse)}
			ev.Batch = append(ev.Batch, t)
		}
	}
	if ev.Tool != nil {
		if ev.Tool.Name == contract.ToolShell && ev.Tool.Output != nil && p.DurationMS > 0 && p.DurationMS <= int64(24*time.Hour/time.Millisecond) {
			ev.Tool.Output.Duration = time.Duration(p.DurationMS) * time.Millisecond
		}
		ev.Tool.UseID = p.ToolUseID
	}
	return ev, nil
}

// claudeInput is the union of the built-in tools' input fields.
type claudeInput struct {
	FilePath  string  `json:"file_path"`
	Offset    *int    `json:"offset"`
	Limit     *int    `json:"limit"`
	OldString *string `json:"old_string"`
	NewString *string `json:"new_string"`
	Content   *string `json:"content"`
	Command   string  `json:"command"`
	Pattern   string  `json:"pattern"`
	Path      string  `json:"path"`
	Glob      string  `json:"glob"`
	Type      string  `json:"type"`
}

func parseTool(name string, rawInput json.RawMessage, cwd string) contract.Tool {
	t := contract.Tool{Name: contract.ToolOther, RawName: name, RawInput: rawInput}
	var in claudeInput
	if len(rawInput) > 0 {
		_ = json.Unmarshal(rawInput, &in)
	}
	switch name {
	case "Read":
		t.Name = contract.ToolRead
		t.Input = contract.ToolInput{Path: absPath(cwd, in.FilePath), Offset: in.Offset, Limit: in.Limit}
	case "Edit":
		t.Name = contract.ToolEdit
		t.Input = contract.ToolInput{Path: absPath(cwd, in.FilePath), Old: in.OldString, New: in.NewString}
	case "Write":
		t.Name = contract.ToolWrite
		t.Input = contract.ToolInput{Path: absPath(cwd, in.FilePath), Content: in.Content}
	case "Bash", "PowerShell":
		t.Name = contract.ToolShell
		t.Input = contract.ToolInput{Command: in.Command}
	case "Grep":
		t.Name = contract.ToolSearch
		t.Input = contract.ToolInput{Pattern: in.Pattern, Path: absPath(cwd, in.Path), Filter: in.Glob}
		if t.Input.Filter == "" && in.Type != "" {
			t.Input.Filter = "type:" + in.Type
		}
	case "Glob":
		t.Name = contract.ToolGlob
		t.Input = contract.ToolInput{Pattern: in.Pattern, Path: absPath(cwd, in.Path)}
	}
	return t
}

// responseText flattens a tool response to text. PostToolUse sends the tool's
// structured result; PostToolBatch sends the serialized text the model saw.
func responseText(raw json.RawMessage) string {
	if len(raw) == 0 {
		return ""
	}
	var s string
	if json.Unmarshal(raw, &s) == nil {
		return s
	}
	var shell struct {
		Stdout *string `json:"stdout"`
		Stderr string  `json:"stderr"`
	}
	if json.Unmarshal(raw, &shell) == nil && shell.Stdout != nil {
		if shell.Stderr == "" {
			return *shell.Stdout
		}
		return *shell.Stdout + "\n" + shell.Stderr
	}
	return string(raw)
}

// backgrounded reports a Bash call run with run_in_background, or one whose
// response names the background task it became. Its success only means the
// command started.
func backgrounded(input, response json.RawMessage) bool {
	var in struct {
		RunInBackground bool `json:"run_in_background"`
	}
	if len(input) > 0 && json.Unmarshal(input, &in) == nil && in.RunInBackground {
		return true
	}
	var out struct {
		BackgroundTaskID string `json:"backgroundTaskId"`
	}
	return len(response) > 0 && json.Unmarshal(response, &out) == nil && out.BackgroundTaskID != ""
}

// exitCode reads "Exit code N" from the first line of a shell failure.
func exitCode(errText string) *int {
	line, _, _ := strings.Cut(errText, "\n")
	rest, ok := strings.CutPrefix(line, "Exit code ")
	if !ok {
		return nil
	}
	n, err := strconv.Atoi(strings.TrimSpace(rest))
	if err != nil {
		return nil
	}
	return &n
}

type output struct {
	Decision           string          `json:"decision,omitempty"`
	Reason             string          `json:"reason,omitempty"`
	SystemMessage      string          `json:"systemMessage,omitempty"`
	HookSpecificOutput *specificOutput `json:"hookSpecificOutput,omitempty"`
}

type specificOutput struct {
	HookEventName            string          `json:"hookEventName"`
	AdditionalContext        string          `json:"additionalContext,omitempty"`
	PermissionDecision       string          `json:"permissionDecision,omitempty"`
	PermissionDecisionReason string          `json:"permissionDecisionReason,omitempty"`
	UpdatedInput             json.RawMessage `json:"updatedInput,omitempty"`
	UpdatedToolOutput        json.RawMessage `json:"updatedToolOutput,omitempty"`
}

func (pr Profile) Render(ev contract.Event, r contract.Reply) ([]byte, []string) {
	support, ok := caps.Support(ev.Kind)
	if !ok || r.Empty() {
		return pr.EmptyReply(support.NativeEvent), nil
	}
	var dropped []string
	if r.ConsumePrompt {
		if ev.Kind == contract.Prompt && support.ConsumePrompt {
			// Consumed controls carry only a confirmation for the person.
			b, err := json.Marshal(output{Decision: "block", Reason: r.PersonLine})
			if err != nil {
				return pr.EmptyReply(support.NativeEvent), []string{"consume_prompt"}
			}
			return append(b, '\n'), nil
		}
		dropped = append(dropped, "consume_prompt")
	}
	out := output{}
	spec := &specificOutput{HookEventName: support.NativeEvent}

	if r.Context != "" {
		if support.Context == adapter.ChannelNone {
			dropped = append(dropped, "context")
		} else {
			spec.AdditionalContext = contract.EnsureMarked(r.Context)
		}
	}

	if r.Decision == contract.Deny {
		switch {
		case !support.Deny:
			dropped = append(dropped, "decision")
		case ev.Kind == contract.PreTool:
			spec.PermissionDecision = "deny"
			spec.PermissionDecisionReason = r.Reason
		case ev.Kind == contract.Stop:
			// decision "block" is a blocking error: the person sees a
			// stop-hook problem. One more instruction before the turn ends
			// is non-error feedback, so the reason goes to additionalContext.
			if r.Reason != "" {
				// The person sees this reason as "Stop hook says": its marker
				// names what it is.
				marked := contract.MarkAs("send-back", r.Reason)
				if spec.AdditionalContext != "" {
					spec.AdditionalContext += "\n\n" + marked
				} else {
					spec.AdditionalContext = marked
				}
			}
		}
	}

	if r.ReplaceInput != nil {
		if updated, ok := replaceInput(support, ev.Tool, *r.ReplaceInput); ok {
			// No permission decision on purpose: "allow" would skip the
			// person's permission prompt. Without one, Claude Code applies the
			// new input and runs its usual permission checks against it.
			spec.UpdatedInput = updated
		} else {
			dropped = append(dropped, "replace_input")
		}
	}

	if r.ReplaceOutput != nil {
		if updated, ok := replaceOutput(support, ev.Tool, *r.ReplaceOutput); ok {
			spec.UpdatedToolOutput = updated
		} else {
			dropped = append(dropped, "replace_output")
		}
	}

	if r.PersonLine != "" {
		if support.PersonLine {
			out.SystemMessage = r.PersonLine
		} else {
			dropped = append(dropped, "person_line")
		}
	}

	if spec.AdditionalContext != "" || spec.PermissionDecision != "" || spec.UpdatedInput != nil || spec.UpdatedToolOutput != nil {
		out.HookSpecificOutput = spec
	}
	if out == (output{}) {
		// Everything was dropped: answer like the empty reply (on PreCompact,
		// "{}" would become compaction instructions).
		return pr.EmptyReply(support.NativeEvent), dropped
	}
	b, err := json.Marshal(out)
	if err != nil {
		return pr.EmptyReply(support.NativeEvent), append(dropped, "all")
	}
	return append(b, '\n'), dropped
}

// replaceInput rebuilds the agent's own tool input with the replaced fields.
// Claude Code replaces the whole input object, so unchanged fields are kept.
func replaceInput(support adapter.KindSupport, tool *contract.Tool, in contract.ToolInput) (json.RawMessage, bool) {
	if !support.ReplaceInput || tool == nil {
		return nil, false
	}
	fields := map[string]any{}
	if len(tool.RawInput) > 0 && json.Unmarshal(tool.RawInput, &fields) != nil {
		return nil, false
	}
	set := func(key string, v any) { fields[key] = v }
	switch tool.Name {
	case contract.ToolShell:
		if in.Command == "" {
			return nil, false
		}
		set("command", in.Command)
	case contract.ToolRead:
		if in.Path != "" {
			set("file_path", in.Path)
		}
		if in.Offset != nil {
			set("offset", *in.Offset)
		}
		if in.Limit != nil {
			set("limit", *in.Limit)
		}
	case contract.ToolEdit:
		if in.Old != nil {
			set("old_string", *in.Old)
		}
		if in.New != nil {
			set("new_string", *in.New)
		}
	case contract.ToolWrite:
		if in.Content != nil {
			set("content", *in.Content)
		}
	case contract.ToolSearch, contract.ToolGlob:
		if in.Pattern != "" {
			set("pattern", in.Pattern)
		}
		if in.Path != "" {
			set("path", in.Path)
		}
	default:
		return nil, false
	}
	b, err := json.Marshal(fields)
	return b, err == nil
}

// replaceOutput builds updatedToolOutput. Its value must match the tool's own
// output shape, which MEX knows for the shell tools and for Read of a text
// file, where the replacement becomes the file content the model sees.
func replaceOutput(support adapter.KindSupport, tool *contract.Tool, out contract.ToolOutput) (json.RawMessage, bool) {
	if !support.ReplaceOutput || tool == nil {
		return nil, false
	}
	switch tool.Name {
	case contract.ToolShell:
		b, err := json.Marshal(map[string]any{
			"stdout": out.Text, "stderr": "", "interrupted": false, "isImage": false,
		})
		return b, err == nil
	case contract.ToolRead:
		if tool.Output == nil {
			return nil, false
		}
		var resp map[string]json.RawMessage
		if json.Unmarshal([]byte(tool.Output.Text), &resp) != nil {
			return nil, false
		}
		var kind string
		var file map[string]any
		if json.Unmarshal(resp["type"], &kind) != nil {
			return nil, false
		}
		if kind == "text" {
			if json.Unmarshal(resp["file"], &file) != nil || file == nil {
				return nil, false
			}
		} else {
			resp = map[string]json.RawMessage{"type": json.RawMessage(`"text"`)}
			file = map[string]any{"filePath": tool.Input.Path}
		}
		lines := strings.Count(out.Text, "\n")
		if out.Text != "" && !strings.HasSuffix(out.Text, "\n") {
			lines++
		}
		file["content"], file["numLines"], file["startLine"] = out.Text, lines, 1
		if kind != "text" {
			file["totalLines"] = max(lines, out.ReadTotalLines)
		}
		encoded, err := json.Marshal(file)
		if err != nil {
			return nil, false
		}
		resp["file"] = encoded
		b, err := json.Marshal(resp)
		return b, err == nil
	}
	return nil, false
}

// absPath gives tool paths one form across agents and OSes; "" stays "".
func absPath(cwd, p string) string {
	if p == "" {
		return ""
	}
	return shellparse.Resolve(cwd, p)
}
