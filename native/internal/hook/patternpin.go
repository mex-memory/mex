package hook

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"io"
	"os/exec"
	"strconv"
	"strings"
	"time"

	"github.com/mex-memory/mex/native/pattern"
)

const (
	pinnedPatternFiles = 50_000
	pinnedPatternBytes = 512 << 20
	pinnedBlobBytes    = 4 << 20
	pinnedReadBuffer   = 64 << 10
)

type pinnedTrigger struct{ match, pattern string }

// Check review contrast before reading Git. All pairs for one trigger then
// share its counts, and a failed scan invalidates the whole observation.
func checkPinnedArea(root string, blobs []string, masks []uint16, scopes int, candidates []pattern.Candidate) []pattern.Verdict {
	counters := map[pinnedTrigger]*pattern.AreaCounter{}
	byCandidate := make([]*pattern.AreaCounter, len(candidates))
	indexCounts := map[string][]int{}
	results := make([]pattern.Verdict, len(candidates))
	for i, c := range candidates {
		results[i] = pattern.SelfCheck(c, pattern.Area{})
		if results[i].Keep && c.Match == "literal" && (c.Type == "anti" || c.Type == "rejected" || c.Type == "required") && len(masks) != 0 {
			if _, ok := indexCounts[c.Pattern]; !ok {
				indexCounts[c.Pattern] = make([]int, scopes)
			}
		}
		if !results[i].Keep || (c.Type != "anti" && c.Type != "rejected") {
			continue
		}
		key := pinnedTrigger{c.Match, c.Pattern}
		counter := counters[key]
		if counter == nil {
			var err error
			counter, err = pattern.NewAreaCounter(c.Match, c.Pattern)
			if err != nil {
				results[i] = pattern.Verdict{Reason: "the pattern doesn't compile"}
				continue
			}
			counters[key] = counter
		}
		byCandidate[i] = counter
	}
	if len(counters) == 0 {
		return results
	}
	ok := scanPinnedBlobs(root, blobs, largeBlobPrefilter(counters), func(i int, body []byte) {
		if len(indexCounts) != 0 && masks[i] != 0 && bytes.IndexByte(body[:min(len(body), 8192)], 0) < 0 {
			// Index checks count raw literals, with a UTF-8 BOM removed.
			raw := bytes.TrimPrefix(body, []byte("\xef\xbb\xbf"))
			for literal, counts := range indexCounts {
				n := bytes.Count(raw, []byte(literal))
				for j := range counts {
					if masks[i]&(1<<j) != 0 {
						counts[j] += n
					}
				}
			}
		}
		if bytes.IndexByte(body, 0) < 0 {
			code := pattern.NormalizeCode(string(body))
			for _, counter := range counters {
				counter.Add(code)
			}
		}
	})
	for i, counter := range byCandidate {
		if counter != nil {
			if ok {
				results[i] = counter.Verdict()
			} else {
				results[i] = pattern.Verdict{Reason: "the full scope couldn't be read, so its frequency is unknown"}
			}
		}
		if ok && (results[i].Keep || results[i].Common) && candidates[i].Match == "literal" {
			results[i].IndexCounts = indexCounts[candidates[i].Pattern]
		}
	}
	return results
}

func scanPinnedBlobs(root string, blobs []string, needles [][]byte, visit func(int, []byte)) bool {
	if len(blobs) > pinnedPatternFiles {
		return false
	}
	for _, id := range blobs {
		if (len(id) != 40 && len(id) != 64) || strings.IndexFunc(id, func(r rune) bool {
			return !(r >= '0' && r <= '9' || r >= 'a' && r <= 'f')
		}) >= 0 {
			return false
		}
	}
	if len(blobs) == 0 {
		return true
	}
	ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
	defer cancel()
	git := exec.CommandContext(ctx, "git", "--no-replace-objects", "cat-file", "--batch")
	detach(git)
	git.Dir = root
	git.Env = append(git.Environ(), "GIT_NO_LAZY_FETCH=1", "GIT_OPTIONAL_LOCKS=0", "GIT_TERMINAL_PROMPT=0", "GIT_ALLOW_PROTOCOL=")
	git.Stdin = strings.NewReader(strings.Join(blobs, "\n") + "\n")
	pipe, err := git.StdoutPipe()
	if err != nil || git.Start() != nil {
		return false
	}
	waited := false
	defer func() {
		if !waited {
			cancel()
			_ = git.Wait()
		}
	}()
	reader := bufio.NewReaderSize(pipe, pinnedReadBuffer)
	var total int64
	var body []byte
	for i, id := range blobs {
		header, err := reader.ReadSlice('\n')
		if err != nil {
			return false
		}
		fields := strings.Fields(string(header))
		if len(fields) != 3 || fields[0] != id || fields[1] != "blob" {
			return false
		}
		size, err := strconv.ParseInt(fields[2], 10, 64)
		if err != nil || size < 0 || size > pinnedPatternBytes-total {
			return false
		}
		total += size
		if size > pinnedBlobBytes {
			text, complete := readLargeBlob(reader, size, needles)
			if !complete {
				return false
			}
			if text {
				visit(i, nil)
			}
		} else {
			if int(size) > cap(body) {
				body = make([]byte, size)
			}
			body = body[:size]
			if _, err := io.ReadFull(reader, body); err != nil {
				return false
			}
			visit(i, body)
		}
		if end, err := reader.ReadByte(); err != nil || end != '\n' {
			return false
		}
	}
	_, err = reader.ReadByte()
	if !errors.Is(err, io.EOF) {
		return false
	}
	waitErr := git.Wait()
	waited = true
	return waitErr == nil
}

// A literal match requires at least one unchanged run of bytes, even when
// the code normalizes CRLF. Structural matches have no such prefilter here.
func largeBlobPrefilter(counters map[pinnedTrigger]*pattern.AreaCounter) [][]byte {
	needles := make([][]byte, 0, len(counters))
	for trigger := range counters {
		if trigger.match != "literal" {
			return nil
		}
		longest := ""
		for _, part := range strings.FieldsFunc(trigger.pattern, func(r rune) bool { return r == '\r' || r == '\n' }) {
			if len(part) > len(longest) {
				longest = part
			}
		}
		if len(longest) == 0 || len(longest) > pinnedReadBuffer {
			return nil
		}
		needles = append(needles, []byte(longest))
	}
	return needles
}

// Use bounded memory for oversized blobs. Only a binary file or a file that
// cannot match any stop pattern can be counted without running the matcher.
func readLargeBlob(reader io.Reader, size int64, needles [][]byte) (text, complete bool) {
	overlap := 0
	for _, needle := range needles {
		overlap = max(overlap, len(needle)-1)
	}
	buf := make([]byte, pinnedReadBuffer+overlap)
	possible, carry := len(needles) == 0, 0
	for size > 0 {
		n := int(min(size, pinnedReadBuffer))
		block := buf[:carry+n]
		if _, err := io.ReadFull(reader, block[carry:]); err != nil {
			return false, false
		}
		size -= int64(n)
		if bytes.IndexByte(block[carry:], 0) >= 0 {
			_, err := io.CopyN(io.Discard, reader, size)
			return false, err == nil
		}
		if !possible {
			for _, needle := range needles {
				possible = possible || bytes.Contains(block, needle)
			}
			carry = min(overlap, len(block))
			copy(buf, block[len(block)-carry:])
		}
	}
	return true, !possible
}
