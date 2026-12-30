# review-bot

The automated bug review of `tacitresearch/go-dst`. The repository is private, and `go-dst` has only a short workflow that starts it.

| Where | What |
| :--- | :--- |
| `audit/` | Action that plans the round, prepares the machine and runs the reviewer. Model, effort and number of rounds are defaults here. |
| `publish/` | Action that applies the blocking policy, updates the sticky comment and posts the blocking findings. It fails while one is open. |
| `policy/review-contract.md` | The rules for the reviewer: scope, what blocks, categories |
| `policy/review-schema.json` | The form of its answer |
| `policy/*.js` | The rounds, the budget of findings and the text of the comment |

`go-dst` checks this repository out at `.review-bot` with the deploy key in its secret `REVIEW_BOT_KEY`, and always uses `main`. So a change that is merged here applies to the next push there. The state of a pull request is in its sticky comment, not here.

```bash
node --test policy/*.test.js
```
