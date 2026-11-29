package runner

import (
	"context"

	"github.com/kagent-dev/kagent/go/harness/runtime"
)

// cancel stops an in-flight turn after ctx ended. The engine's abort is the
// orderly stop: it ends the run and settles the session with aborted set, so
// kagent records a canceled task instead of a crash. The child then has
// Options.CancelGrace to settle before it is closed, and every model call
// the turn completed is already on the sink; the one it cut short is
// emitted here as a partial call.
//
// The return follows kagent's Claude driver, which returns ctx.Err() with an
// empty Outcome: the A2A executor recognizes that pair as its own cancel
// request and publishes the canceled state from the Cancel call, never a
// failure. A nil error would instead complete a task whose context ended
// without a Cancel request. Only a child that could not be closed is an
// error kagent must publish: CancellationError, which it reports as failed
// cancellation cleanup.
func (s *session) cancel(ctx context.Context) (runtime.Outcome, error) {
	s.canceling = true
	closeErr := s.abortAndClose(ctx)
	if err := s.finish(endCanceled); err != nil {
		return runtime.Outcome{}, err
	}
	if closeErr != nil {
		return runtime.Outcome{}, &runtime.CancellationError{Err: closeErr}
	}
	return runtime.Outcome{}, ctx.Err()
}

// abortAndClose is the orderly stop: the engine's abort ends the run and
// settles the session with aborted set, Options.CancelGrace bounds the wait
// for it, the records until then are translated, and the child is closed.
// It returns the close error.
func (s *session) abortAndClose(ctx context.Context) error {
	graceCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), s.runner.opts.CancelGrace)
	defer cancel()
	// Abort's response arrives once the session is idle, so the grace bounds
	// it too; the settle itself is read from the buffered channel below.
	// An error here only means the engine is already gone or stuck.
	_, _ = s.client.Abort(graceCtx)
	_, _, _ = s.translate(graceCtx)
	return s.close()
}
