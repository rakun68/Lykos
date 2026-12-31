/** The turn a session whose process died continues with. */
export const INTERRUPTED_TURN =
  "You were interrupted: the process running this session died. Tool calls marked interrupted have unknown outcomes. " +
  "Check the tree (git status, the files you were changing, the tests) before you trust anything you did, then continue the task.";
