package runner

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	goruntime "runtime"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/kagent-dev/kagent/go/harness/runtime"

	"github.com/tankdonut/torus/adapters/kagent/internal/config"
	"github.com/tankdonut/torus/adapters/kagent/internal/pirpc/fakechild"
)

// TestMain turns the test binary into the fake child when PIRPC_FAKE_CHILD is
// set, so the tests spawn os.Executable() and never an engine. The runner
// probes its launcher with --version before every boot; the fake answers
// that the way torus does instead of reading a script.
func TestMain(m *testing.M) {
	if os.Getenv("PIRPC_FAKE_CHILD") != "" {
		if slices.Contains(os.Args[1:], "--version") {
			fmt.Println("fake torus 0.0.0")
			os.Exit(0)
		}
		if len(os.Args) > 1 {
			fakechild.Main(os.Args[1:2])
		}
		os.Exit(0)
	}
	os.Exit(m.Run())
}

const (
	testSessionID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
	testTimeout   = 5 * time.Second
)

// fake is a fake child script plus the options that run it.
type fake struct {
	script map[string]any
}

func newFake(t *testing.T, steps []any, answers map[string]any, extra ...map[string]any) fake {
	t.Helper()
	script := map[string]any{"steps": steps, "answers": answers}
	for _, fields := range extra {
		for key, value := range fields {
			script[key] = value
		}
	}
	return fake{script: script}
}

// accepted answers get_state and prompt the way the engine does once a
// session exists and a prompt starts a run.
func accepted() map[string]any {
	return map[string]any{
		"get_state": map[string]any{"data": map[string]any{"sessionId": testSessionID}},
		"prompt":    map[string]any{"data": map[string]any{"disposition": "started"}},
	}
}

// options runs the fake with short timeouts and a temp data directory.
func (f fake) options(t *testing.T) Options {
	t.Helper()
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	encoded, err := json.Marshal(f.script)
	if err != nil {
		t.Fatal(err)
	}
	scriptPath := filepath.Join(t.TempDir(), "script.json")
	if err := os.WriteFile(scriptPath, encoded, 0o600); err != nil {
		t.Fatal(err)
	}
	return Options{
		DataDir:        t.TempDir(),
		Command:        []string{exe, scriptPath},
		Environment:    append(os.Environ(), "PIRPC_FAKE_CHILD=1"),
		CommandTimeout: 2 * time.Second,
		CloseGrace:     time.Second,
		CancelGrace:    300 * time.Millisecond,
	}
}

// fixture is the absolute path of a testdata record file, which the fake
// reads from its own working directory. The files hold session records only:
// the fake answers commands itself, so a replayed response line would race
// the runner's own command ids. turn.jsonl is pirpc's fixture minus its
// prompt response.
func fixture(name string) string {
	_, file, _, _ := goruntime.Caller(0)
	return filepath.Join(filepath.Dir(file), "testdata", name)
}

func fixtureLines(t *testing.T, name string) []string {
	t.Helper()
	data, err := os.ReadFile(fixture(name))
	if err != nil {
		t.Fatal(err)
	}
	var lines []string
	for _, line := range strings.Split(strings.TrimSpace(string(data)), "\n") {
		lines = append(lines, line)
	}
	return lines
}

func jsonLogger(logs *bytes.Buffer) *slog.Logger {
	return slog.New(slog.NewJSONHandler(logs, &slog.HandlerOptions{Level: slog.LevelDebug}))
}

// logRecord returns the JSON log line whose msg is message.
func logRecord(t *testing.T, logs, message string) map[string]any {
	t.Helper()
	for _, line := range strings.Split(strings.TrimSpace(logs), "\n") {
		var record map[string]any
		if json.Unmarshal([]byte(line), &record) == nil && record["msg"] == message {
			return record
		}
	}
	t.Fatalf("no %q log line in:\n%s", message, logs)
	return nil
}

// sinkEvent is one call the sink received.
type sinkEvent struct {
	kind    string
	started runtime.SessionStarted
	text    string
	call    runtime.ToolCall
	result  runtime.ToolResult
	model   runtime.ModelCall
}

// recordingSink keeps every call in order and never fails.
type recordingSink struct {
	events []sinkEvent
	// onText, when set, sees each text delta as it arrives.
	onText func(string) error
}

func (s *recordingSink) SessionStarted(event runtime.SessionStarted) error {
	s.events = append(s.events, sinkEvent{kind: "SessionStarted", started: event})
	return nil
}

func (s *recordingSink) TextDelta(event runtime.TextDelta) error {
	s.events = append(s.events, sinkEvent{kind: "TextDelta", text: event.Text})
	if s.onText != nil {
		return s.onText(event.Text)
	}
	return nil
}

