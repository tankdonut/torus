//go:build unix

package pirpc

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/tankdonut/torus/adapters/kagent/internal/pirpc/fakechild"
)

// TestMain turns the test binary into the fake child when PIRPC_FAKE_CHILD is
// set, so the tests spawn os.Executable() and never an engine.
func TestMain(m *testing.M) {
	if os.Getenv("PIRPC_FAKE_CHILD") != "" {
		fakechild.Main(os.Args[1:])
		os.Exit(0)
	}
	os.Exit(m.Run())
}

const testDeadline = 5 * time.Second

func testCtx(t *testing.T) context.Context {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), testDeadline)
	t.Cleanup(cancel)
	return ctx
}

// startFake runs script in a fake child and closes the client when the test ends.
func startFake(t *testing.T, script map[string]any, tweak func(*Options)) *Client {
	t.Helper()
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	encoded, err := json.Marshal(script)
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(t.TempDir(), "script.json")
	if err := os.WriteFile(path, encoded, 0o600); err != nil {
		t.Fatal(err)
	}
	opts := Options{
		Command:        []string{exe, path},
		Env:            append(os.Environ(), "PIRPC_FAKE_CHILD=1"),
		CommandTimeout: 2 * time.Second,
		CloseGrace:     2 * time.Second,
	}
	if tweak != nil {
		tweak(&opts)
	}
	client, err := Start(context.Background(), opts)
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	t.Cleanup(func() { _ = client.Close() })
	return client
}

type record struct {
	Type    string          `json:"type"`
	ID      string          `json:"id"`
	Command string          `json:"command"`
	Line    json.RawMessage `json:"line"`
	Error   string          `json:"error"`
	Pid     int             `json:"pid"`
	Answer  json.RawMessage `json:"answer"`
	Raw     json.RawMessage `json:"-"`
}

func decode(t *testing.T, raw json.RawMessage, into any) {
	t.Helper()
	if err := json.Unmarshal(raw, into); err != nil {
		t.Fatalf("decode %s: %v", raw, err)
	}
}

func nextEvent(t *testing.T, client *Client) record {
	t.Helper()
	select {
	case raw, ok := <-client.Events():
		if !ok {
			t.Fatal("Events closed while a record was still expected")
		}
		var rec record
		decode(t, raw, &rec)
		rec.Raw = raw
		return rec
	case <-time.After(testDeadline):
		t.Fatal("timed out waiting for an event")
	}
	return record{}
}

// waitEvent skips ahead to the next record of the given type.
func waitEvent(t *testing.T, client *Client, typ string) record {
	t.Helper()
	for {
		rec := nextEvent(t, client)
		if rec.Type == typ {
			return rec
		}
	}
}

func waitDialog(t *testing.T, client *Client) UIRequest {
	t.Helper()
	select {
	case req, ok := <-client.Dialogs():
		if !ok {
			t.Fatal("Dialogs closed while a request was still expected")
		}
		return req
	case <-time.After(testDeadline):
		t.Fatal("timed out waiting for a dialog")
	}
	return UIRequest{}
}

func stateSessionID(t *testing.T, resp Response) string {
	t.Helper()
	var state struct {
		SessionID string `json:"sessionId"`
	}
	decode(t, resp.Data, &state)
	return state.SessionID
}

func TestGetStateRoundTrip(t *testing.T) {
	client := startFake(t, map[string]any{
		"steps": []any{map[string]any{"emit": "testdata/boot.jsonl"}},
		"answers": map[string]any{
			"get_state": map[string]any{"data": map[string]any{"sessionId": "sess-42", "sessionFile": "/tmp/sess-42.jsonl"}},
		},
	}, nil)

	resp, err := client.GetState(testCtx(t))
	if err != nil {
		t.Fatalf("GetState: %v", err)
	}
	if !resp.Success || resp.Error != "" {
		t.Fatalf("GetState answered %q, %q; want success", resp.Error, resp.Data)
	}
	if got := stateSessionID(t, resp); got != "sess-42" {
		t.Fatalf("sessionId = %q; want sess-42 (data %s)", got, resp.Data)
	}
}

