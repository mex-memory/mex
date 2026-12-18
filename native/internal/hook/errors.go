package hook

// Calm errors: the shim always exits 0 with the agent's own "do nothing"
// reply, so an error never stops the agent. What went wrong is kept in a
// small file in the local record. One line, at the first moment the host
// shows it, points to `mex doctor`, and `mex doctor` lists the errors.
//
// The file is written without SQLite, so it works when hooks.db is the
// problem. Counts are totals; the recent list is only the last few details.
// A lock around the read-modify-write keeps two failing hooks from dropping
// a count. The lock is taken only when recording, not on the fast path.

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/mex-memory/mex/native/capture"
	"github.com/mex-memory/mex/native/internal/filelock"
	localrecord "github.com/mex-memory/mex/native/record"
)

const (
	hookErrorsFile    = "hook-errors.json"
	hookErrorsVersion = 1
	// hookErrorsKept bounds the errors kept with their details.
	hookErrorsKept = 20
	// hookErrorDetail bounds one error's detail, in bytes.
	hookErrorDetail = 240
	// hookErrorsBytes bounds the file a reader accepts.
	hookErrorsBytes = 64 << 10
	// hookErrorLockWait is how long a failing hook waits to record. The
	// wait is off the fast path: nothing takes this lock unless a hook
	// has already failed or a person line is being marked shown.
	hookErrorLockWait = 250 * time.Millisecond
	// busyPattern is how many unshown busy errors make a pattern. One or
	// two is a blip: hooks that start together can both miss one lock.
	// Three means MEX skipped work again, which is worth a line.
	busyPattern = 3
)

// Error kinds. Busy is contention or a missed deadline. It is announced
// only when it is a pattern. The kind list does not grow: a reader that
// does not know a kind ignores the whole file.
const (
	errPanic    = "panic"
	errParse    = "parse"
	errDelivery = "delivery"
	errBusy     = "busy"
)

// Stable codes. Kind stays the coarse class; code is what `mex doctor` names.
const (
	codePanic     = "panic"
	codeParse     = "parse"
	codeDelivery  = "delivery"
	codeLocked    = "locked"
	codeDeadline  = "deadline"
	codeKilled    = "killed"
	codeSpeedBump = "speed-bump"
	codeStopCheck = "stop-check"
	codeLever     = "lever"
	codeNotice    = "notice"
)

// hookErrorCode is one row of the table doctor shows.
type hookErrorCode struct {
	Code, Kind, Meaning, Action string
}

// hookErrorCodeTable is the meaning of each code and what the person can do.
// Doctor shows the same words. The order is the order doctor lists them.
var hookErrorCodeTable = []hookErrorCode{
	{codePanic, errPanic, "MEX recovered from a crash in a hook", "If it repeats, run mex install and report the details"},
	{codeParse, errParse, "A hook payload could not be read", "If it repeats, run mex install"},
	{codeDelivery, errDelivery, "MEX could not finish a hook's work", "If it repeats, report the details"},
	{codeSpeedBump, errDelivery, "The speed bump could not check an edit", "Your agent kept working. If it repeats, report the details"},
	{codeStopCheck, errDelivery, "The stop checks could not run", "Your agent kept working. If it repeats, report the details"},
	{codeLever, errDelivery, "A presentation lever could not run", "Your agent kept working. If it repeats, report the details"},
	{codeNotice, errDelivery, "A notice could not be prepared", "Your agent kept working. If it repeats, report the details"},
	{codeLocked, errBusy, "The local record was locked, so MEX skipped the hook", "Your agent kept working. It usually clears on its own"},
	{codeDeadline, errBusy, "A hook ran out of time, so MEX skipped it", "If this keeps happening, run mex doctor"},
	{codeKilled, errBusy, "The host stopped a hook before MEX could finish", "If this keeps happening, run mex doctor"},
}

func hookErrorMeaning(code string) (hookErrorCode, bool) {
	for _, row := range hookErrorCodeTable {
		if row.Code == code {
			return row, true
		}
	}
	return hookErrorCode{}, false
}

