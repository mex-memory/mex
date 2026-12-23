// Package hookinput bounds an agent request independently of profile and storage initialization.
package hookinput

import (
	"io"
	"time"
)

const MaxPayload = 8 << 20
const ReadTimeout = 2 * time.Second

func ReadPayload(r io.Reader, timeout time.Duration) ([]byte, bool) {
	if r == nil {
		return nil, true
	}
	type result struct {
		data []byte
		ok   bool
	}
	done := make(chan result, 1)
	go func() {
		data, err := io.ReadAll(io.LimitReader(r, MaxPayload))
		if err != nil {
			done <- result{data, false}
			return
		}
		n, _ := io.Copy(io.Discard, r)
		done <- result{data, n == 0}
	}()
	select {
	case res := <-done:
		return res.data, res.ok
	case <-time.After(timeout):
		return nil, false
	}
}