func (s *recordingSink) ToolCall(event runtime.ToolCall) error {
	s.events = append(s.events, sinkEvent{kind: "ToolCall", call: event})
	return nil
}

func (s *recordingSink) ToolResult(event runtime.ToolResult) error {
	s.events = append(s.events, sinkEvent{kind: "ToolResult", result: event})
	return nil
}

func (s *recordingSink) ModelCall(event runtime.ModelCall) {
	s.events = append(s.events, sinkEvent{kind: "ModelCall", model: event})
}

func (s *recordingSink) kinds() []string {
	kinds := make([]string, len(s.events))
	for i, event := range s.events {
		kinds[i] = event.kind
	}
	return kinds
}

func (s *recordingSink) of(kind string) []sinkEvent {
	var found []sinkEvent
	for _, event := range s.events {
		if event.kind == kind {
			found = append(found, event)
		}
	}
	return found
}

// turn is a first-turn request unless a continuation is given.
func turn(continuation string) runtime.Turn {
	return runtime.Turn{TaskID: "task-1", ContextID: "ctx-1", Prompt: "list the files", ContinuationID: continuation}
}

// run runs one turn to the end and returns what Run returned plus the log.
func run(t *testing.T, opts Options, turn runtime.Turn, sink runtime.EventSink) (runtime.Outcome, error, string) {
	t.Helper()
	var logs bytes.Buffer
	opts.Logger = jsonLogger(&logs)
	r, err := New(opts)
	if err != nil {
		t.Fatal(err)
	}
	outcome, err := r.Run(t.Context(), turn, sink)
	return outcome, err, logs.String()
}

func TestNewAppliesDefaults(t *testing.T) {
	r, err := New(Options{})
	if err != nil {
		t.Fatalf("New() error = %v", err)
	}
	if r.opts.DataDir != DefaultDataDir || r.opts.WorkspaceDir != "/data/workspace" {
		t.Errorf("dirs = %q/%q, want %q and its workspace", r.opts.DataDir, r.opts.WorkspaceDir, DefaultDataDir)
	}
	if !slices.Equal(r.opts.Command, []string{DefaultCommand}) {
		t.Errorf("Command = %v, want [%s]", r.opts.Command, DefaultCommand)
	}
	if r.opts.CancelGrace != DefaultCancelGrace || r.opts.Logger == nil {
		t.Errorf("CancelGrace = %s, Logger = %v; want %s and a logger", r.opts.CancelGrace, r.opts.Logger, DefaultCancelGrace)
	}
	if r.home != "/data/torus" || r.sessions != "/data/torus/sessions" {
		t.Errorf("home/sessions = %q/%q", r.home, r.sessions)
	}
	if err := r.Close(); err != nil {
		t.Errorf("Close() error = %v", err)
	}
	if _, err := New(Options{Command: []string{" "}}); err == nil {
		t.Error("New() with a blank executable succeeded")
	}
}

func TestValidate(t *testing.T) {
	f := newFake(t, nil, nil)
	r, err := New(f.options(t))
	if err != nil {
		t.Fatal(err)
	}
	if err := r.Validate(t.Context()); err != nil {
		t.Fatalf("Validate() error = %v", err)
	}

	r, _ = New(Options{Command: []string{"sh", "-c", "echo boom from torus >&2; exit 3"}})
	err = r.Validate(t.Context())
	if err == nil || !strings.Contains(err.Error(), "sh -c echo boom from torus >&2; exit 3 --version") || !strings.Contains(err.Error(), "boom from torus") {
		t.Errorf("Validate() error = %v, want one naming the command and the output", err)
	}

	r, _ = New(Options{Command: []string{"sh", "-c", "sleep 5"}})
	started := time.Now()
	ctx, cancel := context.WithTimeout(t.Context(), 300*time.Millisecond)
	defer cancel()
	err = r.Validate(ctx)
	if err == nil || !strings.Contains(err.Error(), "context deadline exceeded") {
		t.Errorf("Validate() error = %v, want the context deadline", err)
	}
	if elapsed := time.Since(started); elapsed > testTimeout {
		t.Errorf("Validate() took %s past its deadline", elapsed)
	}

	r, _ = New(Options{Command: []string{filepath.Join(t.TempDir(), "no-such-torus")}})
	if err := r.Validate(t.Context()); err == nil {
		t.Error("Validate() with a missing executable succeeded")
	}
}

