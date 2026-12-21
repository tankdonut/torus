package executor

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"iter"
	"log/slog"
	"os"
	"path/filepath"
	"reflect"
	goruntime "runtime"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	a2atype "github.com/a2aproject/a2a-go/v2/a2a"
	"github.com/a2aproject/a2a-go/v2/a2asrv"
	a2alog "github.com/a2aproject/a2a-go/v2/log"

	apia2a "github.com/kagent-dev/kagent/go/api/a2a"
	"github.com/kagent-dev/kagent/go/harness/runtime"
	runtimea2a "github.com/kagent-dev/kagent/go/harness/runtime/a2a"

	"github.com/tankdonut/torus/adapters/kagent/internal/pirpc/fakechild"
	"github.com/tankdonut/torus/adapters/kagent/internal/runner"
)

// TestMain turns the test binary into the fake child when PIRPC_FAKE_CHILD is
// set, so the executor tests drive the real runner without an engine. The
// runner validates its launcher with --version before every boot; the fake
// answers that the way torus does instead of reading a script.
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
	testContextID = "cccccccc-cccc-4ccc-8ccc-cccccccccccc"
	testSessionID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
	runFailure    = "runner failure"
	testDeadline  = 5 * time.Second
)

// failingRunner fails every turn with a Run error.
type failingRunner struct{}

func (failingRunner) Validate(context.Context) error { return nil }

func (failingRunner) Run(context.Context, runtime.Turn, runtime.EventSink) (runtime.Outcome, error) {
	return runtime.Outcome{}, errors.New(runFailure)
}

func (failingRunner) Close() error { return nil }

func request(taskID, text string) *a2asrv.ExecutorContext {
	message := a2atype.NewMessage(a2atype.MessageRoleUser, a2atype.NewTextPart(text))
	message.TaskID, message.ContextID = a2atype.TaskID(taskID), testContextID
	return &a2asrv.ExecutorContext{TaskID: a2atype.TaskID(taskID), ContextID: testContextID, Message: message}
}

// drive runs one execution to the end and returns every event and error it
// yielded.
func drive(seq iter.Seq2[a2atype.Event, error]) ([]a2atype.Event, []error) {
	var events []a2atype.Event
	var errs []error
	for event, err := range seq {
		if event != nil {
			events = append(events, event)
		}
		if err != nil {
			errs = append(errs, err)
		}
	}
	return events, errs
}

func terminal(t *testing.T, events []a2atype.Event) *a2atype.TaskStatusUpdateEvent {
	t.Helper()
	if len(events) == 0 {
		t.Fatal("Execute() yielded no events")
	}
	last, ok := events[len(events)-1].(*a2atype.TaskStatusUpdateEvent)
	if !ok {
		t.Fatalf("last event = %T, want a status update", events[len(events)-1])
	}
	return last
}

// fakeConfig is an ExecutorConfig whose Command is a fake child running the
// given script. records, when set, is replayed once the prompt is accepted.
func fakeConfig(t *testing.T, prompt map[string]any, records string) ExecutorConfig {
	t.Helper()
	steps := []any{}
	if records != "" {
		steps = append(steps, map[string]any{"emit": records})
	}
	return scriptedConfig(t, prompt, steps)
}

// scriptedConfig is fakeConfig with the fake child's steps given in full;
// extra holds further script fields, such as announceArgv.
func scriptedConfig(t *testing.T, prompt map[string]any, steps []any, extra ...map[string]any) ExecutorConfig {
	t.Helper()
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	script := map[string]any{
		"steps": steps,
		"answers": map[string]any{
			"get_state": map[string]any{"data": map[string]any{"sessionId": testSessionID}},
			"prompt":    prompt,
		},
	}
	for _, fields := range extra {
		for key, value := range fields {
			script[key] = value
		}
	}
	encoded, err := json.Marshal(script)
	if err != nil {
		t.Fatal(err)
	}
	scriptPath := filepath.Join(t.TempDir(), "script.json")
	if err := os.WriteFile(scriptPath, encoded, 0o600); err != nil {
		t.Fatal(err)
	}
	return ExecutorConfig{
		DataDir:     t.TempDir(),
		Command:     []string{exe, scriptPath},
		Environment: append(os.Environ(), "PIRPC_FAKE_CHILD=1"),
		Logger:      slog.New(slog.NewTextHandler(io.Discard, nil)),
	}
}

func startedPrompt() map[string]any {
	return map[string]any{"data": map[string]any{"disposition": "started"}}
}

