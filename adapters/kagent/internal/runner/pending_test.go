package runner

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/kagent-dev/kagent/go/harness/runtime"

	"github.com/tankdonut/torus/adapters/kagent/internal/pirpc"
)

// The automode trust dialog, as the engine forwards it in RPC mode: a select
// whose title runs over several lines and whose options are its labels.
const (
	trustQuestion   = "automode: bash matches ask rule git push *"
	trustCommand    = "git push origin main"
	trustDurability = "Allow once lasts for this call only; Always allow (this session) caches it."
	trustTitle      = trustQuestion + "\n\n  " + trustCommand + "\n\n  " + trustDurability + "\n\nAllow?"
	trustHint       = trustCommand + "\n\n  " + trustDurability + "\n\nAllow?"
)

var trustOptions = []string{"Allow once", "Always allow (this session)", "Deny"}

func trustDialog(timeoutMs int) map[string]any {
	return map[string]any{
		"dialog":          map[string]any{"method": "select", "title": trustTitle, "options": trustOptions},
		"dialogTimeoutMs": timeoutMs,
	}
}

const settleLine = `{"type":"agent_settled","aborted":false}`

// turnRecords is what the sink sees of turn.jsonl: the two text deltas, the
// tool call with its result, and the model call.
var turnRecords = []string{"TextDelta", "TextDelta", "ToolCall", "ToolResult", "ModelCall"}

// syncBuffer is a log sink safe to read while the child's goroutines still
// write, which is the whole time a turn is parked.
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

// logRecords returns every JSON log line whose msg is message.
func logRecords(logs, message string) []map[string]any {
	var found []map[string]any
	for _, line := range strings.Split(strings.TrimSpace(logs), "\n") {
		var record map[string]any
		if json.Unmarshal([]byte(line), &record) == nil && record["msg"] == message {
			found = append(found, record)
		}
	}
	return found
}

// waitForLog polls the log for a line with message: the moment a background
// goroutine reached a known point.
func waitForLog(t *testing.T, logs *syncBuffer, message string) {
	t.Helper()
	deadline := time.Now().Add(testTimeout)
	for len(logRecords(logs.String(), message)) == 0 {
		if time.Now().After(deadline) {
			t.Fatalf("no %q log line within %s in:\n%s", message, testTimeout, logs.String())
		}
		time.Sleep(10 * time.Millisecond)
	}
}

// wireAnswer is one dialog answer the runner put on the wire; a nil value is
// a dismissal, cancelled on the wire.
type wireAnswer struct {
	id    string
	value any
}

// wireAnswers records the answers through the runner's respond seam: the fake
// echoes the commands it reads but never the answers, so this is where an
// answer's id and value are pinned.
type wireAnswers struct {
	mu      sync.Mutex
	answers []wireAnswer
}

func (w *wireAnswers) record(client *pirpc.Client, ctx context.Context, id string, value any) error {
	w.mu.Lock()
	w.answers = append(w.answers, wireAnswer{id: id, value: value})
	w.mu.Unlock()
	return client.ExtensionUIResponse(ctx, id, value)
}

func (w *wireAnswers) snapshot() []wireAnswer {
	w.mu.Lock()
	defer w.mu.Unlock()
	return slices.Clone(w.answers)
}

// parkedRun is a turn Run parked on a select, with what the tests read: the
// pending turn, the child, the sink Run was given, the answers so far, and
// the log.
type parkedRun struct {
	*pendingTurn
	client  *pirpc.Client
	sink    *recordingSink
	answers *wireAnswers
	logs    *syncBuffer
}

// runUntilParked runs the fake until Run parks the turn on a select. tune
// adjusts the options first.
func runUntilParked(t *testing.T, f fake, tune func(*Options)) parkedRun {
	t.Helper()
	opts := f.options(t)
	if tune != nil {
		tune(&opts)
	}
	logs := &syncBuffer{}
	opts.Logger = slog.New(slog.NewJSONHandler(logs, &slog.HandlerOptions{Level: slog.LevelDebug}))
	r, err := New(opts)
	if err != nil {
		t.Fatal(err)
	}
	answers := &wireAnswers{}
	r.respond = answers.record
	sink := &recordingSink{}
	outcome, err := r.Run(t.Context(), turn(""), sink)
	if err != nil || outcome.Failure != nil {
		t.Fatalf("Run() = %#v, %v; want a parked turn", outcome, err)
	}
	pending, ok := outcome.Pending.(*pendingTurn)
	if !ok {
		t.Fatalf("Outcome.Pending = %T, want the adapter's own pending turn", outcome.Pending)
	}
	return parkedRun{pendingTurn: pending, client: pending.session.client, sink: sink, answers: answers, logs: logs}
}