type hookError struct {
	At       string            `json:"at"`
	Agent    string            `json:"agent"`
	Event    string            `json:"event"`
	Kind     string            `json:"kind"`
	Code     string            `json:"code,omitempty"`
	Detail   string            `json:"detail"`
	Activity *activityLocation `json:"activity,omitempty"`
}

// hookErrors is the file's shape (local record contract, hook-errors.json).
// Version stays 1. Extra fields are optional so an older file still reads.
type hookErrors struct {
	Version int            `json:"version"`
	Counts  map[string]int `json:"counts"`
	Codes   map[string]int `json:"codes,omitempty"`
	// CodeSince is the first time each code was recorded.
	CodeSince map[string]string `json:"code_since,omitempty"`
	// LastThree keeps the escalation threshold even when errors of other
	// kinds displace those three entries from Recent.
	LastThree map[string]map[string][]string `json:"last_three,omitempty"`
	First     string                         `json:"first"`
	// ShownAt is when the error line last named the non-busy errors.
	ShownAt string `json:"shown_at,omitempty"`
	// Shown is the kind counts already named by that line. The line's
	// count is Counts minus Shown, so a burst past the kept details is
	// still named in full.
	Shown map[string]int `json:"shown,omitempty"`
	// ErrorSince is the first unshown non-busy error.
	ErrorSince string `json:"error_since,omitempty"`
	// BusyShown is the busy code counts already named by the busy line.
	BusyShown map[string]int `json:"busy_shown,omitempty"`
	BusySince string         `json:"busy_since,omitempty"`
	Recent    []hookError    `json:"recent"`
}

// errorMark is what a person line carries until it is actually shown.
type errorMark struct {
	At     string         `json:"at,omitempty"`
	Counts map[string]int `json:"counts,omitempty"`
	Codes  map[string]int `json:"codes,omitempty"`
	Busy   bool           `json:"busy,omitempty"`
}

// featureFault is nil except in tests. It forces a failure inside a feature
// the hook runs itself (levers, notices) so the test can see it recorded.
var featureFault func(string) error

func faultFeature(recordDirectory, agent, event, feature string, now time.Time, activity ...*activityLocation) bool {
	if featureFault == nil {
		return false
	}
	err := featureFault(feature)
	if err == nil {
		return false
	}
	noteFeatureError(recordDirectory, agent, event, feature, err, now, activity...)
	return true
}

// hookErrorLoaded runs inside the write lock, after the file is read and
// before it is written. Tests use it to prove two writers cannot both be
// there. Production leaves it nil.
var hookErrorLoaded func()

func hookErrorsPath(recordDirectory string) string {
	return filepath.Join(recordDirectory, hookErrorsFile)
}

func loadHookErrors(file string) hookErrors {
	var e hookErrors
	if info, err := os.Stat(file); err == nil && info.Mode().IsRegular() && info.Size() <= hookErrorsBytes {
		if data, err := os.ReadFile(file); err == nil {
			_ = json.Unmarshal(data, &e)
		}
	}
	if e.Version != hookErrorsVersion || e.Counts == nil {
		e = hookErrors{Version: hookErrorsVersion, Counts: map[string]int{}}
	}
	return e
}

func (e hookErrors) save(file string) error {
	data, err := json.Marshal(e)
	if err != nil {
		return err
	}
	tmp := fmt.Sprintf("%s.%d.tmp", file, os.Getpid())
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return err
	}
	if err := os.Rename(tmp, file); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return nil
}

func updateHookErrors(recordDirectory string, fn func(*hookErrors)) {
	defer func() { _ = recover() }()
	if recordDirectory == "" {
		return
	}
	if info, err := os.Stat(recordDirectory); err != nil || !info.IsDir() {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), hookErrorLockWait)
	defer cancel()
	lock, err := filelock.Lock(ctx, hookErrorsPath(recordDirectory))
	if err != nil || lock == nil {
		return
	}
	defer filelock.Unlock(lock)
	file := hookErrorsPath(recordDirectory)
	e := loadHookErrors(file)
	if hookErrorLoaded != nil {
		hookErrorLoaded()
	}
	fn(&e)
	_ = e.save(file)
}