// launches returns the argv of every launch of cfg's fake child, in order.
// It needs a script with announceArgv on, which appends the argv of each
// launch next to the script: the runner drops the record itself.
func launches(t *testing.T, cfg ExecutorConfig) [][]string {
	t.Helper()
	data, err := os.ReadFile(cfg.Command[1] + ".argv")
	if err != nil {
		t.Fatalf("read the fake's argv log: %v", err)
	}
	var argvs [][]string
	for _, line := range strings.Split(strings.TrimSpace(string(data)), "\n") {
		var record struct {
			Argv []string `json:"argv"`
		}
		if err := json.Unmarshal([]byte(line), &record); err != nil {
			t.Fatalf("argv log line %q: %v", line, err)
		}
		argvs = append(argvs, record.Argv)
	}
	return argvs
}

// resumes reports whether argv launches the engine on the given session.
func resumes(argv []string, sessionID string) bool {
	i := slices.Index(argv, "--session")
	return i >= 0 && i+1 < len(argv) && argv[i+1] == sessionID
}

// turnFixture is a record fixture the runner package keeps, by absolute path
// since the fake reads it from the workspace.
func turnFixture(t *testing.T, name string) string {
	t.Helper()
	_, file, _, _ := goruntime.Caller(0)
	path := filepath.Join(filepath.Dir(file), "..", "runner", "testdata", name)
	if _, err := os.Stat(path); err != nil {
		t.Fatal(err)
	}
	return path
}

func TestRunErrorIsLoggedNotPublished(t *testing.T) {
	var logs bytes.Buffer
	ctx := a2alog.AttachLogger(t.Context(), slog.New(slog.NewJSONHandler(&logs, nil)))
	exec, closer, err := newWithRunner(ctx, ExecutorConfig{DataDir: t.TempDir()}, failingRunner{})
	if err != nil {
		t.Fatalf("newWithRunner() error = %v", err)
	}
	t.Cleanup(func() { _ = closer.Close() })

	events, errs := drive(exec.Execute(ctx, request("task-1", "hello")))
	if len(errs) != 0 {
		t.Fatalf("Execute() errors = %v", errs)
	}
	last := terminal(t, events)
	if last.Status.State != a2atype.TaskStateFailed {
		t.Fatalf("last state = %s, want %s", last.Status.State, a2atype.TaskStateFailed)
	}
	// kagent keeps a runner error out of the public task: the task fails with a
	// fixed message and the error itself goes to the A2A log.
	if got := last.Status.Message.Parts[0].Text(); got != "Harness runtime execution failed" {
		t.Errorf("failure message = %q", got)
	}
	if !strings.Contains(logs.String(), runFailure) {
		t.Errorf("A2A log does not name the runner error %q: %s", runFailure, logs.String())
	}
}

func TestOutcomeFailureReachesTheTaskStatus(t *testing.T) {
	const rejection = "No API key found for the selected model."
	cfg := fakeConfig(t, map[string]any{"success": false, "error": rejection}, "")
	exec, closer, err := New(t.Context(), cfg)
	if err != nil {
		t.Fatalf("New() error = %v", err)
	}
	t.Cleanup(func() { _ = closer.Close() })

	events, errs := drive(exec.Execute(t.Context(), request("task-1", "hello")))
	if len(errs) != 0 {
		t.Fatalf("Execute() errors = %v", errs)
	}
	last := terminal(t, events)
	if last.Status.State != a2atype.TaskStateFailed {
		t.Fatalf("last state = %s, want %s", last.Status.State, a2atype.TaskStateFailed)
	}
	if got := last.Status.Message.Parts[0].Text(); got != rejection {
		t.Errorf("failure message = %q, want the engine's rejection verbatim", got)
	}
}

