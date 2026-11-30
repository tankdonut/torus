package runner

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"

	"github.com/kagent-dev/kagent/go/harness/runtime"

	"github.com/tankdonut/torus/adapters/kagent/internal/pirpc"
)

// turnPhase is where a turn stopped when a select parked it.
type turnPhase int

const (
	// prompting: the prompt is sent and its answer is not handled yet.
	prompting turnPhase = iota
	// translating: the turn's continuation is bound and the record loop
	// drives it: a run the prompt started, or the handler-started run a
	// select inside the handled window parked ahead of.
	translating
)

// pendingTurn is one turn parked on one select dialog. Run returns it as
// Outcome.Pending, the A2A task goes input-required, and the engine child
// stays alive on the open dialog until kagent delivers the user's choice
// through Resume or gives the task up through Cancel; kagent calls exactly
// one of them, which spends the turn.
//
// The engine owns the dialog's timeout: a dialog it resolved on its own is
// answered into the void, and the resumed turn simply runs on to its settle.
//
// A parked turn lives in memory, with its child. After a cold restart of the
// actor both are gone: kagent then rejects the answer with "runtime has no
// parked turn to continue", and a new message resumes the session, whose
// continuation was bound before the park. Restoring a parked dialog across a
// restart needs a durable pending record, which this adapter does not keep.
type pendingTurn struct {
	session *session
	request *runtime.AskUserRequest
	// phase is where the turn stopped.
	phase turnPhase
	spent bool
}

var _ runtime.PendingTurn = (*pendingTurn)(nil)

// Request is the question kagent's user sees: the dialog's first line with
// its option labels, under the dialog's id.
func (p *pendingTurn) Request() runtime.InputRequest { return p.request }

// Resume answers the dialog with the chosen label and drives the turn on:
// until it settles, fails, is canceled through ctx, or the next select parks
// it again. sink receives this segment's events. SessionStarted is sent here
// only when the park left the binding to it — a select that parked the turn
// out of the handled window, ahead of the run's detection; a park out of the
// record loop keeps the segment that parked, which already bound it.
func (p *pendingTurn) Resume(ctx context.Context, response runtime.InputResponse, sink runtime.EventSink) (runtime.Outcome, error) {
	answer, ok := response.(*runtime.AskUserResponse)
	if !ok {
		return runtime.Outcome{}, fmt.Errorf("torus: a select dialog is answered with an ask-user response, not %T", response)
	}
	if len(answer.Answers) == 0 || len(answer.Answers[0]) == 0 {
		return runtime.Outcome{}, errors.New("torus: the ask-user response carries no choice")
	}
	if p.spent {
		return runtime.Outcome{}, errors.New("torus: the parked turn was already resumed or canceled")
	}
	p.spent = true
	outcome, err := p.session.resume(ctx, p.phase, p.request.ID, answer.Answers[0][0], sink)
	if outcome.Pending == nil {
		p.session.closeQuietly()
	}
	return outcome, err
}

// Cancel dismisses the dialog with cancelled, aborts the run, and closes the
// child; the session is spent afterwards. The model calls the turn left open
// go to sink, which takes model calls alone: a canceled task publishes no
// further artifact, so the tool calls still without a result are not placed.
func (p *pendingTurn) Cancel(ctx context.Context, sink runtime.ModelCallSink) error {
	if p.spent {
		return nil
	}
	p.spent = true
	return p.session.cancelParked(ctx, p.request.ID, sink)
}

// modelCallSink is an EventSink that keeps only the model calls, for a caller
// that holds a ModelCallSink: everything else is dropped. It is the sink of a
// canceled parked turn, whose own segment is over.
type modelCallSink struct{ runtime.ModelCallSink }

func (modelCallSink) SessionStarted(runtime.SessionStarted) error { return nil }
func (modelCallSink) TextDelta(runtime.TextDelta) error           { return nil }
func (modelCallSink) ToolCall(runtime.ToolCall) error             { return nil }
func (modelCallSink) ToolResult(runtime.ToolResult) error         { return nil }

var _ runtime.EventSink = modelCallSink{}

// askUserRequest reads the question a select dialog asks from its request
// record: the title's first line, and the option labels in order. The lines
// under the first are the Hint, the context kagent shows beside the question.
func askUserRequest(request pirpc.UIRequest) (*runtime.AskUserRequest, error) {
	var params struct {
		Title   string            `json:"title"`
		Options []json.RawMessage `json:"options"`
	}
	if request.ID == "" {
		return nil, errors.New("torus select request has no id")
	}
	if err := json.Unmarshal(request.Params, &params); err != nil {
		return nil, fmt.Errorf("decode torus select request: %w", err)
	}
	question, hint, _ := strings.Cut(params.Title, "\n")
	question = strings.TrimSpace(question)
	if question == "" {
		return nil, errors.New("torus select request has no title")
	}
	choices := make([]string, 0, len(params.Options))
	for index, option := range params.Options {
		label, err := optionLabel(option)
		if err != nil {
			return nil, fmt.Errorf("decode torus select option %d: %w", index, err)
		}
		choices = append(choices, label)
	}
	if len(choices) == 0 {
		return nil, errors.New("torus select request has no options")
	}
	return &runtime.AskUserRequest{
		ID:        request.ID,
		Questions: []runtime.AskUserQuestion{{ID: request.ID, Question: question, Choices: choices}},
		Hint:      strings.TrimSpace(hint),
	}, nil
}

