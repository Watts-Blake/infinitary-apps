# The budget for reviewer guides after a restart

`src/core/placed/placedReviewGuides.test.ts` runs real git for the builder and reviewer at the run's own priority, restarts the paired computer and uses Pi and the task command process.
The limit is 40 s per test, five times the slowest case's fastest measured Linux run (7.82 s) rounded up.