func TestCompletesTask(t *testing.T) {
	cfg := fakeConfig(t, startedPrompt(), turnFixture(t, "turn.jsonl"))
	exec, closer, err := New(t.Context(), cfg)
	if err != nil {
		t.Fatalf("New() error = %v", err)
	}
	t.Cleanup(func() { _ = closer.Close() })

	events, errs := drive(exec.Execute(t.Context(), request("task-1", "hello")))
	if len(errs) != 0 {
		t.Fatalf("Execute() errors = %v", errs)
	}
	var text strings.Builder
	var toolCalls, toolResults int
	for _, event := range events {
		update, ok := event.(*a2atype.TaskArtifactUpdateEvent)
		if !ok {
			continue
		}
		for _, part := range update.Artifact.Parts {
			activity, isTool := apia2a.ParseToolActivity(part)
			switch {
			case !isTool:
				text.WriteString(part.Text())
			case activity.Kind == apia2a.ToolCallKind:
				toolCalls++
				if activity.Name != "read" {
					t.Errorf("tool call = %q, want read", activity.Name)
				}
			default:
				toolResults++
			}
		}
	}
	if text.String() != "I'll list the files." {
		t.Errorf("stream text = %q, want the turn's two deltas joined", text.String())
	}
	if toolCalls != 1 || toolResults != 1 {
		t.Errorf("tool artifacts = %d calls, %d results; want one of each", toolCalls, toolResults)
	}
	if last := terminal(t, events); last.Status.State != a2atype.TaskStateCompleted {
		t.Errorf("last state = %s, want %s", last.Status.State, a2atype.TaskStateCompleted)
	}
	info, err := os.Stat(filepath.Join(cfg.DataDir, "adapter"))
	if err != nil {
		t.Fatalf("continuation directory: %v", err)
	}
	if !info.IsDir() || info.Mode().Perm() != 0o700 {
		t.Errorf("continuation directory mode = %v, want a directory with 0700", info.Mode())
	}
	bound, err := os.ReadFile(filepath.Join(cfg.DataDir, "adapter", "state.json"))
	if err != nil {
		t.Fatalf("continuation state: %v", err)
	}
	if !strings.Contains(string(bound), testSessionID) {
		t.Errorf("continuation state = %s, want the engine's session id bound", bound)
	}
}

// A later task in the same context runs on the session the first one bound:
// a fresh executor loads the continuation from the durable directory, and the
// child it launches resumes that session by argv.
func TestSecondTaskInTheContextResumesTheBoundSession(t *testing.T) {
	cfg := scriptedConfig(t, startedPrompt(), []any{map[string]any{"emit": turnFixture(t, "turn.jsonl")}}, map[string]any{"announceArgv": true})
	for _, task := range []string{"task-1", "task-2"} {
		exec, closer, err := New(t.Context(), cfg)
		if err != nil {
			t.Fatalf("New() error = %v", err)
		}
		events, errs := drive(exec.Execute(t.Context(), request(task, "hello")))
		_ = closer.Close()
		if len(errs) != 0 {
			t.Fatalf("Execute(%s) errors = %v", task, errs)
		}
		if last := terminal(t, events); last.Status.State != a2atype.TaskStateCompleted {
			t.Fatalf("Execute(%s) last state = %s, want %s", task, last.Status.State, a2atype.TaskStateCompleted)
		}
	}

	got := launches(t, cfg)
	if len(got) != 2 {
		t.Fatalf("launches = %v, want one child per task", got)
	}
	if !slices.Contains(got[0], "--mode") || slices.Contains(got[0], "--session") {
		t.Errorf("first launch = %v, want rpc mode and no session: a first task starts one", got[0])
	}
	if !resumes(got[1], testSessionID) {
		t.Errorf("second launch = %v, want --session %s, the session the first task bound", got[1], testSessionID)
	}
}

// The fake has no answer for the abort, so the cancel runs the grace out; the
// canceled task and its state are the same either way.
func TestCancelMidTurnRecordsACanceledTask(t *testing.T) {
	cfg := fakeConfig(t, startedPrompt(), turnFixture(t, "partial.jsonl"))
	engine, err := runner.New(runner.Options{
		DataDir: cfg.DataDir, Command: cfg.Command, Environment: cfg.Environment, Logger: cfg.Logger,
		CancelGrace: 300 * time.Millisecond, CloseGrace: time.Second,
	})
	if err != nil {
		t.Fatal(err)
	}
	exec, closer, err := newWithRunner(t.Context(), cfg, engine)
	if err != nil {
		t.Fatalf("newWithRunner() error = %v", err)
	}
	t.Cleanup(func() { _ = closer.Close() })

	type result struct {
		events []a2atype.Event
		errs   []error
	}
	done := make(chan result, 1)
	textSeen := make(chan struct{})
	var textOnce sync.Once
	ctx := a2alog.AttachLogger(t.Context(), slog.New(slog.NewTextHandler(io.Discard, nil)))
	go func() {
		var got result
		for event, err := range exec.Execute(ctx, request("task-1", "hello")) {
			if event != nil {
				got.events = append(got.events, event)
				if update, ok := event.(*a2atype.TaskArtifactUpdateEvent); ok {
					for _, part := range update.Artifact.Parts {
						if _, isTool := apia2a.ParseToolActivity(part); !isTool && part.Text() != "" {
							textOnce.Do(func() { close(textSeen) })
						}
					}
				}
			}
			if err != nil {
				got.errs = append(got.errs, err)
			}
		}
		done <- got
	}()

	// The first streamed text is the proof the run is under way.
	select {
	case <-textSeen:
	case <-done:
		t.Fatal("Execute() ended before any text arrived")
	case <-time.After(testDeadline):
		t.Fatal("no text arrived to cancel on")
	}
	// Cancel yields nothing unless it failed: the SDK closes the Execute
	// stream's pipe when Execute returns, so the canceled state is published
	// there instead, as that stream's terminal event.
	events, errs := drive(exec.Cancel(ctx, request("task-1", "hello")))
	if len(errs) != 0 || len(events) != 0 {
		t.Fatalf("Cancel() events/errors = %v/%v, want none", events, errs)
	}
	select {
	case got := <-done:
		if len(got.errs) != 0 {
			t.Fatalf("Execute() errors = %v", got.errs)
		}
		var states []a2atype.TaskState
		for _, event := range got.events {
			if update, ok := event.(*a2atype.TaskStatusUpdateEvent); ok {
				states = append(states, update.Status.State)
			}
		}
		if len(states) == 0 || states[len(states)-1] != a2atype.TaskStateCanceled {
			t.Fatalf("Execute() status updates = %v, want them to end with the canceled state", states)
		}
		for _, state := range states[:len(states)-1] {
			if state != a2atype.TaskStateWorking {
				t.Errorf("Execute() published %s before the cancellation", state)
			}
		}
	case <-time.After(testDeadline):
		t.Fatal("Execute() did not return after the cancellation")
	}
}