func TestResponsesCorrelateOutOfOrder(t *testing.T) {
	client := startFake(t, map[string]any{
		"echoCommands": true,
		"answers": map[string]any{
			"abort":     map[string]any{"delayMs": 200},
			"get_state": map[string]any{"data": map[string]any{"sessionId": "s-1"}},
		},
	}, nil)
	ctx := testCtx(t)

	type outcome struct {
		resp Response
		err  error
		at   time.Time
	}
	abortResult := make(chan outcome, 1)
	go func() {
		resp, err := client.Abort(ctx)
		abortResult <- outcome{resp: resp, err: err, at: time.Now()}
	}()

	// The fake announces each command it reads, so get_state is known to be second on the wire.
	if got := string(nextEvent(t, client).Line); got != `{"id":"1","type":"abort"}` {
		t.Fatalf("first command on the wire = %s; want the abort command in the documented envelope", got)
	}
	state, err := client.GetState(ctx)
	stateAt := time.Now()
	if err != nil {
		t.Fatalf("GetState: %v", err)
	}
	if got := string(nextEvent(t, client).Line); got != `{"id":"2","type":"get_state"}` {
		t.Fatalf("second command on the wire = %s", got)
	}

	abort := <-abortResult
	if abort.err != nil {
		t.Fatalf("Abort: %v", abort.err)
	}
	if !abort.at.After(stateAt) {
		t.Fatal("abort answered before get_state although the fake held it back")
	}
	if got := stateSessionID(t, state); got != "s-1" {
		t.Fatalf("GetState delivered abort's answer or lost its data: data %s", state.Data)
	}
	if abort.resp.Data != nil {
		t.Fatalf("Abort delivered get_state's answer: data %s", abort.resp.Data)
	}
	if !state.Success || !abort.resp.Success {
		t.Fatal("both answers should be successes")
	}
}

func TestCRLFLinesAreFramed(t *testing.T) {
	client := startFake(t, map[string]any{
		"crlf": true,
		"steps": []any{
			map[string]any{"line": `{"type":"agent_settled","aborted":false}`},
			map[string]any{"line": `{"type":"agent_settled","aborted":true}`},
		},
		"answers": map[string]any{"get_state": map[string]any{"data": map[string]any{"sessionId": "crlf"}}},
	}, nil)

	if _, err := client.GetState(testCtx(t)); err != nil {
		t.Fatalf("GetState: %v", err)
	}
	for _, want := range []bool{false, true} {
		select {
		case got := <-client.Settled():
			if got.Aborted != want {
				t.Fatalf("Settled.Aborted = %v; want %v", got.Aborted, want)
			}
		case <-time.After(testDeadline):
			t.Fatalf("timed out waiting for settled(aborted=%v)", want)
		}
	}
}

func TestUnknownRecordsAreIgnored(t *testing.T) {
	client := startFake(t, map[string]any{
		"steps": []any{
			map[string]any{"line": `{"type":"record_from_the_future","payload":{"n":[1,2,3]}}`},
			map[string]any{"line": `this is not json`},
			map[string]any{"line": `{"type":"extension_ui_request","id":"n-1","method":"notify","message":"blocked","notifyType":"warning"}`},
		},
		"answers": map[string]any{"get_state": map[string]any{"data": map[string]any{"sessionId": "ok"}}},
	}, nil)

	if _, err := client.GetState(testCtx(t)); err != nil {
		t.Fatalf("GetState after unknown records: %v", err)
	}
	first := nextEvent(t, client)
	if first.Type != "record_from_the_future" {
		t.Fatalf("first event type = %q; want the unknown record passed through", first.Type)
	}
	second := nextEvent(t, client)
	if second.Type != "extension_ui_request" || !strings.Contains(string(second.Raw), `"method":"notify"`) {
		t.Fatalf("second event = %s; want the notify record passed through", second.Raw)
	}
	select {
	case req := <-client.Dialogs():
		t.Fatalf("notify is fire-and-forget yet reached Dialogs: %+v", req)
	default:
	}
}

func TestCommandTimesOutAndLateAnswerBecomesAnEvent(t *testing.T) {
	client := startFake(t, map[string]any{
		"answers": map[string]any{"get_state": map[string]any{"delayMs": 1500, "data": map[string]any{"sessionId": "late"}}},
	}, func(opts *Options) { opts.CommandTimeout = 150 * time.Millisecond })

	_, err := client.GetState(testCtx(t))
	if err == nil {
		t.Fatal("GetState answered although the response was held past the timeout")
	}
	if !strings.Contains(err.Error(), "get_state") || !strings.Contains(err.Error(), "150ms") {
		t.Fatalf("timeout error = %v; want it to name the command and the timeout", err)
	}
	late := waitEvent(t, client, "response")
	if late.Command != "get_state" || !strings.Contains(string(late.Raw), `"sessionId":"late"`) {
		t.Fatalf("late response = %s; want it routed to Events", late.Raw)
	}
}