func TestArgvAndEnvironment(t *testing.T) {
	model := &config.Model{Provider: "kagent-openai", ID: "glm-5.3", API: "openai-completions", BaseURL: "https://api.openai.com/v1"}
	r, err := New(Options{Command: []string{"torus", "--flag"}, Model: model, Environment: []string{"PATH=/bin", "TORUS_TITLE_MODEL=stale/model"}})
	if err != nil {
		t.Fatal(err)
	}
	first := r.argv(turn(""))
	want := []string{"torus", "--flag", "--mode", "rpc", "--session-dir", r.sessions, "--model", "kagent-openai/glm-5.3"}
	if !slices.Equal(first, want) {
		t.Errorf("argv(first turn) = %v, want %v", first, want)
	}
	resumed := r.argv(turn(testSessionID))
	want = append(want[:len(want)-2], "--session", testSessionID, "--model", "kagent-openai/glm-5.3")
	if !slices.Equal(resumed, want) {
		t.Errorf("argv(resumed) = %v, want %v", resumed, want)
	}
	env := r.env()
	wantEnv := []string{"PATH=/bin", "TORUS_TITLE_MODEL=kagent-openai/glm-5.3", "TORUS_PERMISSION_MODEL=kagent-openai/glm-5.3"}
	if !slices.Equal(env, wantEnv) {
		t.Errorf("env() = %v, want %v", env, wantEnv)
	}

	r, _ = New(Options{Command: []string{"torus"}})
	if got := r.argv(turn("")); !slices.Equal(got, []string{"torus", "--mode", "rpc", "--session-dir", r.sessions}) {
		t.Errorf("argv() without a model or continuation = %v", got)
	}
	if got := r.env(); !slices.Equal(got, os.Environ()) {
		t.Error("env() without a model or an environment is not the process environment")
	}
}

func TestRunHappyTurn(t *testing.T) {
	f := newFake(t, []any{map[string]any{"emit": fixture("turn.jsonl"), "lineDelayMs": 5}}, accepted())
	sink := &recordingSink{}
	outcome, err, logs := run(t, f.options(t), turn(""), sink)
	if err != nil || outcome.Failure != nil || outcome.Pending != nil {
		t.Fatalf("Run() = %#v, %v; want an empty outcome", outcome, err)
	}
	want := []string{"SessionStarted", "TextDelta", "TextDelta", "ToolCall", "ToolResult", "ModelCall"}
	if got := sink.kinds(); !slices.Equal(got, want) {
		t.Fatalf("sink = %v, want %v", got, want)
	}
	if started := sink.of("SessionStarted")[0].started.ContinuationID; started != testSessionID {
		t.Errorf("SessionStarted continuation = %q", started)
	}
	if text := sink.of("TextDelta")[0].text + sink.of("TextDelta")[1].text; text != "I'll list the files." {
		t.Errorf("text = %q", text)
	}
	call := sink.of("ToolCall")[0].call
	if call.ID != "call_1" || call.Name != "read" || call.Arguments["path"] != "README.md" {
		t.Errorf("ToolCall = %#v", call)
	}
	result := sink.of("ToolResult")[0].result
	if result.ID != "call_1" || result.Name != "read" || result.IsError || result.Status != runtime.ToolRan {
		t.Errorf("ToolResult = %#v", result)
	}
	content, ok := result.Result.(map[string]any)["content"].([]any)
	if !ok || len(content) != 1 {
		t.Fatalf("ToolResult.Result = %#v, want the engine's result object with its content array", result.Result)
	}
	model := sink.of("ModelCall")[0].model
	if model.Provider != "zai" || model.RequestModel != "glm-5.4" || model.ResponseModel != "glm-5.4" ||
		model.InputTokens != 1200 || model.OutputTokens != 31 || model.CacheReadTokens != 0 || model.CacheWriteTokens != 0 ||
		model.StopReason != "toolUse" || model.UsagePartial || model.Canceled {
		t.Errorf("ModelCall = %#v", model)
	}
	if model.Start.IsZero() || model.End.Before(model.Start) {
		t.Errorf("ModelCall times = %v..%v", model.Start, model.End)
	}
	record := logRecord(t, logs, "torus turn")
	if record["sessionId"] != testSessionID || record["task"] != "task-1" || record["resumed"] != false {
		t.Errorf("turn log line = %v", record)
	}
}

func TestRunResumedTurnLogsResumed(t *testing.T) {
	f := newFake(t, []any{map[string]any{"emit": fixture("turn.jsonl")}}, accepted())
	sink := &recordingSink{}
	outcome, err, logs := run(t, f.options(t), turn(testSessionID), sink)
	if err != nil || outcome.Failure != nil {
		t.Fatalf("Run() = %#v, %v", outcome, err)
	}
	if started := sink.of("SessionStarted")[0].started.ContinuationID; started != testSessionID {
		t.Errorf("SessionStarted continuation = %q, want the resumed session", started)
	}
	if record := logRecord(t, logs, "torus turn"); record["resumed"] != true {
		t.Errorf("turn log line = %v, want resumed true", record)
	}
}