func answer(id, label string) *runtime.AskUserResponse {
	return &runtime.AskUserResponse{ID: id, Answers: [][]string{{label}}}
}

func requireChildGone(t *testing.T, client *pirpc.Client, why string) {
	t.Helper()
	select {
	case exit := <-client.Done():
		t.Logf("child ended (%s): %v", why, exit)
	case <-time.After(testTimeout):
		t.Fatalf("the child outlived %s", why)
	}
}

func requireChildAlive(t *testing.T, client *pirpc.Client) {
	t.Helper()
	select {
	case exit := <-client.Done():
		t.Fatalf("the child left the parked turn: %v", exit)
	default:
	}
}

func TestPendingSelectParksTheTurnWithItsLabels(t *testing.T) {
	steps := []any{
		map[string]any{"sleepMs": 300},
		trustDialog(5000),
		map[string]any{"emit": fixture("turn.jsonl")},
	}
	run := runUntilParked(t, newFake(t, steps, accepted()), nil)

	want := &runtime.AskUserRequest{
		ID:        "dlg-1",
		Questions: []runtime.AskUserQuestion{{ID: "dlg-1", Question: trustQuestion, Choices: trustOptions}},
		Hint:      trustHint,
	}
	if got := run.Request(); !reflect.DeepEqual(got, want) {
		t.Errorf("Request() = %#v, want the first line with the labels and the rest as the hint", got)
	}
	// The run had started when the dialog came, and nothing of it was lost.
	if got := run.sink.kinds(); !slices.Equal(got, []string{"SessionStarted"}) {
		t.Errorf("sink = %v, want the session bound before the park", got)
	}
	if record := logRecord(t, run.logs.String(), "torus dialog parked"); record["method"] != "select" || record["id"] != "dlg-1" {
		t.Errorf("park log line = %v", record)
	}
	if answers := run.answers.snapshot(); len(answers) != 0 {
		t.Errorf("answers = %v, want the parked select left unanswered", answers)
	}
	requireChildAlive(t, run.client)
}

func TestPendingResumeSendsTheChosenLabelAndCompletesTheTurn(t *testing.T) {
	steps := []any{
		map[string]any{"sleepMs": 300},
		trustDialog(5000),
		map[string]any{"emit": fixture("turn.jsonl")},
	}
	run := runUntilParked(t, newFake(t, steps, accepted()), nil)
	resumed := &recordingSink{}
	outcome, err := run.Resume(t.Context(), answer("dlg-1", trustOptions[1]), resumed)
	if err != nil || outcome.Failure != nil || outcome.Pending != nil {
		t.Fatalf("Resume() = %#v, %v; want the turn to complete", outcome, err)
	}
	if want := []wireAnswer{{id: "dlg-1", value: "Always allow (this session)"}}; !slices.Equal(run.answers.snapshot(), want) {
		t.Errorf("answers = %v, want the chosen label sent verbatim under the dialog's id", run.answers.snapshot())
	}
	// The fake released its hold on the strength of that answer: the turn's
	// records followed it, on the resumed segment's sink alone.
	if got := resumed.kinds(); !slices.Equal(got, turnRecords) {
		t.Errorf("resumed sink = %v, want the turn's records without a second SessionStarted", got)
	}
	if got := run.sink.kinds(); !slices.Equal(got, []string{"SessionStarted"}) {
		t.Errorf("Run's sink = %v, want it left alone by Resume", got)
	}
	requireChildGone(t, run.client, "the resumed turn")
}