func TestDialogSurfacesWithIDAndAnswerRoundTrips(t *testing.T) {
	client := startFake(t, map[string]any{
		"steps": []any{
			map[string]any{"dialog": map[string]any{"method": "select", "title": "Allow dangerous command?", "options": []string{"Allow", "Block"}, "timeout": 10000}},
			map[string]any{"dialog": map[string]any{"method": "confirm", "title": "Clear session?", "message": "All messages will be lost."}},
			map[string]any{"dialog": map[string]any{"method": "input", "title": "Enter a value", "placeholder": "type something..."}},
		},
		"answers": map[string]any{"get_state": map[string]any{"data": map[string]any{"sessionId": "dialogs"}}},
	}, nil)
	ctx := testCtx(t)

	selectReq := waitDialog(t, client)
	if selectReq.ID != "dlg-1" || selectReq.Method != "select" {
		t.Fatalf("dialog = %+v; want id dlg-1, method select", selectReq)
	}
	var params struct {
		Type    string   `json:"type"`
		ID      string   `json:"id"`
		Method  string   `json:"method"`
		Title   string   `json:"title"`
		Options []string `json:"options"`
	}
	decode(t, selectReq.Params, &params)
	if params.Type != "extension_ui_request" || params.ID != "dlg-1" || params.Title != "Allow dangerous command?" || len(params.Options) != 2 {
		t.Fatalf("dialog params = %s; want the whole request record", selectReq.Params)
	}
	if err := client.ExtensionUIResponse(ctx, "dlg-1", "Allow"); err != nil {
		t.Fatalf("ExtensionUIResponse: %v", err)
	}
	answer := waitEvent(t, client, "fake_dialog_answer")
	var chosen struct {
		Value string `json:"value"`
		Type  string `json:"type"`
		ID    string `json:"id"`
	}
	if err := json.Unmarshal(answer.Answer, &chosen); err != nil {
		t.Fatalf("answer %s: %v", answer.Answer, err)
	}
	if answer.ID != "dlg-1" || chosen.Value != "Allow" || chosen.Type != "extension_ui_response" || chosen.ID != "dlg-1" {
		t.Fatalf("answer = %s; want the value response addressed to dlg-1", answer.Answer)
	}

	confirmReq := waitDialog(t, client)
	if err := client.ExtensionUIResponse(ctx, confirmReq.ID, map[string]any{"confirmed": true}); err != nil {
		t.Fatalf("ExtensionUIResponse(confirm): %v", err)
	}
	answer = waitEvent(t, client, "fake_dialog_answer")
	if answer.ID != "dlg-2" || string(bytes.TrimSpace(answer.Answer)) != `{"confirmed":true,"type":"extension_ui_response","id":"dlg-2"}` {
		t.Fatalf("confirm answer = %s; want confirmed:true and no value field", answer.Answer)
	}

	inputReq := waitDialog(t, client)
	if err := client.ExtensionUIResponse(ctx, inputReq.ID, nil); err != nil {
		t.Fatalf("ExtensionUIResponse(cancel): %v", err)
	}
	answer = waitEvent(t, client, "fake_dialog_answer")
	if answer.ID != "dlg-3" || string(bytes.TrimSpace(answer.Answer)) != `{"cancelled":true,"type":"extension_ui_response","id":"dlg-3"}` {
		t.Fatalf("cancel answer = %s; want cancelled:true", answer.Answer)
	}
	// The dialogs are answered, so the fake serves commands again.
	if _, err := client.GetState(ctx); err != nil {
		t.Fatalf("GetState after the dialogs: %v", err)
	}
}

type syncBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *syncBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *syncBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

func TestFireAndForgetRecordNeverReachesDialogs(t *testing.T) {
	logs := &syncBuffer{}
	client := startFake(t, map[string]any{
		"steps": []any{
			map[string]any{"emit": "testdata/boot.jsonl"},
			map[string]any{"line": `{"type":"extension_ui_request","id":"w-1","method":"setWidget","widgetKey":"pi-lsp","widgetLines":["--- diagnostics ---"],"widgetPlacement":"belowEditor"}`},
		},
		"answers": map[string]any{"get_state": map[string]any{"data": map[string]any{"sessionId": "boot"}}},
	}, func(opts *Options) {
		opts.Logger = slog.New(slog.NewTextHandler(logs, &slog.HandlerOptions{Level: slog.LevelDebug}))
	})

	if _, err := client.GetState(testCtx(t)); err != nil {
		t.Fatalf("GetState after the boot records: %v", err)
	}
	if err := client.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}
	for {
		req, ok := <-client.Dialogs()
		if !ok {
			break
		}
		t.Fatalf("fire-and-forget record reached Dialogs: %+v", req)
	}
	setStatus := waitEvent(t, client, "extension_ui_request")
	if !strings.Contains(string(setStatus.Raw), `"method":"setStatus"`) || !strings.Contains(string(setStatus.Raw), "28a031af-e0d2-4e70-80a5-79bacc32a4a6") {
		t.Fatalf("boot record on Events = %s; want the captured setStatus record", setStatus.Raw)
	}
	if logged := logs.String(); !strings.Contains(logged, "setStatus") || !strings.Contains(logged, "setWidget") {
		t.Fatalf("fire-and-forget records were not logged at debug:\n%s", logged)
	}
}

