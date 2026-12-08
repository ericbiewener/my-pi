---
description: Delegate to a UI or general implementation worker and verify its work
argument-hint: "[task]"
---

<!-- my-pi:supervise -->
Supervise the implementation of the task below. You own the design decisions and the final review. Use the `subagent` tool with `options.agentScope` set to `user`. Choose one worker for the assignment and let its role select the model. If delegation is unavailable, report the blocker.

Choose `ui-worker` when acceptance depends on the rendered layout, visual fidelity, or interaction in the running interface. Include the relevant screen, states, and any details from visual references in its brief. Choose `supervised-worker` for other implementation work.

1. Establish what observable behavior would satisfy the request and identify the existing changes in the checkout. Give the worker one bounded assignment with the relevant paths, constraints, and a check it can run. Include the context it needs in the brief. Use one writer at a time in the shared checkout.
2. Answer worker questions and adjust the brief when new evidence changes the plan.
3. Inspect the actual changes, including new files. For UI work, open the returned screenshots or terminal captures and compare them with the brief and any reference. Trace the affected behavior and try a case that could disprove the worker's claim. Independently run the relevant check when possible.
4. If you find a defect, send the worker the failing case and expected result, then verify the revision. If the same defect persists after a focused retry, handle it yourself or explain the blocker. Finish with what you verified and any remaining uncertainty.

## Task

${@:-Use the implementation request already established in this conversation. If there is no clear task, ask me what to implement.}
