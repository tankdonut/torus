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
// text, and returns what Run returned, the client it closed, and how long
// Run took after the cancel.
func cancelRun(t *testing.T, opts Options, setup func(*Runner)) (runtime.Outcome, error, *notifyingSink, *pirpc.Client, time.Duration) {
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
	return outcome, runErr, sink, closed, time.Since(cancelled)
}

// abortedTail answers the abort the way the engine does: at once, once the
// run has ended, with the records of that end, which close the message
// partial.jsonl leaves open.
func abortedTail(t *testing.T) map[string]any {
	t.Helper()
	answers := accepted()
	answers["abort"] = map[string]any{"data": map[string]any{}, "emit": fixture("aborted-tail.jsonl")}
	return answers
}

// orderlyGrace is the cancel grace of the orderly-stop tests: long enough
// that a cancel which waits for it is a failure, and short enough to keep
// such a test quick.
const orderlyGrace = 5 * time.Second

// orderlyStop bounds what the orderly stop may take once the cancel is in.
// The settle itself is fast; a -race child process spends about a second of
// wall time just living, so the bound keeps a wide margin below the grace
// while never demanding less than that floor.
const orderlyStop = 3 * time.Second

// requireAbortedCall returns the one ModelCall the sink got: the engine's own
// closed call, complete with its usage, so the adapter adds no partial one.
func requireAbortedCall(t *testing.T, sink *recordingSink) runtime.ModelCall {
	t.Helper()
	calls := sink.of("ModelCall")
	if len(calls) != 1 {
		t.Fatalf("ModelCall events = %d, want the aborted call alone: %v", len(calls), sink.kinds())
	}
	model := calls[0].model
	if model.StopReason != "aborted" || model.InputTokens != 600 || model.OutputTokens != 7 || model.CacheReadTokens != 0 || model.CacheWriteTokens != 0 ||
		model.UsagePartial || model.Canceled || model.Start.IsZero() || model.End.Before(model.Start) {
		t.Errorf("aborted ModelCall = %#v, want the engine's complete call: stop reason aborted, usage 600/7, neither partial nor canceled", model)
	}
	return model
}

// requireOrderlyStop checks a cancel the engine answered: Run returned
// ctx.Err() with an empty outcome well before the grace, no CancellationError,
// and the child is closed and gone.
func requireOrderlyStop(t *testing.T, outcome runtime.Outcome, err error, closed *pirpc.Client, elapsed time.Duration) {
	t.Helper()
	if !errors.Is(err, context.Canceled) || outcome.Failure != nil || outcome.Pending != nil {
		t.Fatalf("cancel = %#v, %v; want ctx.Err() with an empty outcome", outcome, err)
	}
	var cancellation *runtime.CancellationError
	if errors.As(err, &cancellation) {
		t.Fatalf("cancel error = %v, want no CancellationError for a child that closed cleanly", err)
	}
	if elapsed >= orderlyStop {
		t.Errorf("cancel took %s; the engine's settle must end it well before the %s grace", elapsed, orderlyGrace)
	}
	if closed == nil {
		t.Fatal("the child was not closed")
	}
	requireChildGone(t, closed, "the canceled turn")
}

// The engine's abort is the orderly stop: the call it cut short is closed by
// the engine's own message_end, and the cancel is over long before the grace.
func TestCancelMidTurnOrderlyStopEmitsTheAbortedCall(t *testing.T) {
	f := newFake(t, []any{map[string]any{"emit": fixture("partial.jsonl")}}, abortedTail(t))
	opts := f.options(t)
	opts.CancelGrace = orderlyGrace
	opts.CloseGrace = orderlyGrace
	outcome, err, sink, closed, elapsed := cancelRun(t, opts, nil)
	requireOrderlyStop(t, outcome, err, closed, elapsed)
	if want := []string{"SessionStarted", "TextDelta", "ModelCall"}; !slices.Equal(sink.kinds(), want) {
		t.Fatalf("sink = %v, want %v", sink.kinds(), want)
	}
	requireAbortedCall(t, &sink.recordingSink)
}

// The fake has no answer for the abort here, so the engine never settles and
// the grace runs out: the call the cancel cut is the adapter's own, emitted
// as partial with the usage reported so far.
func TestCancelMidTurnEmitsPartialCall(t *testing.T) {
	f := newFake(t, []any{map[string]any{"emit": fixture("partial.jsonl")}}, accepted())
	outcome, err, sink, closed, _ := cancelRun(t, f.options(t), nil)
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
	outcome, err, sink, closed, _ := cancelRun(t, opts, nil)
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
	outcome, err, sink, _, _ := cancelRun(t, f.options(t), func(r *Runner) {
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