func TestRunFailedToolKeepsRanStatus(t *testing.T) {
	f := newFake(t, []any{map[string]any{"emit": fixture("failed-tool.jsonl")}}, accepted())
	sink := &recordingSink{}
	outcome, err, _ := run(t, f.options(t), turn(""), sink)
	if err != nil || outcome.Failure != nil {
		t.Fatalf("Run() = %#v, %v", outcome, err)
	}
	results := sink.of("ToolResult")
	if len(results) != 1 {
		t.Fatalf("ToolResult events = %d, want 1", len(results))
	}
	result := results[0].result
	if result.ID != "call_2" || result.Name != "bash" || !result.IsError || result.Status != runtime.ToolRan {
		t.Errorf("ToolResult = %#v, want the failed tool reported as run with an error", result)
	}
	models := sink.of("ModelCall")
	if len(models) != 1 || models[0].model.InputTokens != 1200 || models[0].model.CacheReadTokens != 300 {
		t.Errorf("ModelCall = %#v, want input 1200 including the 300 cached", models)
	}
}

func TestRunUnfinishedToolGetsPlaceholder(t *testing.T) {
	f := newFake(t, []any{map[string]any{"emit": fixture("unfinished-tool.jsonl")}}, accepted())
	sink := &recordingSink{}
	outcome, err, _ := run(t, f.options(t), turn(""), sink)
	if err != nil || outcome.Failure != nil {
		t.Fatalf("Run() = %#v, %v", outcome, err)
	}
	want := []string{"SessionStarted", "TextDelta", "ToolCall", "ModelCall", "ToolResult"}
	if got := sink.kinds(); !slices.Equal(got, want) {
		t.Fatalf("sink = %v, want %v", got, want)
	}
	result := sink.of("ToolResult")[0].result
	if result.ID != "call_3" || result.Name != "sleep" || !result.IsError || result.Status != runtime.ToolUnfinished || result.Result != unfinishedToolResult {
		t.Errorf("ToolResult = %#v, want the unfinished placeholder", result)
	}
	model := sink.of("ModelCall")[0].model
	if !model.UsagePartial || model.Canceled || model.InputTokens != 500 || model.OutputTokens != 14 {
		t.Errorf("partial ModelCall = %#v", model)
	}
}

func TestRunRejectedPrompt(t *testing.T) {
	const rejection = "No API key found for the selected model.\n\nUse /login to log into a provider via OAuth or API key."
	answers := accepted()
	answers["prompt"] = map[string]any{"success": false, "error": rejection}
	// The fake never settles: a rejected prompt must not wait for a run.
	f := newFake(t, nil, answers)
	sink := &recordingSink{}
	started := time.Now()
	outcome, err, logs := run(t, f.options(t), turn(""), sink)
	if err != nil {
		t.Fatalf("Run() error = %v", err)
	}
	if outcome.Failure == nil || outcome.Failure.Message != rejection {
		t.Fatalf("Failure = %#v, want the engine's rejection", outcome.Failure)
	}
	if len(sink.events) != 0 {
		t.Errorf("sink = %v, want nothing for a prompt that never ran", sink.kinds())
	}
	if strings.Contains(logs, `"torus turn"`) {
		t.Error("a rejected prompt logged a turn")
	}
	if elapsed := time.Since(started); elapsed > 2*time.Second {
		t.Errorf("Run() took %s for a rejected prompt", elapsed)
	}
}

func TestRunGetStateFailureIsAnOutcome(t *testing.T) {
	answers := accepted()
	answers["get_state"] = map[string]any{"success": false, "error": "no session is loaded"}
	f := newFake(t, nil, answers)
	outcome, err, _ := run(t, f.options(t), turn(""), &recordingSink{})
	if err != nil || outcome.Failure == nil || outcome.Failure.Message != "torus get_state failed: no session is loaded" {
		t.Fatalf("Run() = %#v, %v", outcome, err)
	}

	answers = accepted()
	answers["get_state"] = map[string]any{"ignore": true}
	f = newFake(t, nil, answers)
	opts := f.options(t)
	opts.CommandTimeout = 300 * time.Millisecond
	outcome, err, _ = run(t, opts, turn(""), &recordingSink{})
	if err != nil || outcome.Failure == nil || !strings.Contains(outcome.Failure.Message, "torus get_state: get_state: no response within") {
		t.Fatalf("Run() = %#v, %v, want the unanswered command as a failure", outcome, err)
	}
}