// The fake has no answer for the abort, so the grace runs out: the call cut at
// the park is the adapter's own, emitted as partial. The record after the
// dialog is the run going on once it is dismissed: it must reach the cancel
// sink alone, never the segment that parked.
func TestPendingCancelDismissesTheDialogAndEndsTheChild(t *testing.T) {
	steps := []any{
		map[string]any{"emit": fixture("partial.jsonl")},
		map[string]any{"sleepMs": 300},
		trustDialog(5000),
		map[string]any{"line": fixtureLines(t, "partial.jsonl")[1]},
	}
	run := runUntilParked(t, newFake(t, steps, accepted()), nil)
	before := run.sink.kinds()
	if !slices.Equal(before, []string{"SessionStarted", "TextDelta"}) {
		t.Fatalf("sink before the park = %v, want the session bound and the streamed text", before)
	}
	canceled := &recordingSink{}
	if err := run.Cancel(t.Context(), canceled); err != nil {
		t.Fatalf("Cancel() error = %v", err)
	}
	if want := []wireAnswer{{id: "dlg-1"}}; !slices.Equal(run.answers.snapshot(), want) {
		t.Errorf("answers = %v, want the parked select dismissed and nothing else", run.answers.snapshot())
	}
	// The call cut short by the park goes to the sink Cancel was given.
	calls := canceled.of("ModelCall")
	if len(calls) != 1 || !calls[0].model.UsagePartial || !calls[0].model.Canceled || calls[0].model.InputTokens != 600 || calls[0].model.OutputTokens != 5 {
		t.Errorf("cancel sink = %#v, want the open call emitted as canceled with its usage so far", calls)
	}
	if got := run.sink.kinds(); !slices.Equal(got, before) {
		t.Errorf("Run's sink = %v after the park was %v; the parked segment is over", got, before)
	}
	if got := canceled.kinds(); !slices.Equal(got, []string{"ModelCall"}) {
		t.Errorf("cancel sink = %v, want the model call alone: a canceled task publishes no artifact", got)
	}
	requireChildGone(t, run.client, "the canceled turn")

	// The session is spent: a later Resume is refused rather than answered.
	if _, err := run.Resume(t.Context(), answer("dlg-1", trustOptions[0]), &recordingSink{}); err == nil {
		t.Error("Resume() after Cancel succeeded")
	}
	if got := run.answers.snapshot(); len(got) != 1 {
		t.Errorf("answers = %v, want nothing more after the cancellation", got)
	}
}

// With an answer for the abort, the parked turn's cancel is the orderly stop:
// the engine closes the call the park cut short, that call alone reaches the
// sink Cancel was given, and the cancel is over long before the grace.
func TestPendingCancelOrderlyStopEmitsTheAbortedCall(t *testing.T) {
	steps := []any{
		map[string]any{"emit": fixture("partial.jsonl")},
		map[string]any{"sleepMs": 300},
		trustDialog(5000),
	}
	run := runUntilParked(t, newFake(t, steps, abortedTail(t)), func(opts *Options) {
		opts.CancelGrace = orderlyGrace
		opts.CloseGrace = orderlyGrace
	})
	before := run.sink.kinds()
	if !slices.Equal(before, []string{"SessionStarted", "TextDelta"}) {
		t.Fatalf("sink before the park = %v, want the session bound and the streamed text", before)
	}
	canceled := &recordingSink{}
	started := time.Now()
	if err := run.Cancel(t.Context(), canceled); err != nil {
		t.Fatalf("Cancel() error = %v", err)
	}
	if elapsed := time.Since(started); elapsed >= orderlyStop {
		t.Errorf("Cancel() took %s; the engine's settle must end it well before the %s grace", elapsed, orderlyGrace)
	}
	t.Logf("Cancel() returned %s", time.Since(started))
	if want := []wireAnswer{{id: "dlg-1"}}; !slices.Equal(run.answers.snapshot(), want) {
		t.Errorf("answers = %v, want the parked select dismissed and nothing else", run.answers.snapshot())
	}
	if got := run.sink.kinds(); !slices.Equal(got, before) {
		t.Errorf("Run's sink = %v after the park was %v; the parked segment is over", got, before)
	}
	if got := canceled.kinds(); !slices.Equal(got, []string{"ModelCall"}) {
		t.Fatalf("cancel sink = %v, want the aborted model call alone: a canceled task publishes no artifact", got)
	}
	requireAbortedCall(t, canceled)
	requireChildGone(t, run.client, "the canceled turn")

	// The session is spent: a later Resume is refused rather than answered.
	if _, err := run.Resume(t.Context(), answer("dlg-1", trustOptions[0]), &recordingSink{}); err == nil {
		t.Error("Resume() after Cancel succeeded")
	}
	if got := run.answers.snapshot(); len(got) != 1 {
		t.Errorf("answers = %v, want nothing more after the cancellation", got)
	}
}