func TestUUIDValidator(t *testing.T) {
	if err := uuidValidator("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"); err != nil {
		t.Errorf("uuidValidator() error = %v", err)
	}
	err := uuidValidator("not-a-session")
	if err == nil || !strings.Contains(err.Error(), "invalid torus session ID") {
		t.Errorf("uuidValidator() error = %v, want one naming the session ID", err)
	}
}

// trustOptions are automode's labels; trustDialogSteps is a fake child that
// streams the start of a reply, then raises the trust dialog, which holds
// the turn until it is answered, then replays the rest of the turn.
var trustOptions = []string{"Allow once", "Always allow (this session)", "Deny"}

func trustDialogSteps(t *testing.T) []any {
	t.Helper()
	return []any{
		map[string]any{"emit": turnFixture(t, "partial.jsonl")},
		map[string]any{"sleepMs": 300},
		map[string]any{
			"dialog":          map[string]any{"method": "select", "title": "automode: bash matches ask rule git push *\n\n  git push origin main\n\nAllow?", "options": trustOptions},
			"dialogTimeoutMs": 5000,
		},
		map[string]any{"emit": turnFixture(t, "turn.jsonl")},
	}
}

// parkTask drives one execution until the task is input-required and returns
// the status update that says so. The events before it are the turn's own.
func parkTask(t *testing.T, exec a2asrv.AgentExecutor, ctx context.Context, taskID string) *a2atype.TaskStatusUpdateEvent {
	t.Helper()
	events, errs := drive(exec.Execute(ctx, request(taskID, "run the push")))
	if len(errs) != 0 || len(events) < 2 {
		t.Fatalf("first execution events/errors = %#v/%v, want working then input-required", events, errs)
	}
	if first, ok := events[0].(*a2atype.TaskStatusUpdateEvent); !ok || first.Status.State != a2atype.TaskStateWorking {
		t.Fatalf("first event = %#v, want the working state", events[0])
	}
	update, ok := events[len(events)-1].(*a2atype.TaskStatusUpdateEvent)
	if !ok || update.Status.State != a2atype.TaskStateInputRequired {
		t.Fatalf("last event = %#v, want input-required", events[len(events)-1])
	}
	return update
}

// askUserAnswer is the request kagent delivers for the user's choice: a new
// execution of the input-required task, carrying the answer.
func askUserAnswer(t *testing.T, update *a2atype.TaskStatusUpdateEvent, choice string) *a2asrv.ExecutorContext {
	t.Helper()
	answer := a2atype.NewMessage(a2atype.MessageRoleUser)
	answer.TaskID, answer.ContextID = update.TaskID, update.ContextID
	if err := apia2a.AttachHITL(answer, apia2a.AskUserResponse{
		Type: apia2a.HITLTypeAskUserResponse, ID: "dlg-1",
		Answers: []apia2a.AskUserAnswer{{Answer: []string{choice}}},
	}); err != nil {
		t.Fatal(err)
	}
	return &a2asrv.ExecutorContext{
		TaskID: update.TaskID, ContextID: update.ContextID, Message: answer,
		StoredTask: &a2atype.Task{ID: update.TaskID, ContextID: update.ContextID, Status: a2atype.TaskStatus{
			State: a2atype.TaskStateInputRequired, Message: update.Status.Message,
		}},
	}
}