// optionLabel reads one option of a select: a string is its own label, and
// an object's label is its label, or its value when it has none.
func optionLabel(option json.RawMessage) (string, error) {
	var text string
	if err := json.Unmarshal(option, &text); err == nil {
		if text == "" {
			return "", errors.New("the option is empty")
		}
		return text, nil
	}
	var object struct {
		Label string `json:"label"`
		Value string `json:"value"`
	}
	if err := json.Unmarshal(option, &object); err != nil {
		return "", err
	}
	if object.Label != "" {
		return object.Label, nil
	}
	if object.Value != "" {
		return object.Value, nil
	}
	return "", errors.New("the option has no label")
}

// parkOutcome is the outcome of a turn parked on a select: the task waits
// for kagent's user while the child stays alive on the open dialog. A select
// the adapter cannot read as a question is a defect of the engine's record,
// so it is an error rather than an outcome.
func (s *session) parkOutcome(request pirpc.UIRequest) (runtime.Outcome, error) {
	ask, err := askUserRequest(request)
	if err != nil {
		return runtime.Outcome{}, err
	}
	s.logger.Info("torus dialog parked", "method", request.Method, "id", request.ID, "task", s.turn.TaskID)
	return runtime.Outcome{Pending: &pendingTurn{session: s, request: ask, phase: s.phase}}, nil
}

// resume answers the parked dialog with the chosen label and drives the turn
// on from where it parked, on the sink kagent gave this segment.
func (s *session) resume(ctx context.Context, phase turnPhase, dialog, label string, sink runtime.EventSink) (runtime.Outcome, error) {
	s.sink = sink
	// A park out of the handled window beat the run's detection: the
	// continuation is bound on this segment's sink first, so the records —
	// the window's own and the ones buffered while parked — follow the
	// SessionStarted behind them. A park out of the record loop keeps the
	// segment that already bound it, and a prompting park binds on the
	// prompt's answer, as ever.
	if phase == translating && !s.announced {
		if err := s.announce(s.ahead); err != nil {
			return runtime.Outcome{}, err
		}
		s.ahead = nil
	}
	// The child may have delivered records while the task waited, and they
	// reach this segment's sink before the outcome is computed: a run that
	// started and settled while the dialog was open reports its text, tool
	// calls and usage here, in either phase. The prompt's own answer is not
	// among the records — the pending call takes it, carrying no command
	// timeout to lose it to.
	if err := s.drain(ctx); err != nil {
		return runtime.Outcome{}, err
	}
	if outcome, err, ended := s.ended(); ended {
		// The turn settled or the child left while the task waited. The
		// engine owns the dialog's timeout, so there is nothing to answer.
		s.logger.Info("torus parked turn already ended", "id", dialog)
		return outcome, err
	}
	s.logger.Debug("torus dialog answered", "id", dialog)
	s.answer(ctx, dialog, label)
	switch phase {
	case prompting:
		return s.awaitPrompt(ctx, true)
	default:
		end, outcome, err := s.translate(ctx)
		if end != turnCanceled {
			return outcome, err
		}
		return s.cancel(ctx)
	}
}

// ended reports how the turn ended while it was parked, when it did: the
// settle or the exit is already delivered, so nothing is answered. It never
// waits.
func (s *session) ended() (outcome runtime.Outcome, err error, ended bool) {
	select {
	case settled, ok := <-s.settled:
		if !ok {
			break
		}
		outcome, err = s.settledOutcome(settled)
		return outcome, err, true
	default:
	}
	select {
	case exit, ok := <-s.done:
		if !ok {
			break
		}
		outcome, err = s.exited(exit)
		return outcome, err, true
	default:
	}
	return runtime.Outcome{}, nil, false
}

// cancelParked is Cancel on a parked turn: the dialog is dismissed so the
// engine does not keep waiting on it, then the run is aborted and the child
// closed as the cancel path does. Everything the turn still reports goes to
// sink, which takes model calls alone: the segment that parked is over, so
// its sink must not hear another record, and a canceled task publishes no
// further artifact. Only a child that could not be closed is an error kagent
// must publish, as a CancellationError.
func (s *session) cancelParked(ctx context.Context, dialog string, sink runtime.ModelCallSink) error {
	s.canceling = true
	s.sink = modelCallSink{sink}
	ctx = context.WithoutCancel(ctx)
	s.dismiss(ctx, pirpc.UIRequest{ID: dialog, Method: "select"})
	closeErr := s.abortAndClose(ctx)
	if err := s.finish(endCanceled); err != nil {
		return err
	}
	if closeErr != nil {
		return &runtime.CancellationError{Err: closeErr}
	}
	return nil
}