func TestPendingCancelCloseFailureIsACancellationError(t *testing.T) {
	steps := []any{map[string]any{"sleepMs": 300}, trustDialog(5000)}
	f := newFake(t, steps, accepted())
	opts := f.options(t)
	r, err := New(opts)
	if err != nil {
		t.Fatal(err)
	}
	closeClient := r.closeClient
	r.closeClient = func(client *pirpc.Client) error {
		_ = closeClient(client)
		return errors.New("close: pipes still open")
	}
	outcome, err := r.Run(t.Context(), turn(""), &recordingSink{})
	if err != nil || outcome.Pending == nil {
		t.Fatalf("Run() = %#v, %v; want a parked turn", outcome, err)
	}
	pending := outcome.Pending.(*pendingTurn)
	var cancellation *runtime.CancellationError
	if err := pending.Cancel(t.Context(), &recordingSink{}); !errors.As(err, &cancellation) || !strings.Contains(err.Error(), "pipes still open") {
		t.Fatalf("Cancel() error = %v, want a CancellationError carrying the close failure", err)
	}
}

func TestPendingOtherDialogsAreDismissedAtOnce(t *testing.T) {
	steps := []any{
		map[string]any{"sleepMs": 300},
		map[string]any{"dialog": map[string]any{"method": "confirm", "title": "Clear session?", "message": "All messages will be lost."}, "dialogTimeoutMs": 5000},
		map[string]any{"dialog": map[string]any{"method": "input", "title": "Enter a value", "placeholder": "type something..."}},
		map[string]any{"dialog": map[string]any{"method": "editor", "title": "Edit some text", "prefill": "Line 1\nLine 2"}},
		map[string]any{"emit": fixture("turn.jsonl")},
	}
	f := newFake(t, steps, accepted())
	var logs bytes.Buffer
	opts := f.options(t)
	opts.Logger = jsonLogger(&logs)
	r, err := New(opts)
	if err != nil {
		t.Fatal(err)
	}
	answers := &wireAnswers{}
	r.respond = answers.record
	sink := &recordingSink{}
	outcome, err := r.Run(t.Context(), turn(""), sink)
	if err != nil || outcome.Failure != nil || outcome.Pending != nil {
		t.Fatalf("Run() = %#v, %v; want the turn to settle with every other dialog dismissed", outcome, err)
	}
	if want := []wireAnswer{{id: "dlg-1"}, {id: "dlg-2"}, {id: "dlg-3"}}; !slices.Equal(answers.snapshot(), want) {
		t.Errorf("answers = %v, want the three dialogs dismissed in order", answers.snapshot())
	}
	if got := sink.kinds(); !slices.Equal(got, append([]string{"SessionStarted"}, turnRecords...)) {
		t.Errorf("sink = %v, want the turn to run on through the dismissals", got)
	}
	var methods []string
	for _, record := range logRecords(logs.String(), "torus dialog dismissed") {
		methods = append(methods, record["method"].(string))
	}
	if !slices.Equal(methods, []string{"confirm", "input", "editor"}) {
		t.Errorf("dismissed = %v, want confirm, input and editor", methods)
	}
}

// A slash-command handler's dialog comes before the engine answers the
// prompt: the turn parks on it, the prompt's answer is left for Resume, and
// the run it starts is bound then.
func TestPendingSelectRaisedWhileThePromptIsPendingParksBeforeTheAnswer(t *testing.T) {
	steps := []any{trustDialog(5000), map[string]any{"emit": fixture("turn.jsonl")}}
	answers := accepted()
	answers["prompt"] = map[string]any{"delayMs": 300, "data": map[string]any{"disposition": "started"}}
	started := time.Now()
	run := runUntilParked(t, newFake(t, steps, answers), nil)
	if elapsed := time.Since(started); elapsed > time.Second {
		t.Errorf("Run() took %s to park; the prompt's answer must not be waited for", elapsed)
	}
	if len(run.sink.events) != 0 {
		t.Errorf("sink = %v; no prompt answer may be consumed before the park", run.sink.kinds())
	}
	resumed := &recordingSink{}
	outcome, err := run.Resume(t.Context(), answer("dlg-1", trustOptions[0]), resumed)
	if err != nil || outcome.Failure != nil || outcome.Pending != nil {
		t.Fatalf("Resume() = %#v, %v; want the turn to complete", outcome, err)
	}
	if want := []wireAnswer{{id: "dlg-1", value: "Allow once"}}; !slices.Equal(run.answers.snapshot(), want) {
		t.Errorf("answers = %v", run.answers.snapshot())
	}
	if got := resumed.kinds(); !slices.Equal(got, append([]string{"SessionStarted"}, turnRecords...)) {
		t.Errorf("resumed sink = %v, want the prompt's answer consumed first, binding the session", got)
	}
	if len(logRecords(run.logs.String(), "torus turn")) != 1 {
		t.Errorf("the resumed turn was not logged:\n%s", run.logs.String())
	}
	requireChildGone(t, run.client, "the resumed turn")
}