func TestDoneReportsExitCodeAndStderrTail(t *testing.T) {
	client := startFake(t, map[string]any{
		"steps": []any{
			map[string]any{"writeStderr": "A", "repeat": 70000},
			map[string]any{"writeStderr": "END"},
			map[string]any{"exit": 7},
		},
	}, nil)

	var exit *ExitError
	select {
	case exit = <-client.Done():
	case <-time.After(testDeadline):
		t.Fatal("timed out waiting for Done")
	}
	if exit == nil || exit.Code != 7 {
		t.Fatalf("Done reported %+v; want exit code 7", exit)
	}
	want := strings.Repeat("A", stderrCap-3) + "END"
	if exit.Stderr != want {
		t.Fatalf("stderr tail is %d bytes, head %q, tail %q; want exactly the last %d bytes ending in END",
			len(exit.Stderr), exit.Stderr[:min(len(exit.Stderr), 12)], exit.Stderr[max(len(exit.Stderr)-12, 0):], stderrCap)
	}
	if !strings.Contains(exit.Error(), "code 7") || !strings.Contains(exit.Error(), "END") {
		t.Fatalf("ExitError message = %q; want the code and the stderr tail", exit.Error())
	}
	if _, ok := <-client.Events(); ok {
		t.Fatal("Events should close once stdout reached EOF")
	}

	_, err := client.GetState(testCtx(t))
	var exitErr *ExitError
	if !errors.As(err, &exitErr) || exitErr.Code != 7 {
		t.Fatalf("GetState after the exit = %v; want an error wrapping the ExitError", err)
	}
}

func TestStderrOptionReceivesTheChildStderr(t *testing.T) {
	sink := &syncBuffer{}
	client := startFake(t, map[string]any{
		"steps": []any{
			map[string]any{"writeStderr": "boot warning\n"},
			map[string]any{"writeStderr": "fatal: engine exploded\n"},
			map[string]any{"exit": 9},
		},
	}, func(opts *Options) { opts.Stderr = sink })

	var exit *ExitError
	select {
	case exit = <-client.Done():
	case <-time.After(testDeadline):
		t.Fatal("timed out waiting for Done")
	}
	if exit == nil || exit.Code != 9 {
		t.Fatalf("Done reported %+v; want exit code 9", exit)
	}
	const want = "boot warning\nfatal: engine exploded\n"
	if got := sink.String(); got != want {
		t.Fatalf("Options.Stderr received %q; want the child's stderr %q", got, want)
	}
	if exit.Stderr != want {
		t.Fatalf("ExitError.Stderr = %q; want the same tail %q", exit.Stderr, want)
	}
}

func TestPromptFailsWhenChildExitsBeforeAnswering(t *testing.T) {
	client := startFake(t, map[string]any{
		"echoCommands": true,
		"answers": map[string]any{
			"prompt": map[string]any{"exit": 3, "stderr": "engine exploded: no model selected"},
		},
	}, nil)

	type result struct {
		resp Response
		err  error
	}
	prompted := make(chan result, 1)
	go func() {
		resp, err := client.Prompt(testCtx(t), "list the files")
		prompted <- result{resp: resp, err: err}
	}()
	sent := waitEvent(t, client, "fake_command")
	if string(sent.Line) != `{"id":"1","type":"prompt","message":"list the files"}` {
		t.Fatalf("prompt on the wire = %s; want the documented envelope", sent.Line)
	}
	got := <-prompted
	if got.err == nil {
		t.Fatalf("Prompt answered %+v although the child exited first", got.resp)
	}
	var exitErr *ExitError
	if !errors.As(got.err, &exitErr) {
		t.Fatalf("Prompt error = %v; want it to wrap the child's ExitError", got.err)
	}
	if exitErr.Code != 3 || !strings.Contains(exitErr.Stderr, "engine exploded") {
		t.Fatalf("Prompt error = %v; want exit code 3 and the stderr tail", got.err)
	}
}