func TestRunRetryFailure(t *testing.T) {
	f := newFake(t, []any{map[string]any{"emit": fixture("retry-failure.jsonl")}}, accepted())
	sink := &recordingSink{}
	outcome, err, _ := run(t, f.options(t), turn(""), sink)
	if err != nil || outcome.Failure == nil || outcome.Failure.Message != "529 overloaded after 3 attempts" {
		t.Fatalf("Run() = %#v, %v, want the final retry error", outcome, err)
	}
	models := sink.of("ModelCall")
	if len(models) != 1 || models[0].model.InputTokens != 700 || models[0].model.StopReason != "error" {
		t.Errorf("ModelCall = %#v, want the trailing usage after the retry failure", models)
	}
}

// A model call the engine does not retry never reports auto_retry_end; the
// failed message itself is the turn's failure.
func TestRunProviderError(t *testing.T) {
	f := newFake(t, []any{map[string]any{"emit": fixture("provider-error.jsonl")}}, accepted())
	sink := &recordingSink{}
	outcome, err, _ := run(t, f.options(t), turn(""), sink)
	if err != nil || outcome.Failure == nil || outcome.Failure.Message != "401 Unauthorized: invalid API key" {
		t.Fatalf("Run() = %#v, %v, want the provider's error", outcome, err)
	}
	want := []string{"SessionStarted", "ModelCall"}
	if got := sink.kinds(); !slices.Equal(got, want) {
		t.Fatalf("sink = %v, want %v", got, want)
	}
	model := sink.of("ModelCall")[0].model
	if model.StopReason != "error" || model.InputTokens != 0 || model.UsagePartial || model.Canceled {
		t.Errorf("ModelCall = %#v, want the failed call published as it ended", model)
	}
}

// A call that fails once and succeeds on the retry is no failure: the later
// message clears the failed one, and both calls reach the sink.
func TestRunProviderErrorThenSuccess(t *testing.T) {
	f := newFake(t, []any{map[string]any{"emit": fixture("provider-error-then-success.jsonl")}}, accepted())
	sink := &recordingSink{}
	outcome, err, _ := run(t, f.options(t), turn(""), sink)
	if err != nil || outcome.Failure != nil || outcome.Pending != nil {
		t.Fatalf("Run() = %#v, %v, want an empty outcome", outcome, err)
	}
	want := []string{"SessionStarted", "ModelCall", "TextDelta", "ModelCall"}
	if got := sink.kinds(); !slices.Equal(got, want) {
		t.Fatalf("sink = %v, want %v", got, want)
	}
	models := sink.of("ModelCall")
	if models[0].model.StopReason != "error" || models[1].model.StopReason != "stop" || models[1].model.InputTokens != 1200 {
		t.Errorf("ModelCall = %#v, want the failed call kept before the successful one", models)
	}
}

// A slash-command handler can raise a dialog before the engine answers the
// prompt. The fake raises a confirm first and answers the prompt afterwards,
// so the dismissal must happen while Run is still waiting on Prompt. (A
// select raised there parks the turn instead; see pending_test.go.)
func TestRunDismissesAConfirmRaisedWhileThePromptIsPending(t *testing.T) {
	steps := []any{map[string]any{
		"dialog":          map[string]any{"method": "confirm", "title": "Clear session?", "message": "All messages will be lost."},
		"dialogTimeoutMs": 5000,
	}}
	answers := accepted()
	answers["prompt"] = map[string]any{"delayMs": 300, "data": map[string]any{"disposition": "handled"}, "emit": fixture("handled-settled.jsonl")}
	f := newFake(t, steps, answers)
	sink := &recordingSink{}
	started := time.Now()
	outcome, err, logs := run(t, f.options(t), turn(""), sink)
	if err != nil || outcome.Failure != nil || outcome.Pending != nil {
		t.Fatalf("Run() = %#v, %v, want the handled prompt to end the turn", outcome, err)
	}
	if record := logRecord(t, logs, "torus dialog dismissed"); record["method"] != "confirm" {
		t.Errorf("dismissal record = %v, want the confirm dismissed while the prompt was pending", record)
	}
	if elapsed := time.Since(started); elapsed > 3*time.Second {
		t.Errorf("Run() took %s; the dialog must not hold the prompt", elapsed)
	}
}

// The engine may leave after reporting the final retry failure and before it
// settles; the failure is still the reason, not the exit code.
func TestRunRetryFailureThenExitKeepsTheFinalError(t *testing.T) {
	steps := []any{
		map[string]any{"emit": fixture("retry-failure-exit.jsonl")},
		map[string]any{"sleepMs": 300},
		map[string]any{"exit": 3},
	}
	f := newFake(t, steps, accepted())
	sink := &recordingSink{}
	outcome, err, _ := run(t, f.options(t), turn(""), sink)
	if err != nil || outcome.Failure == nil || outcome.Failure.Message != "529 overloaded after 3 attempts" {
		t.Fatalf("Run() = %#v, %v, want the final retry error kept over the exit", outcome, err)
	}
}