// A select raised inside the handled window parks a turn whose prompt
// answer is already consumed: the park carries the record loop's phase, so
// Resume answers the select and drives the handler-started run — whose
// SessionStarted the window's detection never got to send — to its settle.
func TestPendingSelectRaisedInsideTheHandledWindowResumesThroughTheRecords(t *testing.T) {
	steps := []any{
		map[string]any{"delayMs": 150},
		trustDialog(10000),
		map[string]any{"emit": fixture("turn.jsonl"), "lineDelayMs": 5},
	}
	answers := accepted()
	answers["prompt"] = map[string]any{"delayMs": 50, "data": map[string]any{"disposition": "handled"}}
	run := runUntilParked(t, newFake(t, steps, answers), nil)
	if got := run.sink.kinds(); len(got) != 0 {
		t.Fatalf("Run's sink = %v, want the park to have beaten the window's detection", got)
	}
	resumed := &recordingSink{}
	outcome, err := run.Resume(t.Context(), answer("dlg-1", trustOptions[0]), resumed)
	if err != nil || outcome.Failure != nil || outcome.Pending != nil {
		t.Fatalf("Resume() = %#v, %v; want the handler-started run to complete", outcome, err)
	}
	if want := []wireAnswer{{id: "dlg-1", value: "Allow once"}}; !slices.Equal(run.answers.snapshot(), want) {
		t.Errorf("answers = %v, want the select answered under its id", run.answers.snapshot())
	}
	want := append([]string{"SessionStarted"}, turnRecords...)
	if got := resumed.kinds(); !slices.Equal(got, want) {
		t.Errorf("resumed sink = %v, want the session bound once and the run's records", got)
	}
	if model := resumed.of("ModelCall")[0].model; model.StopReason != "toolUse" || model.InputTokens != 1200 || model.UsagePartial {
		t.Errorf("ModelCall = %#v, want the run's complete call", model)
	}
	requireChildGone(t, run.client, "the resumed turn")
}

// The same window park with the run's agent_start ahead of it: the window's
// detection bound the session before the park, and the resume must not send
// a second SessionStarted.
func TestPendingSelectAfterTheHandledRunWasDetectedSendsSessionStartedOnce(t *testing.T) {
	steps := []any{
		map[string]any{"delayMs": 150},
		map[string]any{"line": `{"type":"agent_start"}`},
		map[string]any{"sleepMs": 100},
		trustDialog(10000),
		map[string]any{"emit": fixture("turn.jsonl"), "lineDelayMs": 5},
	}
	answers := accepted()
	answers["prompt"] = map[string]any{"delayMs": 50, "data": map[string]any{"disposition": "handled"}}
	run := runUntilParked(t, newFake(t, steps, answers), nil)
	if got := run.sink.kinds(); !slices.Equal(got, []string{"SessionStarted"}) {
		t.Fatalf("Run's sink = %v, want the window's detection to have bound the session before the park", got)
	}
	resumed := &recordingSink{}
	outcome, err := run.Resume(t.Context(), answer("dlg-1", trustOptions[0]), resumed)
	if err != nil || outcome.Failure != nil || outcome.Pending != nil {
		t.Fatalf("Resume() = %#v, %v; want the run to complete", outcome, err)
	}
	if got := resumed.kinds(); !slices.Equal(got, turnRecords) {
		t.Errorf("resumed sink = %v, want the run's records without a second SessionStarted", got)
	}
	if total := len(run.sink.of("SessionStarted")) + len(resumed.of("SessionStarted")); total != 1 {
		t.Errorf("SessionStarted count across the two sinks = %d, want exactly one", total)
	}
	requireChildGone(t, run.client, "the resumed turn")
}