// errorKind sorts a delivery error: contention is busy, the rest delivery.
func errorKind(err error) string {
	if errors.Is(err, context.DeadlineExceeded) || errors.Is(err, context.Canceled) {
		return errBusy
	}
	text := strings.ToLower(err.Error())
	if strings.Contains(text, "database is locked") || strings.Contains(text, "sqlite_busy") || strings.Contains(text, "database table is locked") {
		return errBusy
	}
	return errDelivery
}

func codeFor(kind, detail string) string {
	switch kind {
	case errPanic:
		return codePanic
	case errParse:
		return codeParse
	case errBusy:
		if deadlineText(detail) {
			return codeDeadline
		}
		return codeLocked
	default:
		return codeDelivery
	}
}

func deadlineText(detail string) bool {
	text := strings.ToLower(detail)
	return strings.Contains(text, "deadline") || strings.Contains(text, "context canceled") || strings.Contains(text, "context cancelled")
}

func knownCode(code string) bool {
	_, ok := hookErrorMeaning(code)
	return ok
}

// noteHookError records one error. It never creates MEX's storage: with no
// record folder there is nothing to write to. It never fails the hook.
func noteHookError(recordDirectory, agent, event, kind, detail string, now time.Time, activity ...*activityLocation) {
	noteHookErrorCode(recordDirectory, agent, event, kind, codeFor(kind, detail), detail, now, activity...)
}

func noteHookErrorCode(recordDirectory, agent, event, kind, code, detail string, now time.Time, activity ...*activityLocation) {
	// At SessionEnd the person is quitting, often while the machine is busy,
	// and the host allows a second or less. A busy end costs only the
	// session's last bookkeeping, as a session the host never ends does, so
	// it is not an error the person is later told about.
	if kind == errBusy && event == "SessionEnd" {
		return
	}
	if !knownCode(code) {
		code = codeFor(kind, detail)
	}
	at := now.UTC().Format(time.RFC3339Nano)
	updateHookErrors(recordDirectory, func(e *hookErrors) {
		if e.First == "" {
			e.First = at
		}
		e.Counts[kind]++
		if e.Codes == nil {
			e.Codes = map[string]int{}
		}
		e.Codes[code]++
		if e.CodeSince == nil {
			e.CodeSince = map[string]string{}
		}
		if e.CodeSince[code] == "" {
			e.CodeSince[code] = at
		}
		if kind == errBusy {
			if e.BusySince == "" {
				e.BusySince = at
			}
		} else if e.ErrorSince == "" {
			e.ErrorSince = at
		}
		e.rememberEscalation(agent, code, at)
		recent := hookError{
			At: at, Agent: clipText(agent, 32), Event: clipText(event, 64),
			Kind: kind, Code: code, Detail: clipText(capture.Redact(detail), hookErrorDetail),
		}
		if len(activity) != 0 {
			recent.Activity = activity[0]
		}
		e.Recent = append(e.Recent, recent)
		if over := len(e.Recent) - hookErrorsKept; over > 0 {
			e.Recent = e.Recent[over:]
		}
	})
}

func (e *hookErrors) rememberEscalation(agent, code, at string) {
	if (agent != "claude-code" && agent != "codex") || code == codeLocked {
		return
	}
	if e.LastThree == nil {
		e.LastThree = map[string]map[string][]string{}
	}
	codes := e.LastThree[agent]
	if codes == nil {
		codes = map[string][]string{}
		e.LastThree[agent] = codes
	}
	times, tracked := codes[code]
	if !tracked {
		for _, recent := range e.Recent {
			if recent.Agent != agent {
				continue
			}
			previous := recent.Code
			if previous == "" {
				previous = codeFor(recent.Kind, recent.Detail)
			}
			if previous == code {
				times = append(times, recent.At)
			}
		}
	}
	times = append(times, at)
	sort.Slice(times, func(i, j int) bool {
		a, _ := time.Parse(time.RFC3339Nano, times[i])
		b, _ := time.Parse(time.RFC3339Nano, times[j])
		return a.Before(b)
	})
	if len(times) > 3 {
		times = times[len(times)-3:]
	}
	codes[code] = times
}