func TestRunEarlyExit(t *testing.T) {
	// A short hold keeps the fake alive until the prompt was accepted and the
	// turn is under way, so the exit lands mid-turn rather than before it.
	steps := []any{
		map[string]any{"sleepMs": 300},
		map[string]any{"exit": 3, "stderr": "torus: out of memory\nsecond line\n"},
	}
	f := newFake(t, steps, accepted())
	sink := &recordingSink{}
	outcome, err, logs := run(t, f.options(t), turn(""), sink)
	if err != nil || outcome.Failure == nil {
		t.Fatalf("Run() = %#v, %v, want a failure", outcome, err)
	}
	want := "torus exited with code 3 before the turn settled\ntorus: out of memory\nsecond line"
	if outcome.Failure.Message != want {
		t.Errorf("Failure = %q, want %q", outcome.Failure.Message, want)
	}
	if !slices.Equal(sink.kinds(), []string{"SessionStarted"}) {
		t.Errorf("sink = %v, want the turn started before the crash", sink.kinds())
	}
	if record := logRecord(t, logs, "torus exited before the turn settled"); record["code"] != float64(3) {
		t.Errorf("exit log line = %v", record)
	}
}

func TestRunAbandonedSession(t *testing.T) {
	steps := []any{map[string]any{"exit": 1, "stderr": "Error: No session found matching '" + testSessionID + "'\n"}}
	f := newFake(t, steps, accepted())
	_, err, _ := run(t, f.options(t), turn(testSessionID), &recordingSink{})
	if !errors.Is(err, runtime.ErrSessionAbandoned) {
		t.Fatalf("Run() error = %v, want ErrSessionAbandoned", err)
	}

	// The same exit on a first turn is an ordinary failure: no session was resumed.
	outcome, err, _ := run(t, f.options(t), turn(""), &recordingSink{})
	if err != nil || outcome.Failure == nil || !strings.Contains(outcome.Failure.Message, "exited with code 1") || !strings.Contains(outcome.Failure.Message, "No session found matching") {
		t.Fatalf("Run() = %#v, %v, want the exit as a failure", outcome, err)
	}
}

// An abort ends the message the engine was streaming before it settles, so
// the call reaches the sink as the engine closed it: complete, with its
// usage, stopped as aborted. Only a call the adapter cut itself is partial
// and marked canceled.
func TestRunAbortedSettle(t *testing.T) {
	f := newFake(t, []any{map[string]any{"emit": fixture("aborted.jsonl")}}, accepted())
	sink := &recordingSink{}
	outcome, err, _ := run(t, f.options(t), turn(""), sink)
	if err != nil || outcome.Failure != nil {
		t.Fatalf("Run() = %#v, %v, want an empty outcome", outcome, err)
	}
	want := []string{"SessionStarted", "TextDelta", "TextDelta", "ModelCall"}
	if got := sink.kinds(); !slices.Equal(got, want) {
		t.Fatalf("sink = %v, want %v", got, want)
	}
	model := sink.of("ModelCall")[0].model
	if model.StopReason != "aborted" || model.InputTokens != 800 || model.OutputTokens != 7 || model.UsagePartial || model.Canceled || model.Start.IsZero() || model.End.Before(model.Start) {
		t.Errorf("aborted ModelCall = %#v, want the engine's complete call stopped as aborted", model)
	}
}

// A settle that reports an abort without the message_end the engine writes
// first is what record loss or a crash between the two leaves: the call is
// still open at the settle, so the adapter emits it as partial and canceled.
func TestRunAbortedSettleWithoutMessageEndEmitsPartialCall(t *testing.T) {
	f := newFake(t, []any{map[string]any{"emit": fixture("aborted-no-message-end.jsonl")}}, accepted())
	sink := &recordingSink{}
	outcome, err, _ := run(t, f.options(t), turn(""), sink)
	if err != nil || outcome.Failure != nil {
		t.Fatalf("Run() = %#v, %v, want an empty outcome", outcome, err)
	}
	want := []string{"SessionStarted", "TextDelta", "TextDelta", "ModelCall"}
	if got := sink.kinds(); !slices.Equal(got, want) {
		t.Fatalf("sink = %v, want %v", got, want)
	}
	model := sink.of("ModelCall")[0].model
	if !model.UsagePartial || !model.Canceled || model.InputTokens != 800 || model.OutputTokens != 7 || model.Start.IsZero() || model.End.Before(model.Start) {
		t.Errorf("partial ModelCall = %#v, want the open call emitted as canceled with its usage so far", model)
	}
}