// The client's command timeout does not bound the prompt: an accepted
// prompt stays unanswered for as long as the engine's extension-command
// handler runs, and Resume waits out an answer slower than that timeout
// like any other.
func TestPendingResumeWaitsOutAPromptAnswerSlowerThanTheCommandTimeout(t *testing.T) {
	steps := []any{trustDialog(5000), map[string]any{"emit": fixture("turn.jsonl")}}
	answers := accepted()
	answers["prompt"] = map[string]any{"delayMs": 600, "data": map[string]any{"disposition": "started"}}
	run := runUntilParked(t, newFake(t, steps, answers), func(opts *Options) {
		opts.CommandTimeout = 300 * time.Millisecond
	})
	resumed := &recordingSink{}
	outcome, err := run.Resume(t.Context(), answer("dlg-1", trustOptions[2]), resumed)
	if err != nil || outcome.Failure != nil || outcome.Pending != nil {
		t.Fatalf("Resume() = %#v, %v; want the turn to complete on the slow answer", outcome, err)
	}
	if got := resumed.kinds(); !slices.Equal(got, append([]string{"SessionStarted"}, turnRecords...)) {
		t.Errorf("resumed sink = %v, want the slow answer to start the turn", got)
	}
	requireChildGone(t, run.client, "the resumed turn")
}

// A prompt the engine never answers ends with the child: the failure is the
// exit's text, not a command timeout, because the prompt call carries none.
func TestPendingResumeFailsWithTheChildsExitWhenThePromptIsNeverAnswered(t *testing.T) {
	steps := []any{
		trustDialog(5000),
		map[string]any{"sleepMs": 300},
		map[string]any{"exit": 3, "stderr": "the handler never returned\n"},
	}
	answers := accepted()
	answers["prompt"] = map[string]any{"ignore": true}
	run := runUntilParked(t, newFake(t, steps, answers), nil)
	resumed := &recordingSink{}
	started := time.Now()
	outcome, err := run.Resume(t.Context(), answer("dlg-1", trustOptions[0]), resumed)
	if err != nil || outcome.Failure == nil {
		t.Fatalf("Resume() = %#v, %v, want the exit as the failure", outcome, err)
	}
	want := "torus exited with code 3 before the turn settled\nthe handler never returned"
	if outcome.Failure.Message != want {
		t.Errorf("Failure = %q, want %q", outcome.Failure.Message, want)
	}
	if elapsed := time.Since(started); elapsed > 2*time.Second {
		t.Errorf("Resume() took %s; the child's exit must end it, not a timeout", elapsed)
	}
	if len(resumed.events) != 0 {
		t.Errorf("resumed sink = %v, want nothing for a prompt that never ran", resumed.kinds())
	}
	requireChildGone(t, run.client, "the failed turn")
}

// The engine owns the dialog's timeout. A dialog it resolved on its own is
// not the turn's end: the answer goes into the void and the turn runs on to
// its settle.
func TestPendingResumeAfterTheDialogTimedOutRunsToTheSettle(t *testing.T) {
	// The dialog comes once the run is under way, times out on the fake at
	// 600 ms, and the run's records follow 600 ms later.
	steps := []any{
		map[string]any{"sleepMs": 300},
		trustDialog(300),
		map[string]any{"sleepMs": 600},
		map[string]any{"emit": fixture("turn.jsonl")},
	}
	run := runUntilParked(t, newFake(t, steps, accepted()), nil)
	time.Sleep(450 * time.Millisecond)
	resumed := &recordingSink{}
	outcome, err := run.Resume(t.Context(), answer("dlg-1", trustOptions[0]), resumed)
	if err != nil || outcome.Failure != nil || outcome.Pending != nil {
		t.Fatalf("Resume() = %#v, %v; want the turn to settle on its own", outcome, err)
	}
	if want := []wireAnswer{{id: "dlg-1", value: "Allow once"}}; !slices.Equal(run.answers.snapshot(), want) {
		t.Errorf("answers = %v", run.answers.snapshot())
	}
	if got := resumed.kinds(); !slices.Equal(got, turnRecords) {
		t.Errorf("resumed sink = %v, want the turn's records after the answer", got)
	}
	requireChildGone(t, run.client, "the resumed turn")
}

// A turn that settled while the task waited is over: Resume answers nothing
// and reports the settle.
func TestPendingResumeAfterTheTurnSettledSendsNothing(t *testing.T) {
	steps := []any{trustDialog(300), map[string]any{"line": settleLine}}
	run := runUntilParked(t, newFake(t, steps, accepted()), nil)
	// The fake's dialog times out at 300 ms and the settle follows it.
	time.Sleep(800 * time.Millisecond)
	resumed := &recordingSink{}
	outcome, err := run.Resume(t.Context(), answer("dlg-1", trustOptions[0]), resumed)
	if err != nil || outcome.Failure != nil || outcome.Pending != nil {
		t.Fatalf("Resume() = %#v, %v; want the settled turn reported as complete", outcome, err)
	}
	if answers := run.answers.snapshot(); len(answers) != 0 {
		t.Errorf("answers = %v, want nothing sent for a turn that already settled", answers)
	}
	if len(resumed.events) != 0 {
		t.Errorf("resumed sink = %v, want nothing emitted", resumed.kinds())
	}
	if len(logRecords(run.logs.String(), "torus parked turn already ended")) != 1 {
		t.Errorf("the ended turn was not logged:\n%s", run.logs.String())
	}
	requireChildGone(t, run.client, "the settled turn")
}

