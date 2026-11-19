import { forwardRef } from 'react'

/**
 * The outcome of the last action ({ kind: 'success' | 'error', text }), read out by screen readers.
 * The live region is always there (one inserted along with its text is often not read out); the
 * message inside it comes and goes. The message can take focus, for when the button pressed is gone.
 */
export const LiveMessage = forwardRef(function LiveMessage({ message }, ref) {
  return (
    <div className="live-slot" aria-live="polite">
      {message && (
        <p ref={ref} tabIndex={-1} className={`alert alert-${message.kind}`}>
          {message.text}
        </p>
      )}
    </div>
  )
})
