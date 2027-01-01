# ADR number claims

<!-- Kept current by the harness. Remove this line to keep a text of your own. -->

One file per reserved ADR number, named for the number itself, because
two reservations of one number can then never both land. A push that
lost the race is worked out again and takes the next number.

The candidate number is always:

    max(numbers already on preprod, numbers claimed here) + 1

That keeps `preprod` the source of truth and this branch a cache over it.
Losing this branch can therefore never re-issue a number that already
landed.

## States

| State | Means |
|---|---|
| `claimed` | Reserved, written nowhere yet |
| `landed` | The ADR is on `preprod`. Never modified again |
| `released` | Returned to the pool, only when provably never used |

A number is released only when its feature branch is gone from the
remote AND no ADR carrying that number exists on `preprod`. Both true means
nothing ever referenced it.

This branch prevents collisions. It does not guarantee their absence:
the docs checker in CI refuses a duplicate that got here another way.
