# Architecture decision records

Each significant design decision in this repository is recorded here, before the code that depends on it merges.

| ADR | Title | Status |
| --- | --- | --- |
| [0001](0001-product-base.md) | This repository is the UJIRA product base | accepted |
| [0002](0002-database-connections.md) | How the services connect to Render Postgres | accepted |
| [0003](0003-receipt-seals.md) | Receipt seals, signed and anchored on chain | accepted |
| [0004](0004-sealed-recipient-labels.md) | Sealed recipient labels with a keyed hash for lookup | accepted |
| [0005](0005-channel-accounts.md) | Channel accounts for parallel payout execution | accepted |
| [0006](0006-recipient-erasure.md) | Erasing a recipient's personal data, and keeping it erased through a restore | accepted |
| [0007](0007-sponsored-reserves.md) | Sponsored reserves for principals with no Stellar account | accepted |

## Adding one

1. Open an issue for the decision.
2. Copy the section headings of the latest ADR into `NNNN-short-title.md`, with the next number.
3. Give the problem, at least two options with their trade offs, the decision and why, the exact interfaces, failure modes, data rules, the test strategy, rollout and rollback, evidence marked measured, referenced or assumed, why the other options lost, consequences, and the signal that would make us revisit it.
4. Add it to the table above and open a pull request that closes the issue.

An accepted ADR is not edited to change its decision. A later ADR supersedes it, and both are marked.