// The same parked turn, but the run settled while the task waited and its
// records came with it: Resume emits them to its sink before reporting the
// settle, and still answers nothing — the engine resolved the dialog on its
// own.
func TestPendingResumeEmitsTheRunThatSettledWhileParked(t *testing.T) {
	// The park leaves the prompt unanswered (phase prompting); the fake
	// gives up on the dialog at 300 ms, and the run's records — the head
	// and tail of turn.jsonl — follow it.
	head := fixtureLines(t, "turn.jsonl")
	lines := []string{head[0], head[1], head[6], settleLine}
	parked := filepath.Join(t.TempDir(), "parked-run.jsonl")
	if err := os.WriteFile(parked, []byte(strings.Join(lines, "\n")+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	steps := []any{
		trustDialog(300),
		map[string]any{"emit": parked},
	}
	answers := accepted()
	answers["prompt"] = map[string]any{"delayMs": 100, "data": map[string]any{"disposition": "started"}}
	run := runUntilParked(t, newFake(t, steps, answers), nil)
	time.Sleep(800 * time.Millisecond)
	resumed := &recordingSink{}
	outcome, err := run.Resume(t.Context(), answer("dlg-1", trustOptions[0]), resumed)
	if err != nil || outcome.Failure != nil || outcome.Pending != nil {
		t.Fatalf("Resume() = %#v, %v; want the settled run reported as complete", outcome, err)
	}
	if got := resumed.kinds(); !slices.Equal(got, []string{"TextDelta", "ModelCall"}) {
		t.Fatalf("resumed sink = %v, want the run that settled while parked", got)
	}
	if model := resumed.of("ModelCall")[0].model; model.StopReason != "toolUse" || model.InputTokens != 1200 || model.UsagePartial || model.Canceled {
		t.Errorf("ModelCall = %#v, want the settled run's complete call", model)
	}
	if answers := run.answers.snapshot(); len(answers) != 0 {
		t.Errorf("answers = %v, want nothing sent for a dialog the engine resolved itself", answers)
	}
	if len(logRecords(run.logs.String(), "torus parked turn already ended")) != 1 {
		t.Errorf("the ended turn was not logged:\n%s", run.logs.String())
	}
	requireChildGone(t, run.client, "the settled turn")
}

func TestPendingResumeParksAgainOnTheNextSelect(t *testing.T) {
	second := map[string]any{
		"dialog":          map[string]any{"method": "select", "title": "Sandbox — trust localhost:8080?", "options": []string{"Allow once", "Deny"}},
		"dialogTimeoutMs": 5000,
	}
	steps := []any{
		map[string]any{"sleepMs": 300},
		trustDialog(5000),
		second,
		map[string]any{"emit": fixture("turn.jsonl")},
	}
	run := runUntilParked(t, newFake(t, steps, accepted()), nil)
	resumed := &recordingSink{}
	outcome, err := run.Resume(t.Context(), answer("dlg-1", trustOptions[2]), resumed)
	if err != nil || outcome.Failure != nil || outcome.Pending == nil {
		t.Fatalf("Resume() = %#v, %v; want the next select to park the turn again", outcome, err)
	}
	next, ok := outcome.Pending.(*pendingTurn)
	if !ok || next == run.pendingTurn {
		t.Fatalf("Outcome.Pending = %p, want a new pending turn for the second select", outcome.Pending)
	}
	want := &runtime.AskUserRequest{
		ID:        "dlg-2",
		Questions: []runtime.AskUserQuestion{{ID: "dlg-2", Question: "Sandbox — trust localhost:8080?", Choices: []string{"Allow once", "Deny"}}},
	}
	if got := next.Request(); !reflect.DeepEqual(got, want) {
		t.Errorf("Request() = %#v", got)
	}
	if len(resumed.events) != 0 {
		t.Errorf("resumed sink = %v, want no record before the second park", resumed.kinds())
	}
	requireChildAlive(t, run.client)
	last := &recordingSink{}
	outcome, err = next.Resume(t.Context(), answer("dlg-2", "Deny"), last)
	if err != nil || outcome.Failure != nil || outcome.Pending != nil {
		t.Fatalf("Resume() = %#v, %v; want the turn to complete", outcome, err)
	}
	if want := []wireAnswer{{id: "dlg-1", value: "Deny"}, {id: "dlg-2", value: "Deny"}}; !slices.Equal(run.answers.snapshot(), want) {
		t.Errorf("answers = %v, want each select answered under its own id", run.answers.snapshot())
	}
	if got := last.kinds(); !slices.Equal(got, turnRecords) {
		t.Errorf("last sink = %v, want the turn's records", got)
	}
	requireChildGone(t, run.client, "the resumed turn")
}

func TestPendingResumeRejectsAnotherResponse(t *testing.T) {
	steps := []any{map[string]any{"sleepMs": 300}, trustDialog(5000), map[string]any{"emit": fixture("turn.jsonl")}}
	run := runUntilParked(t, newFake(t, steps, accepted()), nil)
	_, err := run.Resume(t.Context(), &runtime.ApprovalDecision{ID: "dlg-1", Approved: true}, &recordingSink{})
	if err == nil || !strings.Contains(err.Error(), "ask-user response") {
		t.Fatalf("Resume() with an approval error = %v, want it refused", err)
	}
	_, err = run.Resume(t.Context(), &runtime.AskUserResponse{ID: "dlg-1"}, &recordingSink{})
	if err == nil || !strings.Contains(err.Error(), "no choice") {
		t.Fatalf("Resume() with no choice error = %v, want it refused", err)
	}
	if answers := run.answers.snapshot(); len(answers) != 0 {
		t.Errorf("answers = %v, want a refused response to send nothing", answers)
	}
	// A refused response does not spend the turn.
	outcome, err := run.Resume(t.Context(), answer("dlg-1", trustOptions[0]), &recordingSink{})
	if err != nil || outcome.Failure != nil || outcome.Pending != nil {
		t.Fatalf("Resume() = %#v, %v; want the turn to complete afterwards", outcome, err)
	}
}

func TestPendingMalformedSelectIsARunError(t *testing.T) {
	for name, dialog := range map[string]map[string]any{
		"no title":               {"method": "select", "options": []string{"a"}},
		"no options":             {"method": "select", "title": "Pick one"},
		"empty option":           {"method": "select", "title": "Pick one", "options": []string{""}},
		"option without a label": {"method": "select", "title": "Pick one", "options": []map[string]any{{"description": "nothing"}}},
	} {
		t.Run(name, func(t *testing.T) {
			steps := []any{map[string]any{"sleepMs": 300}, map[string]any{"dialog": dialog, "dialogTimeoutMs": 5000}}
			f := newFake(t, steps, accepted())
			var logs bytes.Buffer
			opts := f.options(t)
			opts.Logger = jsonLogger(&logs)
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
			outcome, err := r.Run(t.Context(), turn(""), &recordingSink{})
			if err == nil || outcome.Failure != nil || outcome.Pending != nil {
				t.Fatalf("Run() = %#v, %v; want the unreadable select as a Run error", outcome, err)
			}
			if !strings.Contains(err.Error(), "torus select") {
				t.Errorf("Run() error = %v, want it naming the select request", err)
			}
			if closed == nil {
				t.Fatal("Run() left the child open on a select it could not read")
			}
			requireChildGone(t, closed, "the failed turn")
		})
	}
}

func TestPendingSelectReadsObjectsAsOptions(t *testing.T) {
	dialog := map[string]any{
		"method":  "select",
		"title":   "Pick one\r\nsecond line",
		"options": []any{"plain", map[string]any{"label": "labeled", "value": "v"}, map[string]any{"value": "valued"}},
	}
	encoded, err := json.Marshal(dialog)
	if err != nil {
		t.Fatal(err)
	}
	ask, err := askUserRequest(pirpc.UIRequest{ID: "d-1", Method: "select", Params: encoded})
	if err != nil {
		t.Fatal(err)
	}
	want := &runtime.AskUserRequest{
		ID:        "d-1",
		Questions: []runtime.AskUserQuestion{{ID: "d-1", Question: "Pick one", Choices: []string{"plain", "labeled", "valued"}}},
		Hint:      "second line",
	}
	if !reflect.DeepEqual(ask, want) {
		t.Errorf("askUserRequest() = %#v, want %#v", ask, want)
	}
}
