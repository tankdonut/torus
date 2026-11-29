package executor

import (
	"bytes"
	"context"
	"errors"
	"iter"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"testing"

	a2atype "github.com/a2aproject/a2a-go/v2/a2a"
	"github.com/a2aproject/a2a-go/v2/a2asrv"
	a2alog "github.com/a2aproject/a2a-go/v2/log"

	"github.com/kagent-dev/kagent/go/harness/runtime"
)

const (
	testContextID = "cccccccc-cccc-4ccc-8ccc-cccccccccccc"
	stubFailure   = "stub runner failure"
)

type failingRunner struct{}

func (failingRunner) Validate(context.Context) error { return nil }

func (failingRunner) Run(context.Context, runtime.Turn, runtime.EventSink) (runtime.Outcome, error) {
	return runtime.Outcome{}, errors.New(stubFailure)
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

func TestStubRunError(t *testing.T) {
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
	if !strings.Contains(logs.String(), stubFailure) {
		t.Errorf("A2A log does not name the runner error %q: %s", stubFailure, logs.String())
	}
	t.Logf("runner error %q surfaced as task state %s", stubFailure, last.Status.State)
}

func TestStubCompletesTask(t *testing.T) {
	dataDir := t.TempDir()
	exec, closer, err := New(t.Context(), ExecutorConfig{DataDir: dataDir})
	if err != nil {
		t.Fatalf("New() error = %v", err)
	}
	t.Cleanup(func() { _ = closer.Close() })

	events, errs := drive(exec.Execute(t.Context(), request("task-1", "hello")))
	if len(errs) != 0 {
		t.Fatalf("Execute() errors = %v", errs)
	}
	var text strings.Builder
	for _, event := range events {
		if update, ok := event.(*a2atype.TaskArtifactUpdateEvent); ok {
			text.WriteString(update.Artifact.Parts[0].Text())
		}
	}
	if text.String() != stubText {
		t.Errorf("stream text = %q, want the stub's single delta %q", text.String(), stubText)
	}
	if last := terminal(t, events); last.Status.State != a2atype.TaskStateCompleted {
		t.Errorf("last state = %s, want %s", last.Status.State, a2atype.TaskStateCompleted)
	}
	info, err := os.Stat(filepath.Join(dataDir, "adapter"))
	if err != nil {
		t.Fatalf("continuation directory: %v", err)
	}
	if !info.IsDir() || info.Mode().Perm() != 0o700 {
		t.Errorf("continuation directory mode = %v, want a directory with 0700", info.Mode())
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
