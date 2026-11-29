package runner

import (
	"context"
	"errors"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/kagent-dev/kagent/go/harness/runtime"

	"github.com/tankdonut/torus/adapters/kagent/internal/pirpc"
)

// notifyingSink closes text once the first text delta arrived, which is the
// moment a turn is known to be under way.
type notifyingSink struct {
	recordingSink
	text chan struct{}
	once sync.Once
}

func newNotifyingSink() *notifyingSink {
	sink := &notifyingSink{text: make(chan struct{})}
	sink.onText = func(string) error {
		sink.once.Do(func() { close(sink.text) })
		return nil
	}
	return sink
}

// cancelRun runs one turn in the background, cancels it once the sink saw
// text, and returns what Run returned plus the client it closed.
func cancelRun(t *testing.T, opts Options, setup func(*Runner)) (runtime.Outcome, error, *notifyingSink, *pirpc.Client) {
	t.Helper()
	r, err := New(opts)
	if err != nil {
		t.Fatal(err)
	}
	var closed *pirpc.Client
	closeClient := r.closeClient
	r.closeClient = func(client *pirpc.Client) error {
		closed = client
		return closeClient(client)
	}
	if setup != nil {
		setup(r)
	}
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	sink := newNotifyingSink()
	done := make(chan struct{})
	var outcome runtime.Outcome
	var runErr error
	go func() {
		defer close(done)
		outcome, runErr = r.Run(ctx, turn(""), sink)
	}()
	select {
	case <-sink.text:
	case <-done:
		t.Fatalf("Run() returned before any text: %#v, %v", outcome, runErr)
	case <-time.After(testTimeout):
		t.Fatal("no text arrived to cancel on")
	}
	cancelled := time.Now()
	cancel()
	select {
	case <-done:
	case <-time.After(testTimeout):
		t.Fatal("Run() did not return within 5s of the cancellation")
	}
	t.Logf("Run() returned %s after cancel", time.Since(cancelled))
	return outcome, runErr, sink, closed
}

func TestCancelMidTurnEmitsPartialCall(t *testing.T) {
	f := newFake(t, []any{map[string]any{"emit": fixture("partial.jsonl")}}, accepted())
	outcome, err, sink, closed := cancelRun(t, f.options(t), nil)
	if !errors.Is(err, context.Canceled) || outcome.Failure != nil || outcome.Pending != nil {
		t.Fatalf("Run() = %#v, %v; want ctx.Err() with an empty outcome", outcome, err)
	}
	var cancellation *runtime.CancellationError
	if errors.As(err, &cancellation) {
		t.Fatalf("Run() error = %v, want no CancellationError for a child that closed cleanly", err)
	}
	want := []string{"SessionStarted", "TextDelta", "ModelCall"}
	if got := sink.kinds(); !slices.Equal(got, want) {
		t.Fatalf("sink = %v, want %v", got, want)
	}
	model := sink.of("ModelCall")[0].model
	if !model.UsagePartial || !model.Canceled || model.InputTokens != 600 || model.OutputTokens != 5 || model.Start.IsZero() || model.End.Before(model.Start) {
		t.Errorf("partial ModelCall = %#v, want the usage reported so far, marked canceled", model)
	}
	if closed == nil {
		t.Fatal("Run() did not close the child")
	}
	select {
	case exit := <-closed.Done():
		t.Logf("child ended: %v", exit)
	case <-time.After(testTimeout):
		t.Fatal("the child outlived the canceled turn")
	}
}