// A handled prompt with no run ends the turn as before, but only once the
// window for the run a handler may have started has closed quiet.
func TestRunHandledPromptWithoutARunWaitsTheWindowOut(t *testing.T) {
	answers := accepted()
	answers["prompt"] = map[string]any{"data": map[string]any{"disposition": "handled"}}
	// The fake never settles: only the window can end the wait.
	f := newFake(t, nil, answers)
	sink := &recordingSink{}
	started := time.Now()
	outcome, err, logs := run(t, f.options(t), turn(""), sink)
	if err != nil || outcome.Failure != nil || outcome.Pending != nil {
		t.Fatalf("Run() = %#v, %v", outcome, err)
	}
	if len(sink.events) != 0 || strings.Contains(logs, `"torus turn"`) {
		t.Errorf("a handled prompt emitted %v and logged a turn", sink.kinds())
	}
	if elapsed := time.Since(started); elapsed < handledRunWindow || elapsed > 2*handledRunWindow {
		t.Errorf("Run() took %s for a handled prompt; want the %s window waited out", elapsed, handledRunWindow)
	}
}

// The engine settles while the handled window is open: no run is coming, so
// Run returns at once instead of waiting the window out.
func TestRunHandledPromptReturnsWhenTheEngineSettles(t *testing.T) {
	answers := accepted()
	answers["prompt"] = map[string]any{"data": map[string]any{"disposition": "handled"}, "emit": fixture("handled-settled.jsonl")}
	f := newFake(t, nil, answers)
	sink := &recordingSink{}
	started := time.Now()
	outcome, err, _ := run(t, f.options(t), turn(""), sink)
	if err != nil || outcome.Failure != nil || outcome.Pending != nil {
		t.Fatalf("Run() = %#v, %v", outcome, err)
	}
	if len(sink.events) != 0 {
		t.Errorf("a handled prompt without a run emitted %v", sink.kinds())
	}
	if elapsed := time.Since(started); elapsed >= handledRunWindow {
		t.Errorf("Run() took %s; the settle must end the window at once", elapsed)
	}
}

// A handler that starts a run on returning (/goal, the roster delegations):
// the engine answers the prompt handled once the handler is done, the run's
// records follow, and the turn translates them to the settle instead of
// ending blank. The state's streaming flag is the signal caught here.
func TestRunHandledPromptRunsTheFollowUp(t *testing.T) {
	answers := accepted()
	answers["prompt"] = map[string]any{"delayMs": 100, "data": map[string]any{"disposition": "handled"}, "emit": fixture("turn.jsonl"), "lineDelayMs": 20}
	answers["get_state"] = map[string]any{"data": map[string]any{"sessionId": testSessionID, "isStreaming": true}}
	f := newFake(t, nil, answers)
	sink := &recordingSink{}
	outcome, err, logs := run(t, f.options(t), turn(""), sink)
	if err != nil || outcome.Failure != nil || outcome.Pending != nil {
		t.Fatalf("Run() = %#v, %v; want the handler's run translated to the settle", outcome, err)
	}
	want := append([]string{"SessionStarted"}, turnRecords...)
	if got := sink.kinds(); !slices.Equal(got, want) {
		t.Fatalf("sink = %v, want %v", got, want)
	}
	// The handled run's text reaches the task.
	if text := sink.of("TextDelta")[0].text + sink.of("TextDelta")[1].text; text != "I'll list the files." {
		t.Errorf("text = %q", text)
	}
	if record := logRecord(t, logs, "torus turn"); record["sessionId"] != testSessionID {
		t.Errorf("turn log line = %v", record)
	}
}