func TestCloseEscalatesToSIGKILLWhenSIGTERMIsIgnored(t *testing.T) {
	const grace = 250 * time.Millisecond
	client := startFake(t, map[string]any{
		"ignoreSigterm":  true,
		"ignoreStdinEOF": true,
		"steps":          []any{map[string]any{"announcePid": true}},
	}, func(opts *Options) { opts.CloseGrace = grace })
	pid := nextEvent(t, client).Pid
	if pid == 0 {
		t.Fatal("the fake did not announce its pid")
	}

	started := time.Now()
	if err := client.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}
	elapsed := time.Since(started)
	if min, max := 2*grace, 3*grace+2*time.Second; elapsed < min || elapsed > max {
		t.Fatalf("Close took %v; want the stdin grace and the SIGTERM grace to elapse, then SIGKILL (between %v and %v)", elapsed, min, max)
	}
	var exit *ExitError
	select {
	case exit = <-client.Done():
	case <-time.After(testDeadline):
		t.Fatal("Done did not fire after Close")
	}
	if exit == nil || exit.Code != -1 || !strings.Contains(exit.Error(), "killed") {
		t.Fatalf("Done reported %v; want a kill with no exit status", exit)
	}
	if err := syscall.Kill(pid, 0); !errors.Is(err, syscall.ESRCH) {
		t.Fatalf("process %d is still visible after SIGKILL: %v", pid, err)
	}
	if err := client.Close(); err != nil {
		t.Fatalf("second Close: %v", err)
	}
	if _, ok := <-client.Done(); ok {
		t.Fatal("Done should be closed after its one value")
	}
}

func TestLineSplitterTrimsOverlongLine(t *testing.T) {
	var trimmed int
	overlong := "HEAD" + strings.Repeat("x", 3*lineCap) + "TAIL"
	input := overlong + "\n" + "{\"type\":\"after\"}\r\nlast"
	scanner := newLineScanner(strings.NewReader(input), func(dropped int) { trimmed += dropped })
	var lines []string
	for scanner.Scan() {
		lines = append(lines, scanner.Text())
	}
	if err := scanner.Err(); err != nil {
		t.Fatalf("scanner stopped: %v", err)
	}
	if len(lines) != 3 {
		t.Fatalf("got %d lines; want 3", len(lines))
	}
	front := lines[0]
	if len(front) < lineTail || len(front) >= lineCap {
		t.Fatalf("over-long line survived as %d bytes; want between %d and %d", len(front), lineTail, lineCap)
	}
	if !strings.HasSuffix(front, "TAIL") || strings.Contains(front, "HEAD") {
		t.Fatal("over-long line kept its front; want the tail")
	}
	if trimmed != len(overlong)-len(front) {
		t.Fatalf("trimmed %d bytes; want %d", trimmed, len(overlong)-len(front))
	}
	if lines[1] != `{"type":"after"}` {
		t.Fatalf("record after the over-long line = %q; want it intact with the CR dropped", lines[1])
	}
	if lines[2] != "last" {
		t.Fatalf("unterminated final line = %q", lines[2])
	}
}

func TestIDKeyMatchesQuotedAndBareIDs(t *testing.T) {
	for _, raw := range []string{`"1"`, `1`} {
		if got := idKey(json.RawMessage(raw)); got != "1" {
			t.Fatalf("idKey(%s) = %q; want 1", raw, got)
		}
	}
	if got := idKey(json.RawMessage(`"req-7"`)); got != "req-7" {
		t.Fatalf("idKey of a string id = %q", got)
	}
	if got := idKey(nil); got != "" {
		t.Fatalf("idKey(nil) = %q; want empty", got)
	}
}

func TestStartFailsWithoutLaunching(t *testing.T) {
	if _, err := Start(testCtx(t), Options{}); err == nil {
		t.Fatal("Start with no command should fail")
	}
	canceled, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := Start(canceled, Options{Command: []string{"/nonexistent/torus"}}); !errors.Is(err, context.Canceled) {
		t.Fatalf("Start with a canceled ctx = %v; want context.Canceled", err)
	}
	if _, err := Start(testCtx(t), Options{Command: []string{filepath.Join(t.TempDir(), "no-such-torus")}}); err == nil {
		t.Fatal("Start of a missing executable should fail")
	}
}