// noteFeatureError records a failure inside a feature that still lets the
// agent continue. A locked database or a missed deadline stays a busy code;
// anything else is named for the feature.
func noteFeatureError(recordDirectory, agent, event, feature string, err error, now time.Time, activity ...*activityLocation) {
	if err == nil || errors.Is(err, os.ErrNotExist) || errors.Is(err, os.ErrInvalid) {
		return
	}
	kind := errorKind(err)
	code := codeFor(kind, err.Error())
	if kind != errBusy && knownCode(feature) {
		code = feature
	}
	detail := err.Error()
	if feature != "" {
		detail = feature + ": " + detail
	}
	noteHookErrorCode(recordDirectory, agent, event, kind, code, detail, now, activity...)
}

func clipText(s string, max int) string {
	s = strings.Join(strings.Fields(s), " ")
	if len(s) <= max {
		return s
	}
	cut := max
	for cut > 0 && !utf8.RuneStart(s[cut]) {
		cut--
	}
	return s[:cut]
}

func (e hookErrors) unshownErrors() (n int, since time.Time) {
	if e.Shown == nil && e.ShownAt != "" {
		shown, _ := time.Parse(time.RFC3339Nano, e.ShownAt)
		for _, r := range e.Recent {
			at, err := time.Parse(time.RFC3339Nano, r.At)
			if err != nil || r.Kind == errBusy || !at.After(shown) {
				continue
			}
			n++
			if since.IsZero() || at.Before(since) {
				since = at
			}
		}
		return n, since
	}
	for kind, total := range e.Counts {
		if kind == errBusy {
			continue
		}
		shownN := 0
		if e.Shown != nil {
			shownN = e.Shown[kind]
		}
		if total > shownN {
			n += total - shownN
		}
	}
	since, _ = time.Parse(time.RFC3339Nano, e.ErrorSince)
	return n, since
}

func (e hookErrors) unshownBusy() (total int, byCode map[string]int, since time.Time) {
	byCode = map[string]int{}
	if len(e.Codes) == 0 {
		if e.BusyShown != nil {
			return 0, byCode, time.Time{}
		}
		n := e.Counts[errBusy]
		if n == 0 {
			return 0, byCode, time.Time{}
		}
		byCode[codeLocked] = n
		since, _ = time.Parse(time.RFC3339Nano, e.First)
		return n, byCode, since
	}
	for _, code := range []string{codeLocked, codeDeadline, codeKilled} {
		shownN := 0
		if e.BusyShown != nil {
			shownN = e.BusyShown[code]
		}
		if e.Codes[code] > shownN {
			byCode[code] = e.Codes[code] - shownN
			total += byCode[code]
		}
	}
	since, _ = time.Parse(time.RFC3339Nano, e.BusySince)
	return total, byCode, since
}

func whenWord(at, now time.Time) string {
	if at.IsZero() {
		return "recently"
	}
	when := "since " + at.Local().Format("2 Jan")
	if y, m, d := at.Local().Date(); y == now.Local().Year() && m == now.Local().Month() && d == now.Local().Day() {
		return "today"
	}
	yest := now.Local().AddDate(0, 0, -1)
	if y, m, d := at.Local().Date(); y == yest.Year() && m == yest.Month() && d == yest.Day() {
		return "yesterday"
	}
	return when
}

func encodeMark(mark errorMark) string {
	data, err := json.Marshal(mark)
	if err != nil {
		return ""
	}
	return string(data)
}

func kindSnapshot(e hookErrors) map[string]int {
	out := map[string]int{}
	for kind, n := range e.Counts {
		if kind != errBusy {
			out[kind] = n
		}
	}
	return out
}

func busySnapshot(e hookErrors) map[string]int {
	out := map[string]int{}
	for _, code := range []string{codeLocked, codeDeadline, codeKilled} {
		if e.Codes[code] > 0 {
			out[code] = e.Codes[code]
		}
	}
	if len(out) == 0 && e.Counts[errBusy] > 0 {
		out[codeLocked] = e.Counts[errBusy]
	}
	return out
}