func TestCancelWhileACommandIsPending(t *testing.T) {
	answers := accepted()
	answers["get_state"] = map[string]any{"ignore": true}
	f := newFake(t, nil, answers)
	opts := f.options(t)
	opts.CancelGrace = 200 * time.Millisecond
	r, err := New(opts)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	sink := &recordingSink{}
	done := make(chan struct{})
	var outcome runtime.Outcome
	var runErr error
	go func() {
		defer close(done)
		outcome, runErr = r.Run(ctx, turn(""), sink)
	}()
	time.Sleep(100 * time.Millisecond)
	cancel()
	select {
	case <-done:
	case <-time.After(testTimeout):
		t.Fatal("Run() did not return after the cancellation")
	}
	if !errors.Is(runErr, context.Canceled) || outcome.Failure != nil || len(sink.events) != 0 {
		t.Fatalf("Run() = %#v, %v; want ctx.Err() and no events", outcome, runErr)
	}
}

func TestCancelKillsAChildThatIgnoresSigterm(t *testing.T) {
	f := newFake(t, []any{map[string]any{"emit": fixture("partial.jsonl")}}, accepted(),
		map[string]any{"ignoreSigterm": true, "ignoreStdinEOF": true})
	opts := f.options(t)
	opts.CancelGrace = 200 * time.Millisecond
	opts.CloseGrace = 300 * time.Millisecond
	outcome, err, sink, closed := cancelRun(t, opts, nil)
	if !errors.Is(err, context.Canceled) || outcome.Failure != nil {
		t.Fatalf("Run() = %#v, %v; want an orderly cancellation", outcome, err)
	}
	if len(sink.of("ModelCall")) != 1 {
		t.Errorf("sink = %v, want the partial ModelCall emitted", sink.kinds())
	}
	if closed == nil {
		t.Fatal("Run() did not close the child")
	}
	select {
	case exit := <-closed.Done():
		if exit == nil || exit.Code != -1 {
			t.Errorf("child exit = %v, want a kill", exit)
		}
		t.Logf("child ended: %v", exit)
	case <-time.After(testTimeout):
		t.Fatal("the child survived SIGKILL")
	}
}

func TestCancelCloseErrorIsACancellationError(t *testing.T) {
	f := newFake(t, []any{map[string]any{"emit": fixture("partial.jsonl")}}, accepted())
	outcome, err, sink, _ := cancelRun(t, f.options(t), func(r *Runner) {
		closeClient := r.closeClient
		r.closeClient = func(client *pirpc.Client) error {
			_ = closeClient(client)
			return errors.New("close: pipes still open")
		}
	})
	var cancellation *runtime.CancellationError
	if !errors.As(err, &cancellation) || !strings.Contains(err.Error(), "pipes still open") {
		t.Fatalf("Run() error = %v, want a CancellationError carrying the close failure", err)
	}
	if errors.Is(err, context.Canceled) {
		t.Error("a CancellationError must not read as the plain context cancellation")
	}
	if outcome.Failure != nil || len(sink.of("ModelCall")) != 1 {
		t.Errorf("Run() = %#v, sink %v; want the partial call emitted before the error", outcome, sink.kinds())
	}
}

// An exit inside the cancel grace must not label the open call as a crash:
// the cancel path emits it afterwards as canceled.
func TestCancelKeepsTheSayOverAnExit(t *testing.T) {
	s := &session{runner: &Runner{}, turn: turn(""), sink: &recordingSink{}, state: newTranslator(nil), logger: discard, canceling: true}
	s.state.open = openMessage{active: true, start: time.Now(), model: "m"}
	outcome, err := s.exited(&pirpc.ExitError{Code: 3, Stderr: "going down"})
	if err != nil || outcome.Failure != nil {
		t.Fatalf("exited() = %#v, %v, want nothing decided during a cancellation", outcome, err)
	}
	if len(s.sink.(*recordingSink).events) != 0 {
		t.Fatal("an exit during a cancellation emitted events")
	}
	if err := s.finish(endCanceled); err != nil {
		t.Fatal(err)
	}
	model := s.sink.(*recordingSink).of("ModelCall")[0].model
	if !model.Canceled || model.StopReason != "" {
		t.Errorf("partial ModelCall = %#v, want canceled, not a crash", model)
	}
}
