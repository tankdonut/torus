package pirpc

import (
	"bufio"
	"bytes"
	"io"
)

// lineCap is the most the line scanner ever holds for one line.
const lineCap = 1 << 20

// lineTail is how much of an over-long line survives a trim.
const lineTail = lineCap / 2

// lineSplitter returns the bufio.SplitFunc for the engine's JSONL framing. A
// record ends at LF and one CR before it is dropped, so CRLF input reads the
// same as LF. Only the LF byte ends a record: U+2028 and U+2029 are valid
// inside JSON strings and stay where they are.
//
// An over-long line is trimmed from the front. Once the bytes held for the
// current line reach lineCap with no LF among them, all but the last lineTail
// bytes are discarded and onTrim, when non-nil, reports how many went. The
// scanner's buffer is capped at lineCap (newLineScanner), so a line of any
// length costs bounded memory and cannot stop the reader; the records after
// the next LF arrive intact. The surviving fragment starts mid-record, fails
// JSON decoding, and is dropped there.
func lineSplitter(onTrim func(dropped int)) bufio.SplitFunc {
	return func(data []byte, atEOF bool) (int, []byte, error) {
		if i := bytes.IndexByte(data, '\n'); i >= 0 {
			return i + 1, dropCR(data[:i]), nil
		}
		if atEOF {
			if len(data) == 0 {
				return 0, nil, nil
			}
			return len(data), dropCR(data), nil
		}
		if len(data) >= lineCap {
			dropped := len(data) - lineTail
			if onTrim != nil {
				onTrim(dropped)
			}
			return dropped, nil, nil
		}
		return 0, nil, nil
	}
}

// newLineScanner returns a scanner over r that yields one token per line
// under lineSplitter and never allocates more than lineCap for its buffer.
func newLineScanner(r io.Reader, onTrim func(dropped int)) *bufio.Scanner {
	scanner := bufio.NewScanner(r)
	scanner.Buffer(make([]byte, 0, 64*1024), lineCap)
	scanner.Split(lineSplitter(onTrim))
	return scanner
}

func dropCR(data []byte) []byte {
	if len(data) > 0 && data[len(data)-1] == '\r' {
		return data[:len(data)-1]
	}
	return data
}