// errorsNotice is the line for non-busy errors since that line last showed.
func errorsNotice(recordDirectory string, now time.Time) (line, mark string) {
	if recordDirectory == "" {
		return "", ""
	}
	e := loadHookErrors(hookErrorsPath(recordDirectory))
	count, first := e.unshownErrors()
	if count == 0 {
		return "", ""
	}
	noun := "hook errors"
	if count == 1 {
		noun = "hook error"
	}
	line = fmt.Sprintf("MEX · %d %s %s, your agent kept working · %s", count, noun, whenWord(first, now), localrecord.NextStep("mex doctor"))
	return line, encodeMark(errorMark{At: now.UTC().Format(time.RFC3339Nano), Counts: kindSnapshot(e)})
}

// busyNotice is the line for a run of busy errors. A blip stays quiet.
func busyNotice(recordDirectory string, now time.Time) (line, mark string) {
	if recordDirectory == "" {
		return "", ""
	}
	e := loadHookErrors(hookErrorsPath(recordDirectory))
	total, byCode, first := e.unshownBusy()
	if total < busyPattern {
		return "", ""
	}
	when, doctor := whenWord(first, now), localrecord.NextStep("mex doctor")
	switch {
	case byCode[codeDeadline] == total:
		line = fmt.Sprintf("MEX · %d hook calls ran out of time %s; your agent kept working · %s", total, when, doctor)
	case byCode[codeLocked] == total:
		line = fmt.Sprintf("MEX · %d hook calls found the record locked %s; your agent kept working · %s", total, when, doctor)
	case byCode[codeKilled] == total:
		line = fmt.Sprintf("MEX · %d hook calls were stopped early %s; your agent kept working · %s", total, when, doctor)
	default:
		line = fmt.Sprintf("MEX · %d hook calls were skipped %s; your agent kept working · %s", total, when, doctor)
	}
	return line, encodeMark(errorMark{At: now.UTC().Format(time.RFC3339Nano), Codes: busySnapshot(e), Busy: true})
}

// markErrorsShown records that the line named the errors in mark.
func markErrorsShown(recordDirectory, mark string) {
	if recordDirectory == "" || mark == "" {
		return
	}
	if _, err := os.Stat(hookErrorsPath(recordDirectory)); err != nil {
		return
	}
	var parsed errorMark
	if json.Unmarshal([]byte(mark), &parsed) != nil || (parsed.At == "" && len(parsed.Counts) == 0 && len(parsed.Codes) == 0) {
		parsed = errorMark{At: mark}
	}
	updateHookErrors(recordDirectory, func(e *hookErrors) {
		if parsed.Busy {
			if e.BusyShown == nil {
				e.BusyShown = map[string]int{}
			}
			if len(e.Codes) == 0 && e.Counts[errBusy] > 0 {
				if e.Codes == nil {
					e.Codes = map[string]int{}
				}
				e.Codes[codeLocked] = e.Counts[errBusy]
			}
			for code, n := range parsed.Codes {
				if n > e.BusyShown[code] {
					e.BusyShown[code] = n
				}
			}
			if left, _, _ := e.unshownBusy(); left == 0 {
				e.BusySince = ""
			} else if parsed.At != "" {
				e.BusySince = parsed.At
			}
			return
		}
		if e.Shown == nil {
			e.Shown = map[string]int{}
		}
		for kind, n := range parsed.Counts {
			if kind == errBusy {
				continue
			}
			if n > e.Shown[kind] {
				e.Shown[kind] = n
			}
		}
		if len(parsed.Counts) == 0 {
			for kind, n := range kindSnapshot(*e) {
				if n > e.Shown[kind] {
					e.Shown[kind] = n
				}
			}
		}
		if parsed.At != "" {
			shown, _ := time.Parse(time.RFC3339Nano, e.ShownAt)
			next, _ := time.Parse(time.RFC3339Nano, parsed.At)
			if next.After(shown) {
				e.ShownAt = parsed.At
			}
		}
		if left, _ := e.unshownErrors(); left == 0 {
			e.ErrorSince = ""
		} else if parsed.At != "" {
			e.ErrorSince = parsed.At
		}
	})
}

// notePanic records a recovered panic. It resolves the record folder itself,
// since the panic may have come before anything else did, and never panics.
func notePanic(getenv Env, agent, event string, r any, activity ...*activityLocation) {
	defer func() { _ = recover() }()
	noteHookError(homeFrom(getenv).recordDirectory(), agent, event, errPanic, fmt.Sprint(r), time.Now(), activity...)
}