func reservedTask(t *testing.T, exec a2asrv.AgentExecutor) a2atype.TaskID {
	t.Helper()
	reserved, err := exec.(*runtimea2a.Executor).ReservedTaskID()
	if err != nil {
		t.Fatalf("ReservedTaskID() error = %v", err)
	}
	return reserved
}

func TestPendingSelectParksTheTaskUntilKagentDeliversTheAnswer(t *testing.T) {
	exec, closer, err := New(t.Context(), scriptedConfig(t, startedPrompt(), trustDialogSteps(t)))
	if err != nil {
		t.Fatalf("New() error = %v", err)
	}
	t.Cleanup(func() { _ = closer.Close() })
	ctx := a2alog.AttachLogger(t.Context(), slog.New(slog.NewTextHandler(io.Discard, nil)))

	update := parkTask(t, exec, ctx, "task-ask")
	ask, err := apia2a.ParseAskUserRequest(update.Status.Message)
	if err != nil || ask == nil {
		t.Fatalf("input-required message carries no ask-user request: %v", err)
	}
	want := []apia2a.HITLQuestion{{Question: "automode: bash matches ask rule git push *", Choices: trustOptions}}
	if ask.ID != "dlg-1" || !reflect.DeepEqual(ask.Questions, want) {
		t.Errorf("ask-user request = %#v, want the dialog's first line with its labels", ask)
	}
	if reserved := reservedTask(t, exec); reserved != a2atype.TaskID("task-ask") {
		t.Errorf("reserved task = %q; want the parked task to hold the session", reserved)
	}

	// The fake releases the turn's records only once the dialog is answered
	// under its id, so the completed task proves the choice was delivered.
	events, errs := drive(exec.Execute(ctx, askUserAnswer(t, update, trustOptions[1])))
	if len(errs) != 0 {
		t.Fatalf("second execution errors = %v", errs)
	}
	if last := terminal(t, events); last.Status.State != a2atype.TaskStateCompleted {
		t.Errorf("last state = %s, want %s", last.Status.State, a2atype.TaskStateCompleted)
	}
	var text strings.Builder
	var toolCalls, toolResults int
	for _, event := range events {
		update, ok := event.(*a2atype.TaskArtifactUpdateEvent)
		if !ok {
			continue
		}
		for _, part := range update.Artifact.Parts {
			activity, isTool := apia2a.ParseToolActivity(part)
			switch {
			case !isTool:
				text.WriteString(part.Text())
			case activity.Kind == apia2a.ToolCallKind:
				toolCalls++
			default:
				toolResults++
			}
		}
	}
	if text.String() != "I'll list the files." || toolCalls != 1 || toolResults != 1 {
		t.Errorf("resumed artifacts = %q, %d calls, %d results; want the turn's text and its tool round trip", text.String(), toolCalls, toolResults)
	}
	if reserved := reservedTask(t, exec); reserved != "" {
		t.Errorf("reserved task = %q; want the session released", reserved)
	}
}

// The cancel goes through the pending turn on the sink kagent builds for
// it, which takes model calls alone.
func TestPendingCancelOfTheParkedTaskCancelsIt(t *testing.T) {
	cfg := scriptedConfig(t, startedPrompt(), trustDialogSteps(t))
	engine, err := runner.New(runner.Options{
		DataDir: cfg.DataDir, Command: cfg.Command, Environment: cfg.Environment, Logger: cfg.Logger,
		CancelGrace: 300 * time.Millisecond, CloseGrace: time.Second,
	})
	if err != nil {
		t.Fatal(err)
	}
	exec, closer, err := newWithRunner(t.Context(), cfg, engine)
	if err != nil {
		t.Fatalf("newWithRunner() error = %v", err)
	}
	t.Cleanup(func() { _ = closer.Close() })
	ctx := a2alog.AttachLogger(t.Context(), slog.New(slog.NewTextHandler(io.Discard, nil)))

	parkTask(t, exec, ctx, "task-ask")
	events, errs := drive(exec.Cancel(ctx, request("task-ask", "run the push")))
	if len(errs) != 0 || len(events) != 1 {
		t.Fatalf("Cancel() events/errors = %#v/%v, want exactly the canceled state", events, errs)
	}
	if update, ok := events[0].(*a2atype.TaskStatusUpdateEvent); !ok || update.Status.State != a2atype.TaskStateCanceled {
		t.Fatalf("Cancel() event = %#v, want the canceled state", events[0])
	}
	if reserved := reservedTask(t, exec); reserved != "" {
		t.Errorf("reserved task = %q; want the canceled turn to release the session", reserved)
	}
}