// The same follow-up run caught by its agent_start record on the events,
// with a state that never reports streaming.
func TestRunHandledPromptDetectedByTheRunStartRecord(t *testing.T) {
	lines := append([]string{`{"type":"agent_start"}`}, fixtureLines(t, "turn.jsonl")...)
	replay := filepath.Join(t.TempDir(), "handled-run.jsonl")
	if err := os.WriteFile(replay, []byte(strings.Join(lines, "\n")+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	answers := accepted()
	answers["prompt"] = map[string]any{"delayMs": 100, "data": map[string]any{"disposition": "handled"}, "emit": replay, "lineDelayMs": 5}
	f := newFake(t, nil, answers)
	sink := &recordingSink{}
	outcome, err, _ := run(t, f.options(t), turn(""), sink)
	if err != nil || outcome.Failure != nil || outcome.Pending != nil {
		t.Fatalf("Run() = %#v, %v; want the handler's run translated to the settle", outcome, err)
	}
	want := append([]string{"SessionStarted"}, turnRecords...)
	if got := sink.kinds(); !slices.Equal(got, want) {
		t.Fatalf("sink = %v, want %v", got, want)
	}
}

// A prompt that never gets an answer and a child that leaves: the failure
// is the exit's text, not a command timeout, because the prompt call
// carries none — the engine rejects a bad prompt synchronously, so only a
// handler still at work or a child gone leaves it unanswered.
func TestRunPromptWithoutAnAnswerFailsWithTheChildsExit(t *testing.T) {
	steps := []any{
		map[string]any{"sleepMs": 300},
		map[string]any{"exit": 3, "stderr": "the handler never returned\n"},
	}
	answers := accepted()
	answers["prompt"] = map[string]any{"ignore": true}
	f := newFake(t, steps, answers)
	sink := &recordingSink{}
	started := time.Now()
	outcome, err, _ := run(t, f.options(t), turn(""), sink)
	if err != nil || outcome.Failure == nil {
		t.Fatalf("Run() = %#v, %v, want the exit as the failure", outcome, err)
	}
	want := "torus exited with code 3 before the turn settled\nthe handler never returned"
	if outcome.Failure.Message != want {
		t.Errorf("Failure = %q, want %q", outcome.Failure.Message, want)
	}
	if elapsed := time.Since(started); elapsed > 2*time.Second {
		t.Errorf("Run() took %s; the child's exit must end it, not a timeout", elapsed)
	}
	if len(sink.events) != 0 {
		t.Errorf("sink = %v, want nothing for a prompt that never ran", sink.kinds())
	}
}

func TestRunQueuedPromptStartsATurn(t *testing.T) {
	answers := accepted()
	answers["prompt"] = map[string]any{"data": map[string]any{"disposition": "queued"}}
	f := newFake(t, []any{map[string]any{"emit": fixture("turn.jsonl")}}, answers)
	sink := &recordingSink{}
	outcome, err, _ := run(t, f.options(t), turn(""), sink)
	if err != nil || outcome.Failure != nil || len(sink.of("SessionStarted")) != 1 {
		t.Fatalf("Run() = %#v, %v, sink %v; want a queued prompt to bind the session and wait", outcome, err, sink.kinds())
	}
}

func TestRunMaterializesConfigAndDirectories(t *testing.T) {
	model := &config.Model{Provider: "kagent-openai", ID: "glm-5.3", API: "openai-completions", BaseURL: "https://api.openai.com/v1"}
	answers := accepted()
	answers["prompt"] = map[string]any{"data": map[string]any{"disposition": "handled"}}
	f := newFake(t, nil, answers)
	opts := f.options(t)
	opts.Model = model
	opts.ConfigJSONMerge = `{"automode":{"ask":["git push *"]}}`
	outcome, err, _ := run(t, opts, turn(""), &recordingSink{})
	if err != nil || outcome.Failure != nil {
		t.Fatalf("Run() = %#v, %v", outcome, err)
	}
	written, err := os.ReadFile(filepath.Join(opts.DataDir, "torus", "config.json"))
	if err != nil {
		t.Fatal(err)
	}
	var document struct {
		Chains struct {
			Providers map[string]json.RawMessage `json:"providers"`
		} `json:"chains"`
		Automode struct {
			Ask []string `json:"ask"`
		} `json:"automode"`
	}
	if err := json.Unmarshal(written, &document); err != nil {
		t.Fatalf("config.json = %s: %v", written, err)
	}
	if _, ok := document.Chains.Providers["kagent-openai"]; !ok || !slices.Equal(document.Automode.Ask, []string{"git push *"}) {
		t.Errorf("config.json = %s, want the rendered provider and the merged automode entry", written)
	}
	for _, dir := range []string{filepath.Join(opts.DataDir, "torus", "sessions"), filepath.Join(opts.DataDir, "workspace")} {
		info, err := os.Stat(dir)
		if err != nil || !info.IsDir() {
			t.Errorf("%s: %v", dir, err)
		}
	}

	opts = f.options(t)
	opts.ConfigJSONMerge = "not json"
	_, err, _ = run(t, opts, turn(""), &recordingSink{})
	if err == nil || !strings.Contains(err.Error(), "KAGENT_TORUS_CONFIG_JSON") {
		t.Errorf("Run() with a broken merge error = %v, want the config error", err)
	}
}

func TestRunStartFailureIsARunError(t *testing.T) {
	opts := Options{DataDir: t.TempDir(), Command: []string{filepath.Join(t.TempDir(), "no-such-torus")}}
	_, err, _ := run(t, opts, turn(""), &recordingSink{})
	if err == nil || !strings.Contains(err.Error(), "start torus") {
		t.Errorf("Run() error = %v, want the start failure", err)
	}
}
